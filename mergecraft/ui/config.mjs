import { execFile } from 'node:child_process'
import { stat, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const UI_DIR = dirname(fileURLToPath(import.meta.url))
const STANDARD_ROLE_ORDER = ['lead', 'builder', 'tester', 'reviewer']

function mapAdapter(rawAgent) {
  if (rawAgent === 'claude' || rawAgent === 'codex') {
    return { agent: rawAgent, cliBin: rawAgent, error: null }
  }
  if (rawAgent === 'antigravity' || rawAgent === 'agy') {
    return { agent: 'antigravity', cliBin: 'agy', error: null }
  }
  return {
    agent: null,
    cliBin: null,
    error: `Unknown agent '${rawAgent}' (adapters: claude, codex, antigravity; alias: agy)`
  }
}

function parseShellAssignmentValue(rawVal) {
  const trimmedStart = rawVal.replace(/^[ \t]+/, '')
  if (trimmedStart.startsWith("'")) {
    const closeIdx = trimmedStart.indexOf("'", 1)
    if (closeIdx !== -1) {
      return trimmedStart.slice(1, closeIdx)
    }
    return trimmedStart.slice(1)
  }
  if (trimmedStart.startsWith('"')) {
    let out = ''
    let escaped = false
    for (let i = 1; i < trimmedStart.length; i++) {
      const ch = trimmedStart[i]
      if (escaped) {
        if (ch === '"' || ch === '\\' || ch === '$' || ch === '`') out += ch
        else out += '\\' + ch
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        return out
      } else {
        out += ch
      }
    }
    return out
  }
  return trimmedStart.replace(/[ \t]+#.*$/, '').trim()
}

export function parseModelsConf(content) {
  const roles = new Map()
  const lines = String(content || '').replace(/\r\n?/g, '\n').split('\n')

  for (const line of lines) {
    if (/^[ \t]*(?:#.*)?$/.test(line)) continue
    const match = /^[ \t]*([A-Z][A-Z0-9_]*)_(AGENT|MODEL|EFFORT)=(.*)$/.exec(line)
    if (!match) continue
    const role = match[1].toLowerCase()
    const field = match[2].toLowerCase()
    const value = parseShellAssignmentValue(match[3])
    if (!roles.has(role)) {
      roles.set(role, { agent: '', model: '', effort: '' })
    }
    roles.get(role)[field] = value
  }

  return roles
}

function parseOverrideTriplet(rawValue, label) {
  if (typeof rawValue !== 'string' || /[\r\n]/.test(rawValue)) {
    return { error: `${label} must be <agent>/<model>/<effort>, not multiline or empty` }
  }
  const match = /^([^/]+)\/(.+)\/([^/]+)$/.exec(rawValue)
  if (!match) {
    return { error: `${label} must be <agent>/<model>/<effort>, not '${rawValue}'` }
  }
  const [, rawAgent, model, effort] = match
  if (!rawAgent.trim() || !model.trim() || !effort.trim()) {
    return { error: `${label} must provide non-empty <agent>/<model>/<effort>, not '${rawValue}'` }
  }
  const adapter = mapAdapter(rawAgent)
  if (adapter.error) {
    return {
      agent: null,
      cliBin: null,
      model,
      effort,
      error: `${label}: ${adapter.error}`
    }
  }
  return {
    agent: adapter.agent,
    cliBin: adapter.cliBin,
    model,
    effort,
    error: null
  }
}

export async function resolveModelsConfPath({ modelsConfPath, env = process.env } = {}) {
  if (modelsConfPath) return resolve(modelsConfPath)
  const home = env.HOME || homedir()
  const installedPath = join(home, '.orca', 'mergecraft', 'models.conf')
  try {
    const st = await stat(installedPath)
    if (st.isFile()) return installedPath
  } catch {
    // Fall back to sibling models.conf next to mergecraft/ui/
  }
  return resolve(UI_DIR, '..', 'models.conf')
}

async function readGitRoleOverride(worktreePath, role, env) {
  const key = `mergecraft.${role}`
  try {
    const { stdout } = await run('git', ['-C', worktreePath, 'config', '--show-scope', '--get', key], {
      env,
      timeout: 2000
    })
    const stripped = stdout.endsWith('\n') ? stdout.slice(0, -1) : stdout
    const clean = stripped.endsWith('\r') ? stripped.slice(0, -1) : stripped
    const tabIdx = clean.indexOf('\t')
    if (tabIdx === -1) {
      return { found: true, scope: 'local', value: clean }
    }
    return {
      found: true,
      scope: clean.slice(0, tabIdx) || 'local',
      value: clean.slice(tabIdx + 1)
    }
  } catch (err) {
    if (err && err.code === 1) {
      return { found: false }
    }
    return {
      found: true,
      scope: 'unknown',
      readError: `Cannot read git config ${key} in ${worktreePath}`
    }
  }
}

export async function resolveWorktreeConfig(worktreePath, options = {}) {
  const env = options.env || process.env
  const confPath = await resolveModelsConfPath({ modelsConfPath: options.modelsConfPath, env })

  let confMap = new Map()
  let confReadError = null
  try {
    const text = await readFile(confPath, 'utf8')
    confMap = parseModelsConf(text)
  } catch (err) {
    confReadError = `Could not read ${confPath}: ${err.message}`
  }

  const orderedRoles = []
  const seen = new Set()
  for (const stdRole of STANDARD_ROLE_ORDER) {
    if (confMap.has(stdRole) || confReadError) {
      orderedRoles.push(stdRole)
      seen.add(stdRole)
    }
  }
  const extraRoles = [...confMap.keys()].filter(r => !seen.has(r)).sort()
  for (const extra of extraRoles) {
    orderedRoles.push(extra)
    seen.add(extra)
  }

  const roles = await Promise.all(
    orderedRoles.map(async role => {
      const upper = role.toUpperCase()
      const envKey = `MERGECRAFT_${upper}`
      const envVal = env[envKey]

      if (envVal !== undefined && envVal !== '') {
        const parsed = parseOverrideTriplet(envVal, envKey)
        return {
          role,
          agent: parsed.agent ?? null,
          cliBin: parsed.cliBin ?? null,
          model: parsed.model ?? null,
          effort: parsed.effort ?? null,
          source: 'env',
          sourceDetail: `env: ${envKey}`,
          error: parsed.error
        }
      }

      const gitOverride = await readGitRoleOverride(worktreePath, role, env)
      if (gitOverride.found) {
        const source = `git:${gitOverride.scope}`
        const sourceDetail = `git: ${gitOverride.scope}`
        if (gitOverride.readError) {
          return {
            role,
            agent: null,
            cliBin: null,
            model: null,
            effort: null,
            source,
            sourceDetail,
            error: gitOverride.readError
          }
        }
        const parsed = parseOverrideTriplet(gitOverride.value, `git config mergecraft.${role}`)
        return {
          role,
          agent: parsed.agent ?? null,
          cliBin: parsed.cliBin ?? null,
          model: parsed.model ?? null,
          effort: parsed.effort ?? null,
          source,
          sourceDetail,
          error: parsed.error
        }
      }

      if (confReadError) {
        return {
          role,
          agent: null,
          cliBin: null,
          model: null,
          effort: null,
          source: 'models.conf',
          sourceDetail: 'models.conf',
          error: confReadError
        }
      }

      const entry = confMap.get(role) || { agent: '', model: '', effort: '' }
      if (!entry.agent || !entry.model || !entry.effort) {
        return {
          role,
          agent: null,
          cliBin: null,
          model: entry.model || null,
          effort: entry.effort || null,
          source: 'models.conf',
          sourceDetail: 'models.conf',
          error: `Incomplete role '${role}' in models.conf (set ${upper}_AGENT, ${upper}_MODEL, ${upper}_EFFORT)`
        }
      }

      const adapter = mapAdapter(entry.agent)
      return {
        role,
        agent: adapter.agent,
        cliBin: adapter.cliBin,
        model: entry.model,
        effort: entry.effort,
        source: 'models.conf',
        sourceDetail: 'models.conf',
        error: adapter.error
      }
    })
  )

  return {
    modelsConfPath: confPath,
    roles
  }
}
