import { lstat, realpath } from 'node:fs/promises'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { flowFiles, gitFacts, latestReview, planBody, planBinding, planFacts, progress, reviewPhase, safeFlowFile, testerEvidence } from './flow.mjs'
import { createRepoInventory } from './repos.mjs'
import { classify } from './checkout.mjs'
import { actionTarget, registerActions, trackedCheckout } from './actions.mjs'
import { registerSetup } from './setup.mjs'
import { attentionQueue, counts, nextTarget, paneRole, paneState, roleName, rowAgents, statusItem } from './agents.mjs'
import { bandOf, ownerItems, reviewReport, stageFor, STAGES } from './stages.mjs'
import { ensureTabFile, openTab, runOrca, tabFolder } from './tab.mjs'
import { taskFileName, taskModel, ticketHeader } from './task.mjs'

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
let dispose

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

const localWorkspace = ws => ws?.hostId === 'local' || ws?.hostId === null

function isTrackerWorkspace(ws, list) {
  if (ws?.path !== tabFolder() && ws?.path !== tabFolder(process.env, true)) return false
  try {
    ensureTabFile(process.env, list)
    return true
  } catch {
    return false
  }
}

function sidebarTask(row, name) {
  const { branch, binding, title, owner, next, agents, review, tester } = row
  const position = STAGES.findIndex(stage => stage.id === row.stage) + 1
  return {
    state: 'task', name, repo: row.repo.name, branch, ticket: binding.ticket, title,
    stage: { label: STAGES[position - 1]?.name ?? 'Unknown', position },
    phase: row.label, owner,
    next: next ?? (binding.state === 'active' ? null : binding.reason) ?? 'Next step not recorded',
    agents: agents?.map(agent => ({ name: roleName(agent.role), state: agent.state, label: agent.label })) ?? null,
    review: reviewReport(review), qa: tester ?? null
  }
}

export default async function activate(orca, runCli = runOrca, runAss3m) {
  let snapshot = { rows: [], note: 'Loading worktrees…', loading: true }
  const inventory = createRepoInventory({ runCli, onChange: schedule })
  let disposed = false
  let publishedRoots = new Map()
  let known = new Map()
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
  let requestedTask = null
  const selectionEvents = []
  let sidebar = { state: 'loading', name: null }
  let selection
  let differingId

  function publishSidebar(next) {
    if (!disposed && JSON.stringify(sidebar) !== JSON.stringify(next)) {
      sidebar = next
      orca.panels.post('sidebar.changed')
    }
  }

  function publish(next) {
    if (!disposed && JSON.stringify(snapshot) !== JSON.stringify(next)) {
      snapshot = next
      orca.panels.post('tracker.changed')
    }
  }

  async function refresh(retry = true) {
    if (disposed) return
    inventory.refresh()
    let next
    const now = Date.now()
    const failures = new Map()
    const replaced = new Set()
    let unavailable = false
    const observedOutcomes = new Map(outcomes)
    const listedTerminals = new Set()
    const roots = new Map()
    const checks = new Map()
    const observedSelection = selection
    let context
    let contextFailed = false
    let listFailed = false
    let activeWorkspace
    let activeTracker = false
    let activeNoTask = false
    let truncated = false
    const recentSelections = selectionEvents.splice(0)
    try {
      const [listResult, contextResult] = await Promise.allSettled([
        orca.host.call('workspace.list'), orca.host.call('workspace.readContext')
      ])
      if (disposed) return
      contextFailed = contextResult.status === 'rejected'
      context = contextResult.value
      if (contextFailed || listResult.status === 'rejected') throw new Error('Workspace scan unavailable')
      const list = listResult.value
      truncated = list.truncated
      const activeId = context?.workspaceId ?? null
      activeWorkspace = list.workspaces.find(ws => ws.id === activeId)
      activeTracker = isTrackerWorkspace(activeWorkspace, list)
      for (const id of [activeId, ...recentSelections.reverse()]) {
        const workspace = list.workspaces.find(ws => ws.id === id)
        if (id === activeId ? activeTracker : isTrackerWorkspace(workspace, list)) continue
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
          else if (ws.id === activeId) activeNoTask = true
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
        try {
          if (!await trackedCheckout(checkout, { reportErrors: true })) {
            if (ws.id === activeId) activeNoTask = true
            continue
          }
        } catch {
          failures.set(ws.id, 'unreadable')
          continue
        }
        const plan = await progress(root, selected)
        if (!plan?.evidence) {
          failures.set(ws.id, 'unreadable')
          continue
        }
        const binding = planBinding(plan.evidence, checkout)
        const held = binding.state === 'held'
        const next = binding.state === 'unsafe' ? null : plan.facts.next
        const reportHeads = new Set()
        checks.set(ws.id, { reportHeads, header: plan.header, complete: plan.evidence.complete })
        const review = await latestReview(checkout.root, reportHeads)
        const phase = plan.phase === 'review-pass' ? await reviewPhase(checkout.root, review) : plan.phase
        const row = { ...info, name: checkout.linked ? name : checkout.branch, branch: checkout.branch,
          phase, label: phaseLabel[phase], review,
          binding, title: held && plan.facts.title ? binding.reason + ': ' + plan.facts.title : plan.facts.title ?? name,
          next: held && next ? binding.reason + ': ' + next : next, heldNext: held ? next : null,
          owner: binding.state === 'active' && plan.facts.owner,
          linked: checkout.linked, plan: phase !== 'no plan' && plan.evidence.safe }
        Object.assign(row, await testerEvidence(checkout.root,
          { phase, review, next: binding.state === 'active' ? next : null }, reportHeads))
        if (selected && binding.state === 'active') selectedBase = plan.base
        rows.push(row)
        roots.set(row.id, { ...checkout, listedPath: path, projectId: row.projectId })
      }
      rows.sort((a, b) => collator.compare(a.name, b.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      if (!list.truncated) {
        trackedWorkspaces.clear()
      }
      for (const row of rows) trackedWorkspaces.add(row.id)
      if (!list.truncated) {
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
        if (!row.limited) row.stage = stageFor(row)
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
      listFailed = true
      for (const id of known.keys()) failures.set(id, 'list-unavailable')
      next = { rows: [], lastSelected, note: 'Orca workspace list unavailable.' }
    }
    if (disposed) return
    next.inventory = inventory.snapshot()
    const nextKnown = new Map()
    next.unavailable = []
    function retain(id, reason) {
      const entry = known.get(id)
      if (!entry || replaced.has(id)) return
      const retained = { ...entry, since: entry.since ?? now }
      nextKnown.set(id, retained)
      const { listedPath, projectId, project, ...details } = retained
      next.unavailable.push({ ...details, reason, repo: projection(next.inventory, projectId, project) })
    }
    for (const [id, reason] of failures) retain(id, reason)
    for (const row of next.rows) {
      const { id, name, branch, projectId, project, binding } = row
      row.repo = projection(next.inventory, projectId, project)
      if (row.limited) continue
      nextKnown.set(id, { workspaceId: id, listedPath: roots.get(id).listedPath, name, branch, projectId, project,
        ticket: binding.branchState === 'full' ? binding.ticket : null,
        wait: row.owner ? row.next : null, seenAt: now })
    }
    function invalidate(id) {
      next.rows = next.rows.filter(row => row.id !== id)
      roots.delete(id)
      nextKnown.delete(id)
      failures.set(id, 'unreadable')
      retain(id, 'unreadable')
      return null
    }
    let inconsistent = false
    async function build(id) {
      const row = next.rows.find(row => row.id === id)
      if (!row) return null
      if (row.limited) return taskModel(row)
      try {
        const { root, common, head } = roots.get(id)
        const { reportHeads, header, complete } = checks.get(id)
        const [plan, files] = await Promise.all([planBody(root), flowFiles(root)])
        if (row.plan && !plan) return invalidate(id)
        const currentHeader = plan.split(/^## /m, 1)[0]
        const git = await gitFacts(root, planFacts(currentHeader).baseSha)
        if (!git.head) return invalidate(id)
        if (git.top !== root || git.common !== common || join(git.dir, 'HEAD') !== head ||
            git.branch !== row.branch || [...reportHeads].some(sha => sha !== git.head) ||
            (complete ? currentHeader !== header : !currentHeader.startsWith(header))) {
          if (!retry) return invalidate(id)
          inconsistent = true
          return null
        }
        // An index-only failure leaves a validated row readable, unless this scan must settle a mismatch.
        if (git.dirty === null) return retry ? null : invalidate(id)
        return taskModel(row, { band: bandOf(next, id), plan: row.plan ? plan : '', files, git,
          events: agentEvents.get(id)?.entries })
      } catch {
        return invalidate(id)
      }
    }

    const request = requestedTask
    const current = taskId
    let task = request && !replaced.has(request.id) ? await build(request.id) : null
    if (!task && current && !replaced.has(current)) {
      task = await build(current)
      if (!task && nextKnown.has(current) && snapshot.task?.workspaceId === current) {
        task = { ...snapshot.task, stale: true, ticketHeader: ticketHeader(bandOf(next, current), current) }
        next.note ||= 'Task data unavailable. Showing last known details.'
      }
    }
    if (disposed) return
    const pageChanged = request !== requestedTask || current !== taskId
    if (pageChanged || !inconsistent || !retry) publishScannedSidebar()
    if (pageChanged) {
      dirty = true
      return
    }
    if (inconsistent && retry) return refresh(false)
    const total = counts(next.rows)
    const queue = attentionQueue(next.rows)
    if (queue[0]?.terminalId !== cursor?.head) cursor = null
    if (task) task.stale ??= false
    taskId = task?.workspaceId ?? null
    requestedTask = null
    known = nextKnown
    publishedRoots = roots
    publish({ ...next, task, agents: { counts: total, next: nextTarget(queue, cursor).target, unavailable } })
    if (disposed) return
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

    function publishScannedSidebar() {
      if (observedSelection !== selection) return
      if (contextFailed) {
        differingId = undefined
        publishSidebar({ state: 'unresolved', name: null, reason: 'Orca workspace context unavailable.' })
        return
      }
      const id = context?.workspaceId || null
      if (selection && id !== selection.id && id !== differingId) {
        differingId = id
        return
      }
      if (id !== selection?.id) selection = { id }
      differingId = undefined

      const name = (!listFailed && activeWorkspace?.name) || context?.displayName || null
      const row = next.rows.find(row => row.id === id)
      let reason
      if (listFailed) reason = 'Orca workspace list unavailable.'
      else if (!id) reason = 'Orca has no active workspace.'
      else if (!activeWorkspace) reason = truncated ? 'Orca returned a partial workspace list.' : 'Active workspace is not listed.'
      else if (!localWorkspace(activeWorkspace)) reason = 'The active workspace is on a remote host.'
      else if (activeTracker) return publishSidebar({ state: 'tracker', name })
      else if (activeWorkspace.kind === 'folder' || activeNoTask) return publishSidebar({ state: 'no-task', name })
      else if (row?.limited) reason = 'The active path is nested in a checkout.'
      else if (row) return publishSidebar(sidebarTask(row, name))
      else if (failures.get(id) === 'missing-path') reason = 'The active checkout is missing.'
      else if (failures.has(id)) reason = 'The active checkout or task files could not be read.'
      else reason = 'The active workspace has no readable local worktree path.'
      publishSidebar({ state: 'unresolved', name, reason })
    }
  }

  let running
  let dirty
  function schedule() {
    if (disposed) return Promise.resolve()
    dirty = true
    if (!running) running = Promise.resolve().then(async () => {
      try {
        while (dirty && !disposed) {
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

  function staleTask(input) {
    const task = snapshot.task
    if (!task?.stale) return null
    if (input?.workspaceId === task.workspaceId || (input?.terminalId &&
        [...task.roles, ...task.otherAgents, ...task.waits].some(a => a.focus?.terminalId === input.terminalId))) {
      return { ok: false, tone: 'neutral', message: 'Task details are out of date. Wait for the refresh or go back.' }
    }
    return null
  }

  async function focusAgent(input) {
    const blocked = staleTask(input)
    if (blocked) return blocked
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
    requestedTask = null
    taskId = null
    if (snapshot.task) publish({ ...snapshot, task: null })
    return { ok: true }
  }

  async function showTask(input) {
    const workspaceId = input?.workspaceId
    if (workspaceId === null) return showTracker()
    const unavailable = { ok: false, tone: 'neutral', message: 'That worktree is no longer available.' }
    if (typeof workspaceId !== 'string' || !snapshot.rows.some(row => row.id === workspaceId)) return unavailable
    requestedTask = { id: workspaceId }
    await schedule()
    return snapshot.task?.workspaceId === workspaceId && !snapshot.task.stale ? { ok: true } : unavailable
  }

  async function openFile(input, { signal } = {}) {
    const blocked = staleTask(input)
    if (blocked) return blocked
    const { workspaceId, name } = input ?? {}
    const row = snapshot.rows.find(row => row.id === workspaceId)
    if (typeof workspaceId !== 'string' || !row || row.limited || !taskFileName(name)) {
      return { ok: false, message: 'Record unavailable for this worktree.' }
    }
    const { host } = orca
    const published = publishedRoots.get(workspaceId)
    const expected = { workspaceId, projectId: row.projectId }
    const unavailable = { ok: false, message: 'Record unavailable or the target changed.' }
    try {
      const target = await actionTarget(host, expected, published)
      if (!target || !await trackedCheckout(target) ||
          !await safeFlowFile(target.path, name) || signal?.aborted) return unavailable
      const workspace = await host.call('workspace.open', { workspaceId })
      if (!workspace?.opened) return { ok: false, message: 'Orca could not open this worktree.' }
      const current = await actionTarget(host, expected, published)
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

  const available = workspaceId => !staleTask({ workspaceId }) &&
    snapshot.rows.some(row => row.id === workspaceId && !row.limited)
  const actionLock = { busy: false }
  registerActions(orca, runAss3m, available, { staleTask, checkoutFor: id => publishedRoots.get(id), lock: actionLock })
  registerSetup(orca, { lock: actionLock })
  async function openFullView() {
    try {
      await openTab(runCli, process.env, undefined, await orca.host.call('workspace.list'))
      return { ok: true }
    } catch (error) {
      return { ok: false, message: error?.message || String(error) }
    }
  }
  orca.commands.register('tracker.open', async () => {
    showTracker()
    const result = await openFullView()
    if (result.ok) return
    orca.log('tracker.open: ' + result.message)
    return result.message
  })
  orca.panels.handle('tracker.get', input => input?.refresh === true ? schedule().then(() => snapshot) : snapshot)
  orca.panels.handle('tracker.sidebar', () => sidebar)
  orca.panels.handle('tracker.openTab', openFullView)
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
    if (event && Object.hasOwn(event, 'context')) {
      const id = event.context?.workspaceId ?? null
      selectionEvents.push(id)
      differingId = undefined
      if (!id || id !== selection?.id) {
        selection = { id }
        publishSidebar({ state: 'loading', name: event.context?.displayName || null })
      }
    }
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
  const timer = setInterval(schedule, 15000)
  dispose = () => {
    disposed = true
    clearInterval(timer)
    inventory.dispose()
  }
  timer.unref()
  await schedule()
}

export function deactivate() {
  dispose?.()
  dispose = null
}
