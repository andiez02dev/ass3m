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
  if (parent === 'plugins' && /^[0-9a-f]{64}$/.test(hash) && /^[^./\\]+\.mergecraft-tracker$/.test(key)) {
    return key
  }
  return 'local.mergecraft-tracker'
}

export function runOrca(args) {
  const cli = process.env.ORCA_CLI_COMMAND || (process.platform === 'darwin' && process.resourcesPath
    ? join(process.resourcesPath, 'bin', 'orca') : process.platform === 'linux' ? 'orca-ide' : 'orca')
  return run(cli, args, { timeout: 10000 })
}

export function tabFolder(env = process.env) {
  const state = env.XDG_STATE_HOME || ''
  return join(isAbsolute(state) ? state : join(env.HOME || homedir(), '.local/state'), 'mergecraft', 'ASS3M')
}

function ensureDirectory(path) {
  try {
    mkdirSync(path, { mode: 0o700 })
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
  }
  if (!lstatSync(path).isDirectory()) throw new Error('Expected a directory at ' + path)
}

function ensureFile(path, content) {
  let fd
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    writeFileSync(fd, content)
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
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

export function ensureTabFile(env) {
  const folder = tabFolder(env)
  const mergecraft = dirname(folder)
  mkdirSync(dirname(mergecraft), { recursive: true })
  ensureDirectory(mergecraft)
  ensureDirectory(folder)
  const realFolder = realpathSync(folder)
  ensureFile(join(realFolder, '.gitignore'), '*\n')
  const file = join(realFolder, 'ASS3M Tracker')
  ensureFile(file, '')
  return file
}

export async function openTab(runCli = runOrca, env, key = pluginKey()) {
  const file = ensureTabFile(env)
  try {
    await runCli(['plugin', 'open', key, '--editor', file, '--environment', 'local', '--json'])
  } catch (error) {
    let message
    try { message = JSON.parse(error.stdout)?.error?.message } catch {}
    throw new Error(message || error.stderr?.trim() || error.message)
  }
}
