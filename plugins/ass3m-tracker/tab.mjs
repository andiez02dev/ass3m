import { execFile } from 'node:child_process'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)

export function pluginKey(moduleUrl = import.meta.url) {
  const root = resolve(dirname(fileURLToPath(moduleUrl)), '..', '..')
  const hash = basename(root)
  const key = basename(dirname(root))
  const parent = basename(dirname(dirname(root)))
  if (parent === 'plugins' && /^[0-9a-f]{64}$/.test(hash) && /^(local|andiez02dev)\.ass3m$/.test(key)) {
    return key
  }
  return 'local.ass3m'
}

export function runOrca(args) {
  const cli = process.env.ORCA_CLI_COMMAND || (process.platform === 'darwin' && process.resourcesPath
    ? join(process.resourcesPath, 'bin', 'orca') : process.platform === 'linux' ? 'orca-ide' : 'orca')
  return run(cli, args, { timeout: 10000 })
}

function stateRoot(env = process.env) {
  const state = env.XDG_STATE_HOME || ''
  return isAbsolute(state) ? state : join(env.HOME || homedir(), '.local/state')
}

export function tabFolder(env, legacy = false) {
  return join(stateRoot(env), legacy ? 'mergecraft' : 'ass3m', 'ASS3M')
}

function directories(folder, create) {
  let path = '/'
  for (const part of folder.split('/').filter(Boolean)) {
    path = join(path, part)
    if (create) {
      try { mkdirSync(path, { mode: 0o700 }) } catch (error) {
        if (error.code !== 'EEXIST') throw error
      }
    }
    const info = lstatSync(path, { throwIfNoEntry: false })
    if (!info) return false
    if (!info.isDirectory()) throw new Error('Expected a directory at ' + path)
  }
  return true
}

function ensureFile(path, content, create) {
  let fd
  try {
    if (create) fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    if (create) {
      try { writeFileSync(fd, content) } finally { closeSync(fd) }
      return
    }
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
  }
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const entry = fstatSync(fd)
    const expected = Buffer.from(content)
    if (!entry.isFile() || entry.nlink !== 1 || entry.size !== expected.length) {
      throw new Error('Unexpected file at ' + path)
    }
    const buffer = Buffer.alloc(expected.length + 1)
    const size = readSync(fd, buffer, 0, buffer.length, 0)
    if (!buffer.subarray(0, size).equals(expected)) throw new Error('Unexpected contents at ' + path)
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function statePath(path) {
  if (lstatSync(path, { throwIfNoEntry: false })) return realpathSync(path)
  return join(statePath(dirname(path)), basename(path))
}

function trackerFile(env, list, selected) {
  const refresh = 'Refresh the full workspace list first.'
  if (!Array.isArray(list?.workspaces)) throw new Error(refresh)
  const root = statePath(stateRoot(env))
  const paths = new Map()
  for (const legacy of [false, true]) {
    const literal = tabFolder(env, legacy)
    const physical = tabFolder({ XDG_STATE_HOME: root }, legacy)
    paths.set(literal, physical)
    paths.set(physical, physical)
  }
  const matches = list.workspaces.filter(ws => paths.has(ws.path))
  const [ws] = matches
  if (matches.length > 1 || (ws && (ws.kind !== 'folder' || !ws.id || !['local', null].includes(ws.hostId)))) {
    throw new Error('Resolve conflicting ASS3M Tracker folders in Orca before opening.')
  }
  if (selected && selected !== ws) return false
  const canCreate = !selected && list.truncated === false
  if (!canCreate && !ws) throw new Error(refresh)
  const folder = paths.get(ws?.path ?? tabFolder(env))
  const exists = directories(folder, false)
  if (ws && !exists) throw new Error('Restore the registered Tracker folder at ' + folder)
  if (!exists) directories(folder, true)
  ensureFile(join(folder, '.gitignore'), '*\n', !exists)
  const file = join(folder, 'ASS3M Tracker')
  if (!canCreate && !lstatSync(file, { throwIfNoEntry: false })) throw new Error(refresh)
  ensureFile(file, '', canCreate)
  return file
}

export function isTrackerWorkspace(ws, list) {
  if (ws?.kind !== 'folder') return false
  try {
    return Boolean(trackerFile(process.env, list, ws))
  } catch {
    return false
  }
}

export function ensureTabFile(env, list = { workspaces: [], truncated: false }) {
  return trackerFile(env, list)
}

export async function openTab(runCli = runOrca, env, key = pluginKey(), list) {
  const file = ensureTabFile(env, list)
  try {
    await runCli(['plugin', 'open', key, '--editor', file, '--environment', 'local', '--json'])
  } catch (error) {
    let message
    try { message = JSON.parse(error.stdout)?.error?.message } catch {}
    throw new Error(message || error.stderr?.trim() || error.message)
  }
}
