import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'

const phases = new Set(['planned', 'building', 'built', 'review-pass', 'changes'])
const phaseLabel = {
  planned: 'Planned', building: 'Building', built: 'Built', changes: 'Changes requested',
  'review-pass': 'Review passed', 'no plan': 'No plan', unavailable: 'Unavailable', unknown: 'Unknown'
}
const run = promisify(execFile)
let timer

async function header(file) {
  let handle
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = await handle.stat()
    if (!stat.isFile()) throw new Error('Invalid flow file')
    const bytes = Buffer.alloc(16384)
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
    const text = bytes.toString('utf8', 0, bytesRead)
    const complete = bytesRead < stat.size ? text.slice(0, text.lastIndexOf('\n') + 1) : text
    return complete.split(/^## /m, 1)[0]
  } catch (error) {
    if (error.code === 'ENOENT') return ''
    throw error
  } finally {
    await handle?.close()
  }
}

async function progress(path, selected) {
  const flow = join(path, '.flow')
  try {
    if (!(await lstat(flow)).isDirectory()) return null
  } catch {
    return null
  }
  try {
    const plan = await header(join(flow, 'plan.md'))
    const phase = /^Status:[ \t]*(.*)$/m.exec(plan)?.[1].trim()
    const baseHeaders = selected ? [...plan.matchAll(/^Base branch:[ \t]*(.*)$/gm)] : []
    const base = baseHeaders.length === 1 ? baseHeaders[0][1].trim().replace(/^refs\/heads\//, '') : ''
    return { phase: phases.has(phase) ? phase : plan ? 'unknown' : 'no plan', base }
  } catch {
    return { phase: 'unavailable' }
  }
}

async function stamp(path) {
  const stat = await lstat(path, { bigint: true }).catch(() => null)
  if (!stat || !(stat.isFile() || stat.isDirectory())) return null
  return `${stat.dev}:${stat.ino}:${stat.ctimeNs}`
}

async function classify(path, cache, now) {
  const marker = await stamp(join(path, '.git'))
  const cached = cache.get(path)
  if (cached && cached.marker === marker && now < cached.expires &&
      cached.headStamp === await stamp(cached.head)) return cached
  cache.delete(path)
  try {
    const { stdout } = await run('git', ['-C', path, 'rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir',
      '--symbolic-full-name', '--revs-only', 'HEAD'],
      { timeout: 2000 })
    const [dir, common, refName] = stdout.trimEnd().split('\n')
    if (!dir || !common) return null

    const linked = dir !== common
    const head = join(dir, 'HEAD')
    const headStamp = await stamp(head)
    let branch = refName?.startsWith('refs/heads/') ? refName.slice('refs/heads/'.length) : ''
    if (!refName) { // An unborn branch has a symbolic HEAD but no revision yet.
      try {
        const ref = await run('git', ['-C', path, 'symbolic-ref', '--quiet', 'HEAD'], { timeout: 2000 })
        branch = ref.stdout.trimEnd().replace(/^refs\/heads\//, '')
      } catch (error) {
        if (error.code !== 1) throw error // symbolic-ref exits 1 for detached HEAD.
      }
    }
    // Recheck occasionally even if only Git's shared administrative files changed.
    const result = { marker, linked, branch, head, headStamp, expires: now + 60000 }
    if (marker && headStamp) cache.set(path, result)
    return result
  } catch {
    return null
  }
}

export default async function activate(orca) {
  let snapshot = { rows: [], note: 'Loading worktrees…' }
  const classifications = new Map()
  let lastText
  async function refresh() {
    let next
    try {
      const [list, context] = await Promise.all([
        orca.host.call('workspace.list'), orca.host.call('workspace.readContext')
      ])
      const worktrees = new Map()
      let selectedPath
      let projectId = null
      for (const ws of list.workspaces) {
        if (ws?.kind !== 'worktree' || (ws.hostId !== 'local' && ws.hostId !== null) ||
            typeof ws.id !== 'string' || typeof ws.path !== 'string' || !isAbsolute(ws.path) ||
            /^[\\/]{2}/.test(ws.path) || /[\x00-\x1f]/.test(ws.path)) continue
        const path = resolve(ws.path)
        if (!worktrees.has(path)) worktrees.set(path, ws)
        if (ws.id === context?.workspaceId) {
          selectedPath = path
          projectId = typeof ws.projectId === 'string' && ws.projectId ? ws.projectId : null
          worktrees.set(path, ws)
        }
      }
      for (const path of classifications.keys()) {
        if (!worktrees.has(path)) classifications.delete(path)
      }
      const now = Date.now()
      const rows = []
      let selectedBase
      for (const [path, ws] of worktrees) {
        const selected = path === selectedPath
        const plan = await progress(path, selected)
        if (!plan) {
          classifications.delete(path)
          continue
        }
        const checkout = await classify(path, classifications, now)
        if (!checkout || (!checkout.linked && !checkout.branch.startsWith('feature/'))) continue
        const name = checkout.linked ? ws.name || basename(path) : checkout.branch
        const row = { id: ws.id, name, branch: checkout.branch, phase: plan.phase, label: phaseLabel[plan.phase],
          project: ws.project?.trim() || null, projectId: ws.projectId ?? null, selected }
        if (selected) {
          selectedBase = plan.base
          rows.unshift(row)
        } else rows.push(row)
      }
      if (projectId && selectedBase) {
        const matches = rows.filter(row => row.projectId === projectId && row.branch === selectedBase)
        if (matches.length === 1 && !matches[0].selected) matches[0].base = true
      }
      next = { projectId, project: worktrees.get(selectedPath)?.project ?? null, rows,
        note: list.truncated ? 'Orca returned a partial workspace list.' : '' }
    } catch {
      next = { rows: [], note: 'Orca workspace list unavailable.' }
    }
    const first = next.rows[0]
    const text = first?.selected ? 'Mergecraft · ' + first.label : 'Mergecraft'
    if (text !== lastText) {
      await orca.host.call('statusBar.update', { id: 'phase', text })
      lastText = text
    }
    if (JSON.stringify(snapshot) !== JSON.stringify(next)) {
      snapshot = next
      orca.panels.post('tracker.changed')
    }
  }

  let running
  let dirty
  function schedule() {
    dirty = true
    if (!running) running = (async () => {
      try {
        while (dirty) {
          dirty = false
          await refresh()
        }
      } catch (error) {
        orca.log(String(error))
      } finally {
        running = undefined
      }
    })()
    return running
  }

  orca.panels.handle('tracker.get', () => snapshot)
  orca.commands.register('tracker.open', async () => {
    // Orca 1.4.311 exposes opening a named plugin panel through its CLI.
    const cli = process.env.ORCA_CLI_COMMAND || (process.platform === 'darwin' && process.resourcesPath
      ? join(process.resourcesPath, 'bin', 'orca') : process.platform === 'linux' ? 'orca-ide' : 'orca')
    await run(cli,
      ['plugin', 'open', 'local.mergecraft-tracker', '--panel', 'tracker', '--environment', 'local', '--json'],
      { timeout: 10000 })
  })
  orca.events.on('workspace.changed', schedule)
  timer = setInterval(schedule, 15000)
  timer.unref()
  await schedule()
}

export function deactivate() {
  clearInterval(timer)
}
