import { migrationNotice } from '../../ass3m/ui/config.mjs'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { classify } from './checkout.mjs'
import { safeFlowFile } from './flow.mjs'

const run = promisify(execFile)
const planPath = '.flow/plan.md'
const namePattern = /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/
const terminalLimit = 50

function localCommandContext() {
  const env = { ...process.env }
  // Orca interprets ORCA_ENVIRONMENT as a saved selector, even for the value 'local'.
  delete env.ORCA_ENVIRONMENT
  delete env.ORCA_PAIRING_CODE
  delete env.ORCA_REMOTE_PAIRING
  // A desktop-launched Orca may not inherit the login shell's PATH.
  const bin = join(homedir(), '.local/bin')
  const cli = process.env.ORCA_CLI_COMMAND || (process.platform === 'darwin' && process.resourcesPath
    ? join(process.resourcesPath, 'bin', 'orca') : '')
  env.PATH = [bin, isAbsolute(cli) && dirname(cli), env.PATH || '/usr/bin:/bin'].filter(Boolean).join(':')
  return { env, bin, cli }
}

function runInstalledAss3m(args, cwd) {
  const { env, bin } = localCommandContext()
  return run(join(bin, 'ass3m'), args, { cwd, env, timeout: 90000 })
}

async function liveTabTitles(path, worktreeId, terminals) {
  const { env, cli } = localCommandContext()
  if (!isAbsolute(cli)) return null
  const handles = terminals.map(t => t?.id)
  if (handles.some(id => typeof id !== 'string' || !id) || new Set(handles).size !== handles.length) return null
  // The identity selector binds the workspace even though the CLI returns its physical ID.
  const byIdentity = worktreeId.startsWith('identity:')
  const selector = byIdentity ? worktreeId : 'path:' + path
  try {
    const args = ['terminal', 'list', '--worktree', selector,
      '--limit', String(terminalLimit), '--json', '--environment', 'local']
    const { stdout } = await run(cli, args, { cwd: path, env, timeout: 3000, maxBuffer: 512 * 1024 })
    const { ok, result } = JSON.parse(stdout)
    if (ok !== true || result?.truncated !== false || !Array.isArray(result.terminals) ||
        result.terminals.length > terminalLimit) return null
    const titles = []
    for (const id of handles) {
      const matches = result.terminals.filter(row => row?.handle === id)
      const [row] = matches
      if (matches.length !== 1 || row.worktreePath !== path ||
          row.executionHostId !== 'local' || typeof row.title !== 'string' || !row.title.trim()) return null
      if (typeof row.worktreeId !== 'string' || !row.worktreeId.trim() || /[\x00-\x1f\x7f]/.test(row.worktreeId) ||
          (!byIdentity && row.worktreeId !== worktreeId)) return null
      titles.push(row.title)
    }
    return titles
  } catch {
    return null
  }
}

export async function safePlan(root, options) {
  return Boolean(await safeFlowFile(root, 'plan.md', options))
}

export async function trackedCheckout(checkout, options) {
  return checkout.linked || checkout.branch.startsWith('feature/') ||
    (checkout.branch !== '' && await safePlan(checkout.root, options))
}

async function localRoot(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || /^[\\/]{2}|[\x00-\x1f]/.test(path)) return null
  return realpath(path).catch(() => null)
}

export async function actionTarget(host, expected, published) {
  const [list, projects] = await Promise.all([
    host.call('workspace.list'), host.call('project.list')
  ])
  const project = projects.projects.find(p => p.id === expected.projectId && p.hostId === 'local')
  if (project?.kind !== 'git') return null
  const repo = await localRoot(project.path)
  if (!repo) return null
  if (expected.kind === 'new') {
    const checkout = await classify(repo, new Map(), Date.now())
    return checkout?.root === repo && !checkout.linked ? { ...checkout, path: repo, repo, list } : null
  }
  const workspace = list.workspaces.find(ws => ws.id === expected.workspaceId)
  if (workspace?.kind !== 'worktree' || workspace.hostId !== 'local' ||
      workspace.projectId !== expected.projectId) return null
  const path = await localRoot(workspace.path)
  const checkout = path && await classify(path, new Map(), Date.now())
  if (!checkout || checkout.root !== path || dirname(checkout.common) !== repo) return null
  if (published && (published.root !== path || published.branch !== checkout.branch ||
      published.common !== checkout.common || published.head !== checkout.head || published.projectId !== expected.projectId)) return null
  return { ...checkout, path, repo, list }
}

function refused(message, tone = 'danger') {
  return { ok: false, message, tone }
}

async function creationArgs(target, input) {
  const name = input.name?.trim()
  const base = input.base?.trim()
  if (!name || name.length > 100 || !namePattern.test(name)) {
    return refused('Use a worktree name with letters, numbers and hyphens.')
  }
  if (base) {
    try {
      if (base.startsWith('-') || base.length > 255) throw new Error('Invalid base')
      await run('git', ['check-ref-format', 'refs/heads/' + base], { cwd: target.repo, timeout: 2000 })
      await run('git', ['rev-parse', '--verify', '--end-of-options', base + '^{commit}'],
        { cwd: target.repo, timeout: 2000 })
    } catch {
      return refused('Choose an existing base branch in this repository.')
    }
  }
  if (target.list.truncated) return refused('Orca returned a partial worktree list. Try again when the full list is available.')
  const lowerName = name.toLowerCase()
  const { stdout } = await run('git', ['worktree', 'list', '--porcelain', '-z'], { cwd: target.repo, timeout: 2000 })
  const known = stdout.split('\0').some(field =>
    /^(worktree|branch) /.test(field) && basename(field.slice(field.indexOf(' ') + 1)).toLowerCase() === lowerName)
  const listed = target.list.workspaces.some(ws => ws.projectId === input.projectId &&
    ws.hostId === 'local' && ws.name?.toLowerCase() === lowerName)
  if (known || listed) return refused('A worktree with that name already exists in this repository.')
  const args = ['new', name, '-r', target.repo]
  if (base) args.push('-b', base)
  return { args, lowerName }
}

function reservationKey(kind, ...identity) {
  const digest = createHash('sha256').update(JSON.stringify([kind, ...identity])).digest('hex')
  return 'tracker-action-' + digest
}

function createdWorktree(output) {
  // The launcher prints this receipt before it starts creating terminal panes.
  return /^worktree: ([^\r\n]+)(?:\r?\n|$)/.exec(output || '')?.[1]
}

async function switchToLayout(host, input, path) {
  if (!path) return false
  const { workspaces, truncated } = await host.call('workspace.list')
  if (truncated) return false
  const candidates = workspaces.filter(ws => ws.kind === 'worktree' && ws.hostId === 'local' &&
    ws.projectId === input.projectId && ws.id && (!input.workspaceId || ws.id === input.workspaceId))
  const paths = await Promise.all(candidates.map(ws => localRoot(ws.path)))
  const matches = candidates.filter((_, index) => paths[index] === path)
  if (matches.length !== 1) return false
  const workspaceId = matches[0].id
  const context = await host.call('workspace.readContext').catch(() => null)
  if (context?.workspaceId === workspaceId) return true
  return (await host.call('workspace.open', { workspaceId }))?.opened === true
}

export function registerActions(orca, runAss3m = runInstalledAss3m, available = () => true,
  { staleTask = () => null, checkoutFor, lock = { busy: false } } = {}) {
  const { host } = orca
  // Native terminal listings can lag the result of a successful launcher command.
  let lastLayout
  orca.panels.handle('tracker.projects', async () => {
    const { projects } = await host.call('project.list')
    return projects.filter(p => p.hostId === 'local' && p.kind === 'git')
      .map(({ id, name }) => ({ id, name }))
  })
  orca.panels.handle('tracker.action', async (input, { signal } = {}) => {
    const kind = input?.kind
    const fields = kind === 'new' ? ['kind', 'projectId', 'name', 'base'] : ['kind', 'workspaceId', 'projectId']
    if (!['new', 'layout', 'plan'].includes(kind) ||
        (kind !== 'new' && !input.workspaceId) || !input.projectId ||
        Object.entries(input).some(([key, value]) => !fields.includes(key) || typeof value !== 'string')) {
      return refused('Invalid Tracker action.')
    }
    if (kind !== 'new' && !available(input.workspaceId)) {
      return staleTask(input) ?? refused('That worktree is no longer available.', 'neutral')
    }
    if (lock.busy) return refused('A Tracker action is already in progress.', 'neutral')
    lock.busy = true
    try {
      const published = kind === 'new' ? null : checkoutFor?.(input.workspaceId)
      const target = await actionTarget(host, input, published)
      const stale = 'The local target changed or is unavailable. Try again.'
      if (!target) return refused(stale)
      const stillSame = async () => {
        if (signal?.aborted) return false
        const current = await actionTarget(host, input, published)
        return !signal?.aborted && current?.path === target.path &&
          current.repo === target.repo && current.linked === target.linked &&
          (kind !== 'plan' || await trackedCheckout(current))
      }
      if (kind === 'plan') {
        if (!await trackedCheckout(target) || !await safePlan(target.path)) {
          return refused('Plan unavailable for this worktree.')
        }
        if (signal?.aborted) return refused(stale)
        const workspace = await host.call('workspace.open', { workspaceId: input.workspaceId })
        if (!workspace?.opened) return refused('Orca could not open this worktree.')
        if (!await stillSame() || !await safePlan(target.path) || signal?.aborted) {
          return refused('Plan unavailable or the target changed.')
        }
        const opened = await host.call('editor.open', { workspaceId: input.workspaceId, path: planPath })
        return opened?.opened ? { ok: true } : refused('Orca could not open this plan.')
      }

      const notice = await migrationNotice()
      if (notice) return refused(notice.message, 'neutral')
      let args, cwd, identity, terminals
      const inspect = 'Could not verify the open panes. Inspect the worktree in Orca and try again.'
      if (kind === 'new') {
        const creation = await creationArgs(target, input)
        if (!creation.args) return creation
        args = creation.args
        cwd = target.repo
        identity = [target.repo, creation.lowerName]
      } else {
        if (!target.linked) return refused('Layout requires a linked worktree.')
        const current = await host.call('terminal.list', { workspaceId: input.workspaceId })
        if (current.truncated) return refused('Orca returned a partial terminal list. Check the worktree before opening a layout.')
        terminals = current.terminals
        if (!Array.isArray(terminals) || terminals.length > terminalLimit) return refused(inspect, 'neutral')
        if (terminals.some(t => /^(lead · |builder · )/.test(t?.title || '')) ||
            (lastLayout?.path === target.path && Date.now() - lastLayout.at < 5000)) {
          return refused('An ASS3M layout is already open or starting.', 'neutral')
        }
        args = ['open', target.path]
        cwd = target.path
        identity = [target.path]
      }

      // shortcut: hold uncertain attempts for 5 minutes, revisit if Orca can confirm launch completion.
      const key = reservationKey(kind, ...identity)
      const { value } = await host.call('storage.get', { key })
      if (kind === 'layout' && Array.isArray(value)) {
        if (terminals.some(t => value.includes(t.id))) return refused('An ASS3M layout is already open.', 'neutral')
      } else if (value !== null && value !== true &&
                 (typeof value !== 'number' || Date.now() - value < 5 * 60_000)) {
        return refused('A previous attempt may have started. Check Orca before continuing from a terminal.')
      }
      if (kind === 'layout' && terminals.length) {
        const titles = await liveTabTitles(target.path, input.workspaceId, terminals)
        if (!titles) return refused(inspect, 'neutral')
        const suffix = ' · ' + basename(target.path)
        if (titles.some(title => title === 'ASS3M' + suffix || title === 'Mergecraft' + suffix)) {
          return refused('An ASS3M layout is already open or starting.', 'neutral')
        }
      }
      if (!await stillSame()) return refused(stale)
      const reservation = await host.call('storage.set', { key, value: Date.now() })
      if (!reservation?.ok) return refused('Could not reserve this action safely.')
      if (!await stillSame().catch(() => false)) {
        await host.call('storage.delete', { key })
        return refused(stale)
      }
      const pending = await migrationNotice()
      if (pending) {
        await host.call('storage.delete', { key })
        return refused(pending.message, 'neutral')
      }
      let receipt
      try {
        receipt = await runAss3m(args, cwd)
      } catch (error) {
        if (error.syscall?.startsWith('spawn ') && ['ENOENT', 'EACCES'].includes(error.code)) {
          await host.call('storage.delete', { key })
          const binPath = join(process.env.HOME || homedir(), '.local/bin/ass3m')
          const exists = await lstat(binPath).then(() => true).catch(() => false)
          if (!exists) {
            return { ok: false, message: 'ASS3M is not set up yet. Set up ASS3M first.', tone: 'neutral', missingRuntime: true }
          }
          return refused('The installed ass3m command could not start.')
        }
        const created = kind === 'new' && createdWorktree(error.stdout)
        if (created) {
          const path = await localRoot(created)
          if (path) await host.call('storage.set', { key: reservationKey('layout', path), value: Date.now() })
          return refused('The worktree was created, but the layout may be incomplete. Check it in Orca before continuing.', 'warning')
        }
        return refused('ASS3M could not confirm completion. Check the worktree and any open terminals before continuing.')
      }
      const layoutPath = kind === 'layout' ? target.path : await localRoot(createdWorktree(receipt?.stdout))
      if (layoutPath) {
        lastLayout = { path: layoutPath, at: Date.now() }
        const panes = /^lead=(\S+) builder=(\S+) tracker=(\S+)[ \t]*$/m.exec(receipt?.stdout || '')
        const handles = panes?.slice(1).filter(handle => handle !== 'plugin')
        await host.call('storage.set', { key: reservationKey('layout', layoutPath), value: handles || lastLayout.at })
      }
      const switched = await switchToLayout(host, input, layoutPath).catch(() => false)
      if (!switched) {
        return { ok: true, tone: 'warning', message: kind === 'new'
          ? 'Worktree created and layout opened, but Orca could not switch to the worktree.'
          : 'Layout opened, but Orca could not switch to the worktree.' }
      }
      if (kind === 'new') await host.call('storage.delete', { key })
      return { ok: true, message: kind === 'new' ? 'Worktree created and layout opened.' : 'Layout opened.' }
    } catch {
      return refused('Tracker could not complete the action. Check Orca before trying again.')
    } finally {
      lock.busy = false
    }
  })
}
