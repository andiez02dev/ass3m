import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, lstat, readFile, readlink, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { HttpError, WORKTREE_COLLATOR } from './flow.mjs'

const run = promisify(execFile)
const UI_DIR = dirname(fileURLToPath(import.meta.url))

const INSTALL_TARGETS = [
  ['~/.local/bin/ass3m', ['.local', 'bin', 'ass3m']],
  ['~/.orca/ass3m/runtime', ['.orca', 'ass3m', 'runtime']],
  ['~/.orca/ass3m/models.conf', ['.orca', 'ass3m', 'models.conf']],
  ['~/.agents/ass3m', ['.agents', 'ass3m']],
  ['~/.agents/skills', ['.agents', 'skills']]
]

const CLI_PROBES = [
  { name: 'claude', kind: 'agent', probeVersion: false },
  { name: 'codex', kind: 'agent', probeVersion: false },
  { name: 'agy', kind: 'agent', probeVersion: false },
  { name: 'orca', kind: 'runtime', probeVersion: true },
  { name: 'git', kind: 'runtime', probeVersion: true },
  { name: 'zsh', kind: 'runtime', probeVersion: true },
  { name: 'python3', kind: 'runtime', probeVersion: true },
  { name: 'node', kind: 'runtime', probeVersion: true }
]

const PROTECTED_BRANCHES = new Set(['main', 'master'])

async function inspectInstallLinks(homeDir) {
  return Promise.all(
    INSTALL_TARGETS.map(async ([label, segments]) => {
      const fullPath = join(homeDir, ...segments)
      let lst
      try {
        lst = await lstat(fullPath)
      } catch {
        return {
          label,
          path: fullPath,
          status: 'missing',
          statusLabel: 'Missing',
          kind: 'missing',
          target: null,
          healthy: false
        }
      }

      if (lst.isSymbolicLink()) {
        const target = await readlink(fullPath).catch(() => null)
        try {
          await stat(fullPath)
          return {
            label,
            path: fullPath,
            status: 'linked',
            statusLabel: 'Linked',
            kind: 'symlink',
            target,
            healthy: true
          }
        } catch {
          return {
            label,
            path: fullPath,
            status: 'dangling',
            statusLabel: 'Dangling link',
            kind: 'symlink',
            target,
            healthy: false
          }
        }
      }

      if (lst.isDirectory() || lst.isFile()) {
        return {
          label,
          path: fullPath,
          status: 'copied',
          statusLabel: lst.isDirectory() ? 'Copied dir' : 'Copied file',
          kind: lst.isDirectory() ? 'directory' : 'file',
          target: null,
          healthy: true
        }
      }

      return {
        label,
        path: fullPath,
        status: 'invalid',
        statusLabel: 'Unsupported',
        kind: 'other',
        target: null,
        healthy: false
      }
    })
  )
}

async function findExecutableOnPath(binName, pathEnv) {
  const dirs = String(pathEnv || '').split(delimiter).filter(Boolean)
  for (const dir of dirs) {
    const candidate = join(dir, binName)
    try {
      const st = await stat(candidate)
      if (!st.isFile()) continue
      await access(candidate, constants.X_OK)
      return candidate
    } catch {
      // Keep scanning PATH
    }
  }
  return null
}

async function inspectCliBinaries(env) {
  return Promise.all(
    CLI_PROBES.map(async item => {
      const resolvedPath = await findExecutableOnPath(item.name, env.PATH)
      if (!resolvedPath) {
        return {
          name: item.name,
          kind: item.kind,
          found: false,
          path: null,
          version: null
        }
      }

      if (item.name === 'node') {
        return {
          name: item.name,
          kind: item.kind,
          found: true,
          path: resolvedPath,
          version: `v${process.versions.node}`
        }
      }

      if (!item.probeVersion) {
        return {
          name: item.name,
          kind: item.kind,
          found: true,
          path: resolvedPath,
          version: null
        }
      }

      let version = null
      try {
        const { stdout, stderr } = await run(resolvedPath, ['--version'], {
          env,
          timeout: 800
        })
        const firstLine = (stdout || stderr || '').trim().split('\n')[0]?.trim() || ''
        if (firstLine && !firstLine.startsWith('{')) {
          version = firstLine.slice(0, 64)
        }
      } catch {
        version = null
      }

      return {
        name: item.name,
        kind: item.kind,
        found: true,
        path: resolvedPath,
        version
      }
    })
  )
}

async function inspectTrackerPlugin(repoRoot) {
  const candidates = [
    join(repoRoot, 'orca-plugin.json'),
    resolve(UI_DIR, '..', '..', 'orca-plugin.json')
  ]

  for (const manifestPath of candidates) {
    try {
      const st = await stat(manifestPath)
      if (!st.isFile()) continue
      const raw = await readFile(manifestPath, 'utf8')
      const data = JSON.parse(raw)
      if (data.id !== 'ass3m') continue
      const mainFile = typeof data.main === 'string' ? join(dirname(manifestPath), data.main) : null
      let mainExists = false
      if (mainFile) {
        mainExists = await stat(mainFile).then(s => s.isFile()).catch(() => false)
      }
      const valid = Boolean(
        data.id === 'ass3m' &&
          typeof data.version === 'string' &&
          data.version &&
          mainExists
      )
      return {
        found: true,
        valid,
        path: manifestPath,
        id: data.id || null,
        version: data.version || null,
        execution: data.execution || null,
        orcaEngine: data.engines?.orca || null,
        mainExists
      }
    } catch {
      // Try next candidate
    }
  }

  return {
    found: false,
    valid: false,
    path: null,
    id: null,
    version: null,
    execution: null,
    orcaEngine: null,
    mainExists: false
  }
}

async function trackerHostStatus(env) {
  const orca = await findExecutableOnPath('orca', env.PATH)
  if (!orca) return null
  try {
    const { stdout } = await run(orca, ['plugin', 'list', '--environment', 'local', '--json'], { env, timeout: 1500 })
    const data = JSON.parse(stdout)
    const rows = data.result?.plugins
    if (data.ok !== true || data.result?.truncated || !Array.isArray(rows) ||
        rows.some(p => typeof p?.pluginKey !== 'string' || !p.pluginKey)) return null
    const matches = rows.filter(p => p.pluginKey.endsWith('.ass3m') || p.pluginKey === 'local.mergecraft-tracker')
    if (matches.length > 1) return 'Ambiguous registration'
    const [tracker] = matches
    if (!['local.ass3m', 'andiez02dev.ass3m'].includes(tracker?.pluginKey)) return 'Not loaded'
    if (tracker.needsReconsent !== false) return 'Consent required'
    if (tracker.enabled === false || tracker.disabled || tracker.stale) return 'Unavailable'
    return ['running', 'idle'].includes(tracker.status) ? tracker.status : 'Not loaded'
  } catch {
    return null
  }
}

async function listMergedLocalBranches(cwd, env) {
  try {
    await run('git', ['-C', cwd, 'show-ref', '--verify', '--quiet', 'refs/heads/main'], { env, timeout: 2000 })
  } catch (err) {
    if (err.code !== 1) throw new HttpError(409, 'Unable to read local main')
    return { baseBranch: 'main', baseExists: false, branches: [] }
  }

  const [worktrees, refs] = await Promise.all([
    run('git', ['-C', cwd, 'worktree', 'list', '--porcelain', '-z'], {
      env, timeout: 3000, maxBuffer: 4 * 1024 * 1024
    }),
    run('git', [
      '-C', cwd, 'for-each-ref', '--merged=refs/heads/main',
      '--format=%(refname:strip=2)%00%(objectname)', 'refs/heads/'
    ], { env, timeout: 3000, maxBuffer: 2 * 1024 * 1024 })
  ]).catch(() => {
    throw new HttpError(409, 'Unable to verify merged branches and worktree checkouts')
  })
  const checkedOut = new Set(worktrees.stdout.split('\0')
    .filter(field => field.startsWith('branch refs/heads/'))
    .map(field => field.slice('branch refs/heads/'.length)))
  const stdout = refs.stdout
  const branches = []
  for (const line of stdout.split('\n')) {
    if (!line) continue
    const nulIdx = line.indexOf('\0')
    if (nulIdx === -1) continue
    const name = line.slice(0, nulIdx).trim()
    const headSha = line.slice(nulIdx + 1).trim().toLowerCase()
    if (!name || name.startsWith('-')) continue
    if (PROTECTED_BRANCHES.has(name)) continue
    branches.push({
      name,
      mergedInto: 'main',
      checkedOut: checkedOut.has(name),
      headSha,
      headShort: headSha.slice(0, 7)
    })
  }

  branches.sort((a, b) => WORKTREE_COLLATOR.compare(a.name, b.name))
  return {
    baseBranch: 'main',
    baseExists: true,
    branches
  }
}

export async function inspectDoctor(repo, options = {}) {
  const env = options.env || process.env
  const homeDir = env.HOME || homedir()

  const [installLinks, clis, plugin, hostStatus, merged] = await Promise.all([
    inspectInstallLinks(homeDir),
    inspectCliBinaries(env),
    inspectTrackerPlugin(repo.root),
    trackerHostStatus(env),
    listMergedLocalBranches(repo.root, env)
  ])

  return {
    checkedAt: new Date().toISOString(),
    repo: { name: repo.name, root: repo.root },
    installLinks,
    clis,
    plugin: { ...plugin, hostStatus },
    mergedBranches: merged
  }
}

function validateBranchNameSyntax(branch) {
  if (typeof branch !== 'string' || branch.length === 0 || branch.length > 255) {
    throw new HttpError(400, 'Branch name must be a non-empty string')
  }
  if (branch.startsWith('-')) {
    throw new HttpError(400, 'Branch name must not start with "-"')
  }
  if (PROTECTED_BRANCHES.has(branch)) {
    throw new HttpError(400, `Refusing to delete protected branch '${branch}'`)
  }
  if (
    /[\s\x00-\x1f\x7f~^:?*[\]\\]/.test(branch) ||
    branch.includes('..') ||
    branch.includes('@{') ||
    branch.includes('//') ||
    branch.startsWith('/') ||
    branch.endsWith('/') ||
    branch.endsWith('.') ||
    branch.endsWith('.lock')
  ) {
    throw new HttpError(400, `Invalid Git branch name '${branch}'`)
  }
}

export async function deleteMergedLocalBranch(repo, body, beforeWrite) {
  const { branch, headSha, confirmed } = body
  const env = repo.env
  validateBranchNameSyntax(branch)
  if (confirmed !== true || typeof headSha !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(headSha)) {
    throw new HttpError(400, 'Confirm the selected branch and its tip before deleting')
  }

  const merged = await listMergedLocalBranches(repo.root, env)
  const candidate = merged.branches.find(item => item.name === branch)
  if (!candidate) throw new HttpError(409, 'Branch is missing or no longer merged into main')
  if (candidate.checkedOut) throw new HttpError(409, 'Branch is checked out in a worktree')
  if (candidate.headSha !== headSha) throw new HttpError(409, 'Branch tip changed. Run checks and confirm again.')

  await beforeWrite()
  try {
    await run('git', ['-C', repo.root, 'branch', '-d', '--', branch], {
      env, timeout: 3000
    })
  } catch (err) {
    throw new HttpError(409, `git branch -d refused '${branch}': ${err?.stderr?.trim() || err?.message || String(err)}`)
  }

  return { ok: true, deleted: branch }
}
