import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { promisify } from 'node:util'
import { checkoutIdentity, discoverRepo, gitEnvironment, HttpError } from './flow.mjs'

const run = promisify(execFile)
const CLI_TIMEOUT = 1000
const PATH_TIMEOUT = 500
const VALIDATION_BUDGET = 2000
const MAX_INVENTORY_BYTES = 1024 * 1024

async function directoryIdentity(path) {
  if (await realpath(path) !== path) throw new Error('Directory moved')
  const info = await stat(path, { bigint: true })
  if (!info.isDirectory()) throw new Error('Expected a directory')
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`
}

async function identify(repo) {
  const [rootIdentity, commonIdentity] = await Promise.all([
    directoryIdentity(repo.root), directoryIdentity(repo.commonDir)
  ])
  return { ...repo, rootIdentity, commonIdentity }
}

const storageKey = repo => JSON.stringify([repo.commonDir, repo.commonIdentity])
const pinKey = repo => JSON.stringify([storageKey(repo), repo.root, repo.rootIdentity])
const publicRepo = ({ id, label, root }) => ({ id, label, root })

function localGitRow(row) {
  if (row?.kind !== 'git' || typeof row.id !== 'string' || !row.id ||
      typeof row.path !== 'string' || !isAbsolute(row.path) || row.path.startsWith('//') ||
      /[\x00-\x1f\x7f\\]/.test(row.path) || typeof row.displayName !== 'string') return false
  if (row.remote || row.isRemote || row.remoteId || row.remoteHost || row.sshHost || row.ssh ||
      row.environmentId && row.environmentId !== 'local') return false
  if (row.environment != null && row.environment !== 'local') return false
  return true
}

function safeLabel(value) {
  return value.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 160)
}

export async function createRepoInventory(cwd, env) {
  const gitEnv = gitEnvironment(env)
  const orcaEnv = Object.fromEntries(Object.entries(gitEnv).filter(([key]) =>
    !['ORCA_ENVIRONMENT', 'ORCA_PAIRING_CODE', 'ORCA_REMOTE_PAIRING'].includes(key)
  ))
  const launchRepo = await identify(await discoverRepo(cwd, gitEnv))
  const launch = Object.freeze({
    ...launchRepo, id: randomBytes(16).toString('hex'), label: safeLabel(launchRepo.name) || 'Launch repository'
  })
  const pins = new Map([[pinKey(launch), launch]])
  let active = new Map([[launch.id, launch]])
  let pendingInventory

  async function scan() {
    try {
      const { stdout } = await run('orca', ['repo', 'list', '--environment', 'local', '--json'], {
        env: orcaEnv, timeout: CLI_TIMEOUT, maxBuffer: MAX_INVENTORY_BYTES, killSignal: 'SIGKILL'
      })
      const data = JSON.parse(stdout)
      if (data?.ok !== true || !Array.isArray(data.result?.repos)) return null
      const rows = data.result.repos.filter(localGitRow)
      const deadline = Date.now() + VALIDATION_BUDGET
      const valid = []
      for (let i = 0; i < rows.length; i += 8) {
        const timeout = Math.min(PATH_TIMEOUT, deadline - Date.now())
        if (timeout <= 0) return null
        const batch = await Promise.all(rows.slice(i, i + 8).map(async row => {
          try {
            const repo = await discoverRepo(row.path, gitEnv, { registered: true, timeout })
            return repo && { row, repo: await identify(repo) }
          } catch {
            return null
          }
        }))
        valid.push(...batch.filter(Boolean))
      }
      if (Date.now() > deadline) return null

      const byRegistration = new Map()
      for (const { row, repo } of valid) {
        const targets = byRegistration.get(row.id) || new Set()
        targets.add(storageKey(repo))
        byRegistration.set(row.id, targets)
      }
      return valid.filter(({ row }) => byRegistration.get(row.id).size === 1)
    } catch {
      return null
    }
  }

  async function verify(repo) {
    try {
      const current = await identify(repo)
      if (pinKey(current) === pinKey(repo)) {
        if (repo.bare) return
        const checkout = await checkoutIdentity(repo.root, gitEnv)
        if (checkout.root === repo.root && checkout.commonDir === repo.commonDir) return
      }
    } catch {
      // A missing checkout or Git directory cannot serve this repository ID.
    }
    throw new HttpError(409, 'Repository is no longer available. Select a repository again.')
  }

  async function list() {
    if (!pendingInventory) {
      pendingInventory = scan().then(rows => {
        const visible = new Map([[launch.id, launch]])
        if (rows) {
          const included = new Set([storageKey(launch)])
          for (const { row, repo } of rows) {
            const storage = storageKey(repo)
            if (included.has(storage)) continue
            included.add(storage)
            const key = pinKey(repo)
            let pin = pins.get(key)
            if (!pin) {
              const label = safeLabel(row.displayName) || safeLabel(repo.name) || 'Repository'
              pin = Object.freeze({ ...repo, id: randomBytes(16).toString('hex'), label })
              pins.set(key, pin)
            }
            visible.set(pin.id, pin)
          }
          active = visible
        }
        return { launchId: launch.id, repos: [...visible.values()].map(publicRepo) }
      }).finally(() => { pendingInventory = null })
    }
    return pendingInventory
  }

  function get(id) {
    const repo = active.get(id)
    if (!repo) throw new HttpError(404, 'Unknown repository ID')
    return repo
  }

  async function verifyWrite(repo) {
    if (repo !== launch) {
      const rows = await scan()
      if (!rows?.some(entry => pinKey(entry.repo) === pinKey(repo)) || active.get(repo.id) !== repo) {
        throw new HttpError(409, 'Repository registration cannot be verified. Select a repository again.')
      }
    }
    await verify(repo)
  }

  return { launch, list, get, verify, verifyWrite }
}
