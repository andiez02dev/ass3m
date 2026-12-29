import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, open, readFile, realpath, rename, stat, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { checkoutIdentity, HttpError } from './flow.mjs'

const run = promisify(execFile)
const UI_DIR = dirname(fileURLToPath(import.meta.url))
const STANDARD_ROLE_ORDER = ['lead', 'builder', 'tester', 'reviewer']

export const ALLOWED_AGENTS = new Set(['claude', 'codex', 'antigravity', 'agy'])
export const ALLOWED_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
export const ALLOWED_WRITE_SCOPES = new Set(['worktree', 'local', 'global', 'models.conf'])
export const ALLOWED_DELETE_SCOPES = new Set(['worktree', 'local', 'global'])

const ROLE_NAME_GIT_RE = /^[a-z][a-z0-9]*$/
const ROLE_NAME_CONF_RE = /^[a-z][a-z0-9_]*$/
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,255}$/

async function legacyInstalled(home) {
  for (const name of ['.local/bin/mergecraft', '.orca/mergecraft', '.agents/mergecraft']) {
    if (await lstat(join(home, name)).then(() => true, error => error.code !== 'ENOENT')) return true
  }
  const root = join(home, '.mergecraft-install')
  try {
    if (!(await lstat(root)).isDirectory()) return true
  } catch (error) {
    return error.code !== 'ENOENT'
  }
  try {
    const file = join(root, 'state.json')
    const info = await lstat(file)
    if (!info.isFile() || info.nlink !== 1) return true
    const state = JSON.parse(await readFile(file, 'utf8'))
    return state.version !== 3 || state.pending !== null ||
      [state.owned, state.restored, state.backups].some(v => !v || typeof v !== 'object' || Array.isArray(v)) ||
      Object.keys(state.owned).length !== 0
  } catch {
    return true
  }
}

export async function migrationNotice(home = homedir()) {
  const root = join(home, '.ass3m-install')
  let file = join(root, 'migration.json')
  try {
    const entry = await lstat(root)
    if (!entry.isDirectory()) throw new Error()
    const intent = join(root, 'migration.intent')
    if (await lstat(intent).then(() => true, error => error.code !== 'ENOENT')) file = intent
    const info = await lstat(file)
    if (!info.isFile() || info.nlink !== 1) throw new Error()
    const raw = await readFile(file, 'utf8')
    const { checksum, ...tx } = JSON.parse(raw)
    // The installer writes compact sorted JSON. Keep inode digits beyond Number.MAX_SAFE_INTEGER.
    const payload = raw.replace(/^\{"checksum":"[a-f0-9]{64}",/, '{')
    if (createHash('sha256').update(payload).digest('hex') !== checksum) throw new Error()
    if (file === intent && (tx.phase !== 'forward' || tx.index !== 0)) throw new Error()
    if (['forward', 'reverse'].includes(tx.phase)) {
      const action = tx.phase === 'forward' ? '--migrate' : '--rollback-migration ' + tx.id
      return { state: 'migration-pending',
        message: `Migration ${tx.phase} pending ${tx.id} at ${file}. From ${tx.source} run ./install.sh ${action}` }
    }
    if (!['committed', 'rolled-back'].includes(tx.phase)) throw new Error()
  } catch (error) {
    if (error.code !== 'ENOENT') return { state: 'migration-pending', message: `Inspect damaged migration record ${file}. Preserve all files and recover a verified record before retrying.` }
  }
  if (await legacyInstalled(home)) {
    return { state: 'legacy', message: 'Legacy installation. Finish pending work with the original installer. From the pinned new release run ./install.sh --migrate in a terminal.' }
  }
  return null
}

export async function requireReady(env) {
  const notice = await migrationNotice(env.HOME)
  if (notice) throw new HttpError(409, notice.message)
}

export async function verifyConfigTarget(worktreePath, commonDir, env) {
  try {
    const checkout = await checkoutIdentity(worktreePath, env)
    if (checkout.root === worktreePath && checkout.commonDir === commonDir) return
  } catch {
    // A missing checkout or Git directory is not a valid write target.
  }
  throw new HttpError(409, 'Worktree no longer belongs to this repository. Refresh and select a checkout.')
}

async function resolveMachineConfigPath(env) {
  if (env.GIT_CONFIG_GLOBAL) return resolve(env.GIT_CONFIG_GLOBAL)
  const home = env.HOME || homedir()
  const global = join(home, '.gitconfig')
  const xdg = join(env.XDG_CONFIG_HOME || join(home, '.config'), 'git', 'config')
  if (await stat(global).then(() => true, () => false)) return global
  return await stat(xdg).then(() => xdg, () => global)
}

export function normalizeAgentId(rawAgent) {
  if (rawAgent === 'claude' || rawAgent === 'codex') return rawAgent
  if (rawAgent === 'antigravity' || rawAgent === 'agy') return 'antigravity'
  return null
}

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

export async function resolveModelsConfPath({ modelsConfPath, env = process.env, writing = false } = {}) {
  if (modelsConfPath) return resolve(modelsConfPath)
  const home = await realpath(env.HOME || homedir())
  const target = join(home, '.orca', 'ass3m', 'models.conf')
  try {
    for (const parent of [join(home, '.orca'), dirname(target)]) {
      if (!(await lstat(parent)).isDirectory()) throw new Error()
    }
    const info = await lstat(target)
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid()) throw new Error()
    return target
  } catch (error) {
    if (!writing && error.code === 'ENOENT') return resolve(UI_DIR, '..', 'models.conf')
    throw new HttpError(409, 'Install or repair the standalone models.conf before editing settings.')
  }
}

async function readGitRoleOverride(worktreePath, role, env) {
  if (!ROLE_NAME_GIT_RE.test(role)) return { found: false }
  const key = `ass3m.${role}`
  try {
    const { stdout } = await run('git', ['-C', worktreePath, 'config', '--show-scope', '--show-origin', '-z', '--get', key], {
      env,
      timeout: 2000
    })
    const [scope, origin, value] = stdout.split('\0')
    return { found: true, scope, origin, value }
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

async function readGitScopedValue(worktreePath, scope, role, env) {
  if (!ROLE_NAME_GIT_RE.test(role)) return { present: false, raw: null }
  const key = `ass3m.${role}`
  try {
    const { stdout } = await run('git', ['-C', worktreePath, 'config', `--${scope}`, '--get', key], {
      env,
      timeout: 2000
    })
    const stripped = stdout.endsWith('\n') ? stdout.slice(0, -1) : stdout
    const raw = stripped.endsWith('\r') ? stripped.slice(0, -1) : stripped
    const parsed = parseOverrideTriplet(raw, `git config --${scope} ${key}`)
    return {
      present: true,
      raw,
      agent: parsed.agent ?? null,
      cliBin: parsed.cliBin ?? null,
      model: parsed.model ?? null,
      effort: parsed.effort ?? null,
      error: parsed.error
    }
  } catch {
    return {
      present: false,
      raw: null,
      agent: null,
      cliBin: null,
      model: null,
      effort: null,
      error: null
    }
  }
}

async function isWorktreeConfigEnabled(worktreePath, env) {
  try {
    const { stdout } = await run('git', ['-C', worktreePath, 'config', '--local', '--bool', '--get', 'extensions.worktreeConfig'], {
      env,
      timeout: 2000
    })
    return stdout.trim() === 'true'
  } catch {
    return false
  }
}

export async function resolveWorktreeConfig(worktreePath, options = {}) {
  const env = options.env || process.env
  const includeScopes = Boolean(options.includeScopes)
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
    orderedRoles.push(stdRole)
    seen.add(stdRole)
  }
  const extraRoles = [...confMap.keys()].filter(r => !seen.has(r)).sort()
  for (const extra of extraRoles) {
    orderedRoles.push(extra)
    seen.add(extra)
  }

  const wtConfigEnabled = includeScopes ? await isWorktreeConfigEnabled(worktreePath, env) : undefined

  const roles = await Promise.all(
    orderedRoles.map(async role => {
      const upper = role.toUpperCase()
      const envKey = `ASS3M_${upper}`
      const envVal = env[envKey]

      const confEntry = confMap.get(role) || { agent: '', model: '', effort: '' }
      const confIncomplete = Boolean(!confReadError && (!confEntry.agent || !confEntry.model || !confEntry.effort))
      const confAdapter = !confReadError && !confIncomplete ? mapAdapter(confEntry.agent) : null

      let effective
      if (envVal !== undefined && envVal !== '') {
        const parsed = parseOverrideTriplet(envVal, envKey)
        effective = {
          role,
          agent: parsed.agent ?? null,
          cliBin: parsed.cliBin ?? null,
          model: parsed.model ?? null,
          effort: parsed.effort ?? null,
          source: 'env',
          sourceDetail: `env: ${envKey}`,
          error: parsed.error
        }
      } else {
        const gitOverride = await readGitRoleOverride(worktreePath, role, env)
        if (gitOverride.found) {
          const source = `git:${gitOverride.scope}`
          const sourceDetail = ['git:', gitOverride.scope, gitOverride.origin].filter(Boolean).join(' ')
          if (gitOverride.readError) {
            effective = {
              role,
              agent: null,
              cliBin: null,
              model: null,
              effort: null,
              source,
              sourceDetail,
              error: gitOverride.readError
            }
          } else {
            const parsed = parseOverrideTriplet(gitOverride.value, `git config ass3m.${role}`)
            effective = {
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
        } else if (confReadError) {
          effective = {
            role,
            agent: null,
            cliBin: null,
            model: null,
            effort: null,
            source: 'models.conf',
            sourceDetail: 'models.conf',
            error: confReadError
          }
        } else if (confIncomplete) {
          effective = {
            role,
            agent: null,
            cliBin: null,
            model: confEntry.model || null,
            effort: confEntry.effort || null,
            source: 'models.conf',
            sourceDetail: 'models.conf',
            error: `Incomplete role '${role}' in models.conf (set ${upper}_AGENT, ${upper}_MODEL, ${upper}_EFFORT)`
          }
        } else {
          effective = {
            role,
            agent: confAdapter.agent,
            cliBin: confAdapter.cliBin,
            model: confEntry.model,
            effort: confEntry.effort,
            source: 'models.conf',
            sourceDetail: 'models.conf',
            error: confAdapter.error
          }
        }
      }

      if (!includeScopes) {
        return effective
      }

      const envParsed = envVal !== undefined && envVal !== '' ? parseOverrideTriplet(envVal, envKey) : null
      const [wtScoped, localScoped, globalScoped] = await Promise.all([
        wtConfigEnabled
          ? readGitScopedValue(worktreePath, 'worktree', role, env)
          : Promise.resolve({ present: false, raw: null, agent: null, cliBin: null, model: null, effort: null, error: null }),
        readGitScopedValue(worktreePath, 'local', role, env),
        readGitScopedValue(worktreePath, 'global', role, env)
      ])

      return {
        ...effective,
        scopes: {
          env: envParsed
            ? {
                present: true,
                raw: envVal,
                agent: envParsed.agent ?? null,
                model: envParsed.model ?? null,
                effort: envParsed.effort ?? null,
                error: envParsed.error
              }
            : { present: false, raw: null, agent: null, model: null, effort: null, error: null },
          worktree: wtScoped,
          local: localScoped,
          global: globalScoped,
          'models.conf': {
            present: Boolean(!confReadError && (confEntry.agent || confEntry.model || confEntry.effort)),
            agent: confAdapter ? confAdapter.agent : (normalizeAgentId(confEntry.agent) || confEntry.agent || null),
            model: confEntry.model || null,
            effort: confEntry.effort || null,
            error: confReadError || (confIncomplete ? 'Incomplete role in models.conf' : confAdapter?.error || null)
          }
        }
      }
    })
  )

  const result = {
    modelsConfPath: confPath,
    roles
  }
  if (includeScopes) result.machineConfigPath = await resolveMachineConfigPath(env)
  if (includeScopes) {
    result.worktreeConfigEnabled = Boolean(wtConfigEnabled)
  }
  return result
}

function validateRoleName(role, scope) {
  const pattern = scope === 'models.conf' ? ROLE_NAME_CONF_RE : ROLE_NAME_GIT_RE
  if (typeof role !== 'string' || !pattern.test(role) || role.length > 64) {
    throw new HttpError(400, `Invalid role name for ${scope}; use a lowercase role accepted by ASS3M`)
  }
}

function validateRoleUpdateItem(item, scope) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw new HttpError(400, 'Each role update must be an object')
  }
  const { role, agent, model, effort } = item
  validateRoleName(role, scope)

  if (typeof agent !== 'string' || !ALLOWED_AGENTS.has(agent)) {
    throw new HttpError(
      400,
      `Invalid agent for role '${role}' (allowed: claude, codex, antigravity, agy)`
    )
  }
  const normalizedAgent = normalizeAgentId(agent)

  if (
    typeof model !== 'string' ||
    !MODEL_ID_RE.test(model)
  ) {
    throw new HttpError(
      400,
      `Invalid model for '${role}': use up to 256 letters, digits, or . _ : / @ + -, starting with a letter or digit`
    )
  }

  if (typeof effort !== 'string' || !ALLOWED_EFFORTS.has(effort)) {
    throw new HttpError(
      400,
      `Invalid effort for role '${role}' (allowed: none, minimal, low, medium, high, xhigh, max)`
    )
  }

  return {
    role,
    agent: normalizedAgent,
    model,
    effort
  }
}

function updateModelsConfText(text, updates) {
  const lines = text.split(/(?<=\n)/)
  const newline = text.includes('\r\n') ? '\r\n' : '\n'
  for (const { role, agent, model, effort } of updates) {
    for (const [field, value] of Object.entries({ agent, model, effort })) {
      const key = `${role.toUpperCase()}_${field.toUpperCase()}`
      const assignment = new RegExp(`^([ \\t]*${key}=)("[^"]*"|'[^']*'|[^\\r\\n]*?)([ \\t]+#.*)?(\\r?\\n)?$`)
      const index = lines.map(line => assignment.test(line)).lastIndexOf(true)
      if (index === -1) {
        if (lines.at(-1) && !lines.at(-1).endsWith('\n')) lines.push(newline)
        lines.push(`${key}=${value}${newline}`)
      } else {
        lines[index] = lines[index].replace(assignment, (_, prefix, oldValue, comment = '', end = '') =>
          parseShellAssignmentValue(oldValue) === value ? lines[index] : `${prefix}${value}${comment}${end}`
        )
      }
    }
  }
  return lines.join('')
}

async function updateModelsConf(target, updates, verifyDestination) {
  const current = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  const lockPath = `${target}.lock`
  let lock
  try {
    const info = await current.stat()
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid()) throw new HttpError(403, 'models.conf must be a regular file')
    lock = await open(lockPath, 'wx', info.mode & 0o777)
    await lock.chmod(info.mode & 0o777)
    await lock.writeFile(updateModelsConfText(await current.readFile('utf8'), updates))
    await lock.sync()
    const staged = await lock.stat()
    await verifyDestination()
    const latest = await lstat(target)
    const candidate = await lstat(lockPath)
    if (latest.ino !== info.ino || latest.dev !== info.dev || latest.ctimeMs !== info.ctimeMs ||
        candidate.ino !== staged.ino || candidate.dev !== staged.dev || candidate.ctimeMs !== staged.ctimeMs) {
      throw new HttpError(409, 'models.conf changed. Refresh and try again.')
    }
    await rename(lockPath, target)
    await lock.close()
    lock = null
  } catch (err) {
    if (err.code === 'EEXIST') throw new HttpError(409, 'models.conf is locked by another writer. Try again.')
    if (err instanceof HttpError) throw err
    throw new HttpError(500, `Could not write models.conf: ${err.message}`)
  } finally {
    await current.close()
    if (lock) {
      const staged = await lock.stat()
      await lock.close()
      const currentLock = await lstat(lockPath).catch(() => null)
      if (currentLock?.ino === staged.ino && currentLock.dev === staged.dev) await unlink(lockPath)
    }
  }
}

export async function writeRoleConfig(worktreePath, body, options = {}) {
  const env = options.env || process.env
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'Request body must be a JSON object')
  }

  const { scope } = body
  if (typeof scope !== 'string' || !ALLOWED_WRITE_SCOPES.has(scope)) {
    throw new HttpError(400, 'Invalid scope (allowed: worktree, local, global, models.conf)')
  }

  let rawUpdates
  if (Array.isArray(body.updates)) {
    if (body.updates.length === 0 || body.updates.length > 32) {
      throw new HttpError(400, 'updates must be a non-empty array of at most 32 roles')
    }
    rawUpdates = body.updates
  } else if (body.role !== undefined) {
    rawUpdates = [{ role: body.role, agent: body.agent, model: body.model, effort: body.effort }]
  } else {
    throw new HttpError(400, 'Missing role update payload')
  }

  const validated = rawUpdates.map(item => validateRoleUpdateItem(item, scope))

  if (scope === 'models.conf') {
    if (validated.some(update => update.role === 'lead')) {
      throw new HttpError(403, 'Lead defaults require owner approval. Edit models.conf directly after approval.')
    }
    await options.beforeWrite?.()
    const verifyDestination = async () => {
      await requireReady(env)
      const target = await resolveModelsConfPath({ modelsConfPath: options.modelsConfPath, env, writing: true })
      if (target !== body.expectedModelsConfPath) {
        throw new HttpError(409, 'Reload settings to verify the current models.conf destination before saving.')
      }
      return target
    }
    const target = await verifyDestination()
    await updateModelsConf(target, validated, verifyDestination)
  } else {
    if (scope === 'worktree') {
      const enabled = await isWorktreeConfigEnabled(worktreePath, env)
      if (!enabled) {
        for (const key of ['core.worktree', 'core.bare']) {
          const type = key === 'core.bare' ? ['--bool'] : []
          const needsMigration = await run('git', ['-C', worktreePath, 'config', '--local', '--includes', ...type, '--get', key], {
            env, timeout: 3000
          }).then(({ stdout }) => key === 'core.worktree' || stdout.trim() === 'true', err => {
            if (err.code === 1) return false
            throw new HttpError(409, 'Cannot verify repository settings for worktree overrides')
          })
          if (needsMigration) {
            throw new HttpError(409, `This repository sets ${key}. Enable worktree config manually before saving.`)
          }
        }
        await options.beforeWrite?.()
        await run('git', ['-C', worktreePath, 'config', '--local', 'extensions.worktreeConfig', 'true'], {
          env,
          timeout: 3000
        }).catch(err => {
          throw new HttpError(500, `Failed to enable extensions.worktreeConfig: ${err.message}`)
        })
      }
    }

    for (const upd of validated) {
      const triplet = `${upd.agent}/${upd.model}/${upd.effort}`
      await options.beforeWrite?.()
      await run('git', ['-C', worktreePath, 'config', `--${scope}`, '--replace-all', `ass3m.${upd.role}`, triplet], {
        env,
        timeout: 3000
      }).catch(err => {
        throw new HttpError(500, `Failed to write git config --${scope} ass3m.${upd.role}: ${err.message}`)
      })
    }
  }

  return resolveWorktreeConfig(worktreePath, {
    modelsConfPath: options.modelsConfPath,
    env,
    includeScopes: true
  })
}

export async function deleteRoleConfig(worktreePath, body, options = {}) {
  const env = options.env || process.env
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'Request body must be a JSON object')
  }

  const { scope } = body
  if (typeof scope !== 'string' || !ALLOWED_DELETE_SCOPES.has(scope)) {
    throw new HttpError(400, 'Invalid reset scope (allowed: worktree, local, global)')
  }

  const rawRoles = Array.isArray(body.roles) ? body.roles : body.role !== undefined ? [body.role] : []
  if (rawRoles.length === 0 || rawRoles.length > 32) {
    throw new HttpError(400, 'Provide role or non-empty roles array to unset')
  }

  for (const r of rawRoles) {
    validateRoleName(r, scope)
  }

  for (const role of rawRoles) {
    await options.beforeWrite?.()
    // Git uses repository-local settings for --worktree when the extension is disabled.
    if (scope === 'worktree' && !(await isWorktreeConfigEnabled(worktreePath, env))) break
    try {
      await run('git', ['-C', worktreePath, 'config', `--${scope}`, '--unset-all', `ass3m.${role}`], {
        env,
        timeout: 3000
      })
    } catch (err) {
      // git config --unset-all exits 5 when the key is already absent at that scope
      if (!err || err.code !== 5) {
        throw new HttpError(500, `Failed to unset git config --${scope} ass3m.${role}: ${err?.message || String(err)}`)
      }
    }
  }

  return resolveWorktreeConfig(worktreePath, {
    modelsConfPath: options.modelsConfPath,
    env,
    includeScopes: true
  })
}
