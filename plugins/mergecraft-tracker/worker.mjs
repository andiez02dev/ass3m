import { lstat, realpath } from 'node:fs/promises'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { flowFiles, gitFacts, latestReview, planBody, planBinding, planFacts, progress, reviewPhase, safeFlowFile, testerResult } from './flow.mjs'
import { createRepoInventory } from './repos.mjs'
import { classify } from './checkout.mjs'
import { actionTarget, registerActions, trackedCheckout } from './actions.mjs'
import { attentionQueue, counts, nextTarget, paneRole, paneState, roleName, rowAgents, statusItem } from './agents.mjs'
import { ownerItems, stageFor } from './stages.mjs'
import { openTab, runOrca, tabFolder } from './tab.mjs'
import { taskFileName, taskModel } from './task.mjs'

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })
const phaseLabel = {
  planned: 'Planned', building: 'Building', built: 'Built', changes: 'Changes requested',
  'review-pass': 'Review passed', 'review-outdated': 'Review outdated', 'review-unverified': 'Review unverified',
  'no plan': 'No plan', unavailable: 'Unavailable', unknown: 'Unknown'
}
const activityLabel = { needs: 'Needs you', failed: 'Failed', stopped: 'Stopped', done: 'Done', working: 'Working' }
const taskTitleCacheMs = 1000
const agentKeys = ({ terminalId, sessionId }) =>
  [terminalId && 'terminal:' + terminalId, sessionId && 'session:' + sessionId].filter(Boolean)
function activityKeys(agent) {
  const keys = agentKeys(agent)
  return keys.length === 2 ? [JSON.stringify(keys), ...keys] : keys
}
let timer, disposeInventory

const repoId = ws => typeof ws.projectId === 'string' && ws.projectId.trim() ? ws.projectId : null

function projection(inventory, id, project) {
  if (id && Object.hasOwn(inventory.repos, id)) return inventory.repos[id]
  return { id, name: project || 'Unknown repository', groupKey: null, identity: null, order: null }
}

async function directoryState(path, absent) {
  try {
    return (await lstat(path)).isDirectory() ? null : absent === 'removed' ? 'removed' : 'unreadable'
  } catch (error) {
    return error.code === 'ENOENT' ? absent : 'unreadable'
  }
}

export default async function activate(orca, runCli = runOrca) {
  let snapshot = { rows: [], note: 'Loading worktrees…', loading: true }
  const inventory = createRepoInventory({ runCli, onChange: schedule })
  disposeInventory = inventory.dispose
  const known = new Map()
  const classifications = new Map()
  const outcomes = new Map()
  const agentEvents = new Map()
  // shortcut: role kept in worker memory only; persist if restart recovery is needed
  const roleTasks = new Map()
  const trackedWorkspaces = new Set()
  let lastStatus
  let cursor
  let lastSelected = null
  let taskId = null
  const selectionEvents = []

  function publish(next) {
    if (JSON.stringify(snapshot) !== JSON.stringify(next)) {
      snapshot = next
      orca.panels.post('tracker.changed')
    }
  }

  async function refresh() {
    inventory.refresh()
    let next
    const now = Date.now()
    const failures = new Map()
    const replaced = new Set()
    let completeWorkspaces = null
    let unavailable = false
    const observedOutcomes = new Map(outcomes)
    const listedTerminals = new Set()
    const roots = new Map()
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
          workspaceId: id, projectId: local ? repoId(workspace) : null,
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
          projectId = repoId(ws)
          worktrees.set(path, ws)
        }
      }
      for (const path of classifications.keys()) {
        if (!worktrees.has(path)) classifications.delete(path)
      }
      const listed = new Map(list.workspaces.map(ws => [ws.id, ws]))
      for (const [id, old] of known) {
        const ws = listed.get(id)
        const occupant = worktrees.get(old.listedPath)
        if ((occupant && occupant.id !== id) || (ws && (repoId(ws) !== old.projectId ||
            typeof ws.path !== 'string' || resolve(ws.path) !== old.listedPath))) {
          replaced.add(id)
          agentEvents.delete(id)
          roleTasks.delete(id)
        } else if (!ws && list.truncated) failures.set(id, 'partial-list')
      }
      const rows = []
      let selectedBase
      for (const [path, ws] of worktrees) {
        const selected = path === selectedPath
        const name = ws.name || basename(path)
        const info = { id: ws.id, project: ws.project?.trim() || null, projectId: repoId(ws), selected }
        const directory = await directoryState(path, 'missing-path')
        if (directory) {
          failures.set(ws.id, directory)
          continue
        }
        const flow = await directoryState(join(path, '.flow'), 'removed')
        if (flow) {
          classifications.delete(path)
          if (flow !== 'removed') failures.set(ws.id, flow)
          continue
        }
        const root = await realpath(path).catch(() => null)
        const checkout = root && await classify(path, classifications, now)
        if (!checkout) {
          failures.set(ws.id, 'unreadable')
          continue
        }
        if (checkout.root !== root) {
          rows.push({ ...info, name, limited: 'not-root', label: 'Nested path', stage: null, next: null, owner: false })
          continue
        }
        if (!await trackedCheckout(checkout)) continue
        const plan = await progress(root, selected)
        if (!plan?.evidence) {
          failures.set(ws.id, 'unreadable')
          continue
        }
        const binding = planBinding(plan.evidence, checkout)
        const held = binding.state === 'held'
        const next = binding.state === 'unsafe' ? null : plan.facts.next
        const review = await latestReview(checkout.root)
        const phase = plan.phase === 'review-pass' ? await reviewPhase(checkout.root, review) : plan.phase
        const row = { ...info, name: checkout.linked ? name : checkout.branch, branch: checkout.branch,
          phase, label: phaseLabel[phase], review,
          binding, title: held && plan.facts.title ? binding.reason + ': ' + plan.facts.title : plan.facts.title ?? name,
          next: held && next ? binding.reason + ': ' + next : next, heldNext: held ? next : null,
          owner: binding.state === 'active' && plan.facts.owner,
          linked: checkout.linked, plan: phase !== 'no plan' && plan.evidence.safe }
        const tester = await testerResult(checkout.root)
        if (tester) row.tester = tester
        row.stage = stageFor(row)
        if (selected && binding.state === 'active') selectedBase = plan.base
        rows.push(row)
        roots.set(row.id, { root, listedPath: path })
      }
      rows.sort((a, b) => collator.compare(a.name, b.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      if (!list.truncated) {
        completeWorkspaces = new Set(list.workspaces.map(ws => ws.id))
        trackedWorkspaces.clear()
      }
      for (const row of rows) trackedWorkspaces.add(row.id)
      if (completeWorkspaces) {
        for (const cache of [agentEvents, roleTasks]) {
          for (const id of cache.keys()) {
            if (!trackedWorkspaces.has(id) && failures.get(id) !== 'unreadable') cache.delete(id)
          }
        }
      }
      const previousRows = new Map(snapshot.rows.map(row => [row.id, row]))
      await Promise.all(rows.map(async row => {
        try {
          const history = agentEvents.get(row.id)
          // Events arriving during agents.list need the next scan, as the task may have changed.
          const pending = history?.entries.filter(entry => entry.name == null ||
            (entry.recheckAt && history.states.get(entry.key) === entry))
          const scanAt = Date.now()
          const { agents: listed } = await orca.host.call('agents.list', { workspaceId: row.id })
          const previousTasks = roleTasks.get(row.id)
          const currentTasks = new Map()
          const agents = listed.map(agent => {
            const keys = agentKeys(agent)
            if (!keys.length) return agent
            const previous = previousTasks?.get(keys[0])
            const same = previous && keys.every(key => previousTasks.get(key) === previous)
            let task = previous
            if (agent.task != null) {
              const { title } = agent.task
              if (paneRole(null, null, title) === 'agent') return agent
              if (!same || title !== previous.title) {
                // The task can clear before Working ends, but a reused pane may still show its old marker.
                const inherited = keys.some(key => previousTasks?.get(key)?.title === title)
                const provisional = keys.length === 2 && !same && (inherited || agent.state !== 'working')
                task = provisional ? { title, inherited, confirmAt: scanAt + taskTitleCacheMs } : { title }
              } else if (previous.confirmAt && scanAt >= previous.confirmAt) task = { title }
            } else if (!same || task.inherited || (task.confirmAt && agent.state !== 'done')) return agent
            for (const key of keys) currentTasks.set(key, task)
            return agent.task ? agent : { ...agent, task }
          })
          roleTasks.set(row.id, currentTasks)
          if (history) {
            const retained = new Set(history.entries.map(entry => entry.key))
            const panes = new Map()
            for (const pane of agents) {
              for (const key of activityKeys(pane)) {
                retained.add(key)
                panes.set(key, pane)
              }
            }
            for (const key of history.states.keys()) {
              if (!retained.has(key)) history.states.delete(key)
            }
            for (const entry of pending) {
              const pane = panes.get(entry.key)
              if (!pane) continue
              // Orca can return current status with a cached task title for the previous dispatch.
              if (entry.startedAt != null && entry.startedAt !== pane.stateStartedAt) continue
              if (entry.name != null && pane.state !== entry.state) continue
              const role = paneRole(pane.title, null, pane.task?.title)
              entry.name = role === 'agent' ? pane.agent : roleName(role)
              if (pane.state === entry.state) entry.startedAt ??= pane.stateStartedAt
              if (scanAt >= entry.recheckAt || paneRole(pane.title) !== 'agent') entry.recheckAt = null
            }
          }
          row.agents = rowAgents(agents, outcomes)
          for (const agent of row.agents) listedTerminals.add(agent.terminalId)
        } catch {
          row.agents = null
          const previous = !replaced.has(row.id) && previousRows.get(row.id)
          row.lastAgents = previous?.agents ?? previous?.lastAgents ?? null
          unavailable = true
        }
      }))
      if (projectId && selectedBase) {
        const matches = rows.filter(row => row.projectId === projectId && row.branch === selectedBase)
        if (matches.length === 1 && !matches[0].selected) matches[0].base = true
      }
      next = { rows, lastSelected, note: list.truncated ? 'Orca returned a partial workspace list.' : '' }
      if (!unavailable && !list.truncated) {
        // Keep events received after the scan started for the next refresh.
        for (const [id, event] of observedOutcomes) {
          if (!listedTerminals.has(id) && failures.get(event.workspaceId) !== 'unreadable' &&
              outcomes.get(id) === event) outcomes.delete(id)
        }
      }
    } catch {
      completeWorkspaces = null
      for (const id of known.keys()) failures.set(id, 'list-unavailable')
      next = { rows: [], lastSelected, note: 'Orca workspace list unavailable.' }
    }
    next.inventory = inventory.snapshot()
    next.unavailable = []
    for (const [id, entry] of known) {
      const reason = failures.get(id)
      if (!reason || replaced.has(id)) {
        known.delete(id)
        continue
      }
      entry.since ??= now
      const { listedPath, projectId, project, ...details } = entry
      next.unavailable.push({ ...details, reason, repo: projection(next.inventory, projectId, project) })
    }
    for (const row of next.rows) {
      const { id, name, branch, projectId, project, binding } = row
      row.repo = projection(next.inventory, projectId, project)
      if (row.limited) continue
      known.set(id, { workspaceId: id, listedPath: roots.get(id).listedPath, name, branch, projectId, project,
        ticket: binding.branchState === 'full' ? binding.ticket : null,
        wait: row.owner ? row.next : null, seenAt: now })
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
    const requested = taskId
    const row = requested && next.rows.find(row => row.id === requested)
    const removed = requested && !row && completeWorkspaces?.has(requested) === false
    let task = !removed && snapshot.task?.workspaceId === requested ? snapshot.task : null
    const stale = 'Task data unavailable. Showing last known details.'
    if (row) {
      try {
        const { root } = roots.get(row.id)
        const [plan, files] = await Promise.all([planBody(root), flowFiles(root)])
        const git = await gitFacts(root, planFacts(plan.split(/^## /m, 1)[0]).baseSha)
        const planUnavailable = row.phase !== 'no plan' && !plan
        if (task && (planUnavailable || git.head === null || git.dirty === null)) {
          next.note ||= stale
        } else {
          task = taskModel(row, { plan, files, git, events: agentEvents.get(row.id)?.entries })
        }
      } catch {
        next.note ||= task ? stale : 'Task data unavailable.'
      }
    } else if (requested && !removed) {
      next.note ||= task ? stale : 'Task data unavailable.'
    }
    if (requested !== taskId) {
      dirty = true
      return
    }
    if (removed) taskId = null
    publish({ ...next, task, agents: { counts: total, next: nextTarget(queue, cursor).target, unavailable } })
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

  function showTracker() {
    taskId = null
    if (snapshot.task) publish({ ...snapshot, task: null })
    return { ok: true }
  }

  async function showTask(input) {
    const workspaceId = input?.workspaceId
    if (workspaceId === null) return showTracker()
    const unavailable = { ok: false, tone: 'neutral', message: 'That worktree is no longer available.' }
    if (typeof workspaceId !== 'string' || !snapshot.rows.some(row => row.id === workspaceId)) return unavailable
    taskId = workspaceId
    await schedule()
    if (snapshot.task?.workspaceId === workspaceId) return { ok: true }
    if (taskId === workspaceId) taskId = null
    return unavailable
  }

  async function openFile(input, { signal } = {}) {
    const { workspaceId, name } = input ?? {}
    const row = snapshot.rows.find(row => row.id === workspaceId)
    if (typeof workspaceId !== 'string' || !row || !taskFileName(name)) {
      return { ok: false, message: 'Record unavailable for this worktree.' }
    }
    const { host } = orca
    const expected = { workspaceId, projectId: row.projectId }
    const unavailable = { ok: false, message: 'Record unavailable or the target changed.' }
    try {
      const target = await actionTarget(host, expected)
      if (!target || !await trackedCheckout(target) ||
          !await safeFlowFile(target.path, name) || signal?.aborted) return unavailable
      const workspace = await host.call('workspace.open', { workspaceId })
      if (!workspace?.opened) return { ok: false, message: 'Orca could not open this worktree.' }
      const current = await actionTarget(host, expected)
      if (current?.path !== target.path || current.repo !== target.repo || current.linked !== target.linked ||
          !await trackedCheckout(current) ||
          !await safeFlowFile(current.path, name) || signal?.aborted) return unavailable
      const editor = await host.call('editor.open', { workspaceId, path: '.flow/' + name })
      if (editor?.opened) return { ok: true }
    } catch (error) {
      orca.log('tracker.openFile: ' + String(error))
    }
    return { ok: false, message: 'Orca could not open this record.' }
  }

  registerActions(orca)
  orca.commands.register('tracker.open', async () => {
    showTracker()
    try {
      await openTab(runCli)
    } catch (error) {
      const message = error.message || String(error)
      orca.log('tracker.open: ' + message)
      return message
    }
  })
  orca.panels.handle('tracker.get', input => input?.refresh === true ? schedule().then(() => snapshot) : snapshot)
  orca.panels.handle('tracker.task', showTask)
  orca.panels.handle('tracker.openFile', openFile)
  orca.panels.handle('tracker.focus', focusAgent)
  orca.panels.handle('tracker.next', focusNext)
  orca.commands.register('tracker.next', async () => {
    const result = await focusNext()
    if (result.ok) return
    orca.log('tracker.next: ' + result.message)
    return result.message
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
    const id = workspaceListId ?? workspaceId
    if (typeof terminalId === 'string') {
      const previous = outcomes.get(terminalId)
      if (previous && previous.paneState === liveState && previous.state === state && previous.outcome === outcome &&
          previous.startedAt === startedAt && previous.sessionId === sessionId) return running
      outcomes.set(terminalId, { paneState: liveState, state, outcome, startedAt, sessionId, workspaceId: id })
    }
    if (trackedWorkspaces.has(id) && Number.isFinite(receivedAt)) {
      const history = agentEvents.get(id) ?? { entries: [], states: new Map() }
      const key = activityKeys(event)[0] ?? null
      const role = paneRole(title)
      const name = role === 'agent' ? null : roleName(role)
      const text = activityLabel[paneState(state, outcome)]
      const previous = history.entries.at(-1)
      const repeated = key ? history.states.get(key)?.text === text : previous?.name === name && previous.text === text
      if (!repeated) {
        const entry = { key, name, source: 'Agent', at: receivedAt, text, state, startedAt: mainAgent?.stateStartedAt,
          recheckAt: name ? null : Date.now() + taskTitleCacheMs }
        if (key) history.states.set(key, entry)
        history.entries.push(entry)
        if (history.entries.length > 50) history.entries.shift()
        agentEvents.set(id, history)
      }
    }
    return schedule()
  })
  timer = setInterval(schedule, 15000)
  timer.unref()
  await schedule()
}

export function deactivate() {
  clearInterval(timer)
  disposeInventory?.()
}
