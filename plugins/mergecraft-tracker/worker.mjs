import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { classify } from './checkout.mjs'
import { registerActions, safePlan } from './actions.mjs'
import { attentionQueue, counts, nextTarget, rowAgents, statusItem } from './agents.mjs'

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })
const phases = new Set(['planned', 'building', 'built', 'review-pass', 'changes'])
const phaseLabel = {
  planned: 'Planned', building: 'Building', built: 'Built', changes: 'Changes requested',
  'review-pass': 'Review passed', 'review-outdated': 'Review outdated', 'review-unverified': 'Review unverified',
  'no plan': 'No plan', unavailable: 'Unavailable', unknown: 'Unknown'
}
const run = promisify(execFile)
let timer

async function header(file, boundary = /^## /m, requireComplete = false) {
  let handle
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = await handle.stat()
    if (!stat.isFile()) throw new Error('Invalid flow file')
    const bytes = Buffer.alloc(16384)
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
    const text = bytes.toString('utf8', 0, bytesRead)
    const complete = bytesRead < stat.size ? text.slice(0, text.lastIndexOf('\n') + 1) : text
    if (requireComplete && bytesRead < stat.size && !boundary.test(complete)) return ''
    return complete.split(boundary, 1)[0]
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

async function latestReport(root, pattern, fallback) {
  const flow = join(root, '.flow')
  if (await realpath(flow) !== flow) throw new Error('Invalid flow directory')
  let latest = fallback
  for (const name of await readdir(flow)) {
    if (pattern.test(name) && (!latest || name.length > latest.length ||
        (name.length === latest.length && name > latest))) latest = name
  }
  return latest && join(flow, latest)
}

async function commitState(root, sha) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) return 'unverified'
  // A commit or amend can move a branch without changing its symbolic HEAD file.
  const { stdout } = await run('git', ['rev-parse', '--show-toplevel', '--revs-only',
    'HEAD^{commit}', sha + '^{commit}'], { cwd: root, timeout: 2000 })
  const [top, head, verified] = stdout.trimEnd().split('\n')
  if (top !== root || verified !== sha) return 'unverified'
  return head === sha ? 'current' : 'outdated'
}

async function reviewPhase(root) {
  try {
    const latest = await latestReport(root, /^review-r[1-9][0-9]*\.md$/, 'review.md')
    const review = await header(latest, /^ {0,3}##(?:[ \t]|$)|^Blocking findings:[ \t]*\r?$/m)
    const verdicts = [...review.matchAll(/^Verdict:[ \t]*(.*)$/gm)]
    const shas = [...review.matchAll(/^Reviewed SHA:[ \t]*(.*)$/gm)]
    const reviewed = shas.length === 1 ? shas[0][1].trim().toLowerCase() : ''
    if (verdicts.length !== 1 || verdicts[0][1].trim() !== 'PASS') return 'review-unverified'
    const state = await commitState(root, reviewed)
    return state === 'current' ? 'review-pass' : 'review-' + state
  } catch {
    return 'review-unverified'
  }
}

async function testerResult(root) {
  try {
    const latest = await latestReport(root, /^test-report-[1-9][0-9]*\.md$/)
    if (!latest) return undefined
    const report = await header(latest, /^ {0,3}##(?:[ \t]|$)/m, true)
    const results = [...report.matchAll(/^Result:[ \t]*(.*)$/gm)]
    const shas = [...report.matchAll(/^Tested SHA:[ \t]*(.*)$/gm)]
    const result = results[0]?.[1].trim()
    if (results.length !== 1 || !['PASS', 'FAIL', 'BLOCKED'].includes(result) || shas.length !== 1) return 'unverified'
    const state = await commitState(root, shas[0][1].trim().toLowerCase())
    if (state === 'current') return result
    return state === 'outdated' ? result + ' (outdated)' : 'unverified'
  } catch {
    return 'unverified'
  }
}

export default async function activate(orca) {
  let snapshot = { rows: [], note: 'Loading worktrees…' }
  const classifications = new Map()
  const outcomes = new Map()
  let lastStatus
  let cursor

  function publish(next) {
    if (JSON.stringify(snapshot) !== JSON.stringify(next)) {
      snapshot = next
      orca.panels.post('tracker.changed')
    }
  }

  async function refresh() {
    let next
    let unavailable = false
    const observedOutcomes = new Map(outcomes)
    const listedTerminals = new Set()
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
      let selection
      for (const [path, ws] of worktrees) {
        const selected = path === selectedPath
        const plan = await progress(path, selected)
        if (!plan && (!selected || ws.hostId !== 'local' || !projectId)) {
          classifications.delete(path)
          continue
        }
        const checkout = await classify(path, classifications, now)
        if (selected && ws.hostId === 'local' && projectId && checkout &&
            checkout.root === await realpath(path).catch(() => null)) {
          const eligible = plan && (checkout.linked || checkout.branch.startsWith('feature/'))
          selection = { workspaceId: ws.id, projectId, project: ws.project?.trim() || null,
            linked: checkout.linked, plan: Boolean(eligible && await safePlan(checkout.root)) }
        }
        if (!plan || !checkout || (!checkout.linked && !checkout.branch.startsWith('feature/'))) continue
        const name = checkout.linked ? ws.name || basename(path) : checkout.branch
        const phase = plan.phase === 'review-pass' ? await reviewPhase(checkout.root) : plan.phase
        const row = { id: ws.id, name, branch: checkout.branch, phase, label: phaseLabel[phase],
          project: ws.project?.trim() || null, projectId: ws.projectId ?? null, selected }
        const tester = await testerResult(checkout.root)
        if (tester) row.tester = tester
        if (selected) selectedBase = plan.base
        rows.push(row)
      }
      rows.sort((a, b) => collator.compare(a.name, b.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      await Promise.all(rows.map(async row => {
        try {
          const { agents } = await orca.host.call('agents.list', { workspaceId: row.id })
          row.agents = rowAgents(agents, outcomes)
          for (const agent of row.agents) listedTerminals.add(agent.terminalId)
        } catch {
          row.agents = null
          unavailable = true
        }
      }))
      if (projectId && selectedBase) {
        const matches = rows.filter(row => row.projectId === projectId && row.branch === selectedBase)
        if (matches.length === 1 && !matches[0].selected) matches[0].base = true
      }
      next = { selection: selection ?? null, projectId, project: worktrees.get(selectedPath)?.project ?? null, rows,
        note: list.truncated ? 'Orca returned a partial workspace list.' : '' }
      if (!unavailable && !list.truncated) {
        // Keep events received after the scan started for the next refresh.
        for (const [id, event] of observedOutcomes) {
          if (!listedTerminals.has(id) && outcomes.get(id) === event) outcomes.delete(id)
        }
      }
    } catch {
      next = { rows: [], note: 'Orca workspace list unavailable.' }
    }
    const total = counts(next.rows)
    const status = statusItem(next.rows.find(row => row.selected) ?? null, total)
    const serialized = JSON.stringify(status)
    if (serialized !== lastStatus) {
      await orca.host.call('statusBar.update', { id: 'phase', ...status })
      lastStatus = serialized
    }
    const queue = attentionQueue(next.rows)
    if (queue[0]?.terminalId !== cursor?.head) cursor = null
    publish({ ...next, agents: { counts: total, next: nextTarget(queue, cursor).target, queued: queue.length, unavailable } })
  }

  let running
  let dirty
  function schedule() {
    dirty = true
    if (!running) running = Promise.resolve().then(async () => {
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
    })
    return running
  }

  async function focusTerminal(terminalId) {
    try {
      const { focused } = await orca.host.call('terminal.focus', { terminalId })
      return focused ? { ok: true } :
        { ok: false, tone: 'neutral', message: 'Orca did not move to that pane. Try again.' }
    } catch {
      return { ok: false, message: 'Orca could not focus that pane.' }
    }
  }

  async function focusAgent(input) {
    if (input && Object.keys(input).length === 1) {
      if (Object.hasOwn(input, 'terminalId') && typeof input.terminalId === 'string' &&
          snapshot.rows.some(row => row.agents?.some(agent => agent.terminalId === input.terminalId))) {
        return focusTerminal(input.terminalId)
      }
      if (Object.hasOwn(input, 'workspaceId') && typeof input.workspaceId === 'string') {
        if (!snapshot.rows.some(row => row.id === input.workspaceId)) {
          return { ok: false, tone: 'neutral', message: 'That worktree is no longer available.' }
        }
        try {
          const { opened } = await orca.host.call('workspace.open', { workspaceId: input.workspaceId })
          if (opened) return { ok: true }
        } catch {
          return { ok: false, message: 'Orca could not open that worktree.' }
        }
        return { ok: false, tone: 'neutral', message: 'Orca did not open that worktree. Try again.' }
      }
    }
    return { ok: false, tone: 'neutral', message: 'That agent is no longer available.' }
  }

  function focusNext() {
    const queue = attentionQueue(snapshot.rows)
    const step = nextTarget(queue, cursor)
    cursor = step.cursor
    if (!step.target) return { ok: false, tone: 'neutral', message: 'No agent needs you.' }
    publish({ ...snapshot, agents: { ...snapshot.agents, next: nextTarget(queue, cursor).target } })
    return focusTerminal(step.target.terminalId)
  }

  registerActions(orca)
  orca.panels.handle('tracker.get', () => snapshot)
  orca.panels.handle('tracker.focus', focusAgent)
  orca.panels.handle('tracker.next', focusNext)
  orca.commands.register('tracker.next', async () => {
    const result = await focusNext()
    if (result.ok) return
    orca.log('tracker.next: ' + result.message)
    return result.message
  })
  orca.commands.register('tracker.open', async () => {
    // Orca 1.4.311 exposes opening a named plugin panel through its CLI.
    const cli = process.env.ORCA_CLI_COMMAND || (process.platform === 'darwin' && process.resourcesPath
      ? join(process.resourcesPath, 'bin', 'orca') : process.platform === 'linux' ? 'orca-ide' : 'orca')
    await run(cli,
      ['plugin', 'open', 'local.mergecraft-tracker', '--panel', 'tracker', '--environment', 'local', '--json'],
      { timeout: 10000 })
  })
  orca.events.on('workspace.changed', schedule)
  // shortcut: an agent event reruns the full refresh; split an agents-only refresh if events become frequent.
  orca.events.on('agent.status.changed', event => {
    const { terminalId, state: paneState, mainAgent, receivedAt, sessionId } = event
    if (typeof terminalId === 'string') {
      const state = mainAgent?.state ?? paneState
      const outcome = mainAgent?.outcome ?? null
      const startedAt = mainAgent?.stateStartedAt ?? receivedAt
      const previous = outcomes.get(terminalId)
      if (previous && previous.paneState === paneState && previous.state === state && previous.outcome === outcome &&
          previous.startedAt === startedAt && previous.sessionId === sessionId) return running
      outcomes.set(terminalId, { paneState, state, outcome, startedAt, sessionId })
    }
    return schedule()
  })
  timer = setInterval(schedule, 15000)
  timer.unref()
  await schedule()
}

export function deactivate() {
  clearInterval(timer)
}
