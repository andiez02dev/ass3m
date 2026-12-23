import { realpath } from 'node:fs/promises'
import { basename, isAbsolute, resolve } from 'node:path'
import { latestReview, progress, reviewPhase, testerResult } from './flow.mjs'
import { classify } from './checkout.mjs'
import { registerActions, safePlan } from './actions.mjs'
import { attentionQueue, counts, nextTarget, paneRole, paneState, roleName, rowAgents, statusItem } from './agents.mjs'
import { ownerItems, stageFor } from './stages.mjs'
import { openTab, runOrca, tabFolder } from './tab.mjs'

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })
const phaseLabel = {
  planned: 'Planned', building: 'Building', built: 'Built', changes: 'Changes requested',
  'review-pass': 'Review passed', 'review-outdated': 'Review outdated', 'review-unverified': 'Review unverified',
  'no plan': 'No plan', unavailable: 'Unavailable', unknown: 'Unknown'
}
let timer

export default async function activate(orca, runCli = runOrca) {
  let snapshot = { rows: [], note: 'Loading worktrees…', loading: true }
  const classifications = new Map()
  const outcomes = new Map()
  const agentEvents = new Map()
  let lastStatus
  let cursor
  let lastSelected = null
  const selectionEvents = []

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
    const recentSelections = selectionEvents.splice(0)
    try {
      const [list, context] = await Promise.all([
        orca.host.call('workspace.list'), orca.host.call('workspace.readContext')
      ])
      const folder = tabFolder()
      const activeId = context?.workspaceId ?? null
      for (const id of [activeId, ...recentSelections.reverse()]) {
        const workspace = list.workspaces.find(ws => ws.id === id)
        if (workspace?.kind === 'folder' && (workspace.hostId === 'local' || workspace.hostId === null) &&
            (workspace.path === folder || workspace.path === await realpath(folder).catch(() => null))) continue
        if (id && !workspace && list.truncated) continue
        const local = workspace?.kind === 'worktree' && workspace.hostId === 'local'
        lastSelected = {
          workspaceId: id, projectId: local ? workspace.projectId || null : null,
          project: local ? workspace.project?.trim() || null : null
        }
        break
      }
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
      if (!list.truncated) {
        const workspaceIds = new Set(list.workspaces.map(ws => ws.id))
        for (const id of agentEvents.keys()) {
          if (!workspaceIds.has(id)) agentEvents.delete(id)
        }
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
        const review = await latestReview(checkout.root)
        const phase = plan.phase === 'review-pass' ? await reviewPhase(checkout.root, review) : plan.phase
        const row = { id: ws.id, name, branch: checkout.branch, phase, label: phaseLabel[phase],
          project: ws.project?.trim() || null, projectId: ws.projectId ?? null, selected, review,
          title: plan.facts?.title ?? name, next: plan.facts?.next ?? null, owner: plan.facts?.owner ?? false,
          linked: checkout.linked, plan: phase !== 'no plan' && await safePlan(checkout.root) }
        const tester = await testerResult(checkout.root)
        if (tester) row.tester = tester
        row.stage = stageFor(row)
        if (selected) selectedBase = plan.base
        rows.push(row)
      }
      rows.sort((a, b) => collator.compare(a.name, b.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      const previousRows = new Map(snapshot.rows.map(row => [row.id, row]))
      await Promise.all(rows.map(async row => {
        try {
          const { agents } = await orca.host.call('agents.list', { workspaceId: row.id })
          row.agents = rowAgents(agents, outcomes)
          for (const agent of row.agents) {
            const cli = agents.find(pane => pane.terminalId === agent.terminalId && pane.title === agent.title)?.agent
            if (cli) agent.cli = cli
            listedTerminals.add(agent.terminalId)
          }
        } catch {
          row.agents = null
          const previous = previousRows.get(row.id)
          row.lastAgents = previous?.agents ?? previous?.lastAgents ?? null
          unavailable = true
        }
      }))
      if (projectId && selectedBase) {
        const matches = rows.filter(row => row.projectId === projectId && row.branch === selectedBase)
        if (matches.length === 1 && !matches[0].selected) matches[0].base = true
      }
      next = { selection: selection ?? null, projectId, project: worktrees.get(selectedPath)?.project ?? null, rows,
        lastSelected,
        note: list.truncated ? 'Orca returned a partial workspace list.' : '' }
      if (!unavailable && !list.truncated) {
        // Keep events received after the scan started for the next refresh.
        for (const [id, event] of observedOutcomes) {
          if (!listedTerminals.has(id) && outcomes.get(id) === event) outcomes.delete(id)
        }
      }
    } catch {
      next = { rows: [], lastSelected, note: 'Orca workspace list unavailable.' }
    }
    const total = counts(next.rows)
    const status = statusItem(next.rows.find(row => row.selected) ?? null, total,
      ownerItems(next.rows).length, unavailable || Boolean(next.note))
    const serialized = JSON.stringify(status)
    if (serialized !== lastStatus) {
      try {
        await orca.host.call('statusBar.update', { id: 'phase', ...status })
        lastStatus = serialized
      } catch (error) {
        orca.log(String(error))
      }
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
  async function showTab() {
    try {
      await openTab(runCli)
      return { ok: true }
    } catch (error) {
      const message = error.message || String(error)
      orca.log('tracker.openTab: ' + message)
      return { ok: false, message }
    }
  }
  orca.panels.handle('tracker.openTab', showTab)
  orca.commands.register('tracker.openTab', async () => (await showTab()).message)
  orca.panels.handle('tracker.get', input => input?.refresh === true ? schedule().then(() => snapshot) : snapshot)
  orca.panels.handle('tracker.focus', focusAgent)
  orca.panels.handle('tracker.next', focusNext)
  orca.commands.register('tracker.next', async () => {
    const result = await focusNext()
    if (result.ok) return
    orca.log('tracker.next: ' + result.message)
    return result.message
  })
  orca.commands.register('tracker.open', async () => {
    await runCli(['plugin', 'open', 'local.mergecraft-tracker', '--panel', 'tracker', '--environment', 'local', '--json'])
  })
  orca.events.on('workspace.changed', event => {
    if (event && Object.hasOwn(event, 'context')) selectionEvents.push(event.context?.workspaceId ?? null)
    return schedule()
  })
  // shortcut: an agent event reruns the full refresh; split an agents-only refresh if events become frequent.
  orca.events.on('agent.status.changed', event => {
    const { terminalId, state: liveState, mainAgent, receivedAt, sessionId, workspaceListId, workspaceId, title } = event
    const state = mainAgent?.state ?? liveState
    const outcome = mainAgent?.outcome ?? null
    const startedAt = mainAgent?.stateStartedAt ?? receivedAt
    if (typeof terminalId === 'string') {
      const previous = outcomes.get(terminalId)
      if (previous && previous.paneState === liveState && previous.state === state && previous.outcome === outcome &&
          previous.startedAt === startedAt && previous.sessionId === sessionId) return running
      outcomes.set(terminalId, { paneState: liveState, state, outcome, startedAt, sessionId })
    }
    const id = workspaceListId ?? workspaceId
    if (typeof id === 'string' && Number.isFinite(receivedAt)) {
      const history = agentEvents.get(id) ?? []
      const known = snapshot.rows.find(row => row.id === id)?.agents?.find(agent => agent.terminalId === terminalId)
      const label = { needs: 'Needs you', failed: 'Failed', stopped: 'Stopped', done: 'Done', working: 'Working' }
      history.push({ source: 'Agent', at: receivedAt, name: roleName(paneRole(title, known?.role)),
        text: label[paneState(state, outcome)] })
      if (history.length > 50) history.shift()
      agentEvents.set(id, history)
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
