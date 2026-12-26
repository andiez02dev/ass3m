import { UI_ICONS } from './icons.mjs'
import { isSetupBlocking } from './setup-page.js'
import { element, icon, renderTracker } from './tracker-page.js'
import { renderTask } from './task-page.js'
import { relativeTime } from './stages.mjs'

const tracker = document.querySelector('#tracker')
const feedback = document.querySelector('#feedback')
const status = document.querySelector('#status')
const updated = document.querySelector('#updated')
const refreshButton = document.querySelector('#refresh')
const pageTitle = document.querySelector('#page-title')
document.querySelector('#brand').prepend(icon(UI_ICONS.logo, 17))
pageTitle.prepend(icon(UI_ICONS.list))
refreshButton.append(icon(UI_ICONS.refresh))

const state = {
  collapsed: new Set(), snapshot: null, scope: null, draft: null, projects: [],
  projectsLoading: false, pending: false, setup: null, setupDetailsOpen: false,
  confirmRemove: false, setupResult: null
}
let latestRequest = 0
let updatedAt
let renderedTask
let stageTab
let disconnectDiagram

function selectStage(stage) {
  stageTab = stage
  render()
}

function render() {
  const active = document.activeElement
  let key = tracker.contains(active) ? active.dataset.focusKey : null
  const selection = active instanceof HTMLInputElement ? [active.selectionStart, active.selectionEnd] : null
  const task = state.snapshot?.task
  const workspaceId = task?.workspaceId ?? null
  disconnectDiagram?.()
  disconnectDiagram = null
  if (workspaceId !== renderedTask) {
    stageTab = null
    if (renderedTask !== undefined) {
      key = workspaceId && renderedTask ? 'repo-tab:' + workspaceId :
        workspaceId ? 'back-to-tracker' : 'task:' + renderedTask
      window.scrollTo(0, 0)
    }
    renderedTask = workspaceId
  }
  const title = task ? 'Task · ' + (task.ticket || task.worktree) : 'Tracker'
  if (pageTitle.textContent !== title) {
    pageTitle.replaceChildren(icon(task ? UI_ICONS.file : UI_ICONS.list), element('span', 'ellipsis', title))
  }
  if (state.snapshot && !state.snapshot.loading) {
    if (task) {
      const { page, disconnect } = renderTask(task, { run, selectStage, pending: () => state.pending }, stageTab)
      tracker.replaceChildren(page)
      if (state.snapshot.note) {
        const notice = element('p', 'notice', state.snapshot.note)
        notice.setAttribute('role', 'status')
        tracker.prepend(notice)
      }
      disconnectDiagram = disconnect
    } else {
      tracker.replaceChildren(renderTracker(state, {
        render, run, openNew, refresh, checkSetup, setupAction, announce,
        openSetupDetails: () => { state.setupDetailsOpen = true; state.confirmRemove = false; render() },
        closeSetupDetails: () => { state.setupDetailsOpen = false; state.confirmRemove = false; render() },
        promptRemove: () => { state.confirmRemove = true; render() },
        cancelRemove: () => { state.confirmRemove = false; render() }
      }))
    }
  } else {
    tracker.replaceChildren(element('p', 'notice', 'Loading tasks…'))
  }
  if (key) {
    let replacement = Array.from(tracker.querySelectorAll('[data-focus-key]')).find(node => node.dataset.focusKey === key)
      ?? (key === 'repo-panel' || key.startsWith('repo-tab:') ? tracker.querySelector('[role="tab"][aria-selected="true"]') ??
        tracker.querySelector('[data-focus-key="back-to-tracker"]') : null)
      ?? (key.startsWith('task:') || key.startsWith('section:') || key.startsWith('band:')
        ? tracker.querySelector('[data-focus-key="scope-all"]') : null)
    while (replacement?.closest('[hidden]')) replacement = replacement.closest('[hidden]').previousElementSibling
    replacement?.focus({ preventScroll: true })
    if (replacement instanceof HTMLInputElement && selection && selection[0] !== null) {
      replacement.setSelectionRange(...selection)
    }
  }
}

function announce(message, tone) {
  feedback.textContent = message
  feedback.dataset.tone = tone || 'neutral'
  feedback.hidden = !message
}

async function refresh(force = false) {
  const request = ++latestRequest
  try {
    const snapshot = await orca.plugin.request('tracker.get', force === true ? { refresh: true } : undefined)
    if (request !== latestRequest) return
    state.snapshot = snapshot
    if (!snapshot.loading && !snapshot.note) updatedAt = Date.now()
    updated.textContent = updatedAt ? 'Updated ' + relativeTime(updatedAt) : ''
    render()
  } catch {
    if (request !== latestRequest) return
    state.snapshot = { rows: [], note: 'ASS3M Tracker unavailable.' }
    render()
  }
}

async function checkSetup() {
  try {
    const result = await orca.plugin.request('tracker.setup', { action: 'check' }, { timeoutMs: 30000 })
    if (result?.ok && result.setup) {
      state.setup = result.setup
      render()
    }
  } catch {
    // keep existing view if setup probe fails
  }
}

async function setupAction(action, extra = {}) {
  if (state.pending || !state.setup?.previewId) return
  state.pending = true
  status.textContent = action === 'remove' ? 'Removing ASS3M…' : 'Setting up ASS3M…'
  const savedOnInterruptedRemove = state.setup.state === 'interrupted-remove' || state.setup.partial
    ? state.setupResult?.savedModelsPath : null
  try {
    const result = await orca.plugin.request('tracker.setup', {
      action, previewId: state.setup.previewId, ...extra
    }, { timeoutMs: 120000 })
    if (result?.setup) state.setup = result.setup
    state.confirmRemove = false
    if (action === 'remove' || result?.missingRoles?.length) {
      state.setupResult = {
        savedModelsPath: result?.savedModelsPath || savedOnInterruptedRemove || null,
        keptFiles: result?.keptFiles || [],
        removed: Boolean(result?.removed),
        updateBeforeRemove: Boolean(result?.updateBeforeRemove),
        missingRoles: result?.missingRoles || []
      }
    } else if (result?.ok) {
      state.setupResult = null
    }
    if (result?.ok) {
      announce('', 'neutral')
      status.textContent = result.message || ''
      state.setupDetailsOpen = Boolean(state.setupResult?.missingRoles?.length)
      render()
      if (action !== 'remove' && state.setup?.state === 'ready') {
        tracker.querySelector('[data-focus-key="new"]')?.focus()
      }
    } else {
      status.textContent = ''
      announce(result?.message || 'Setup action did not complete.', result?.tone || 'danger')
      render()
    }
  } catch {
    status.textContent = ''
    announce('Setup did not finish. Press Check again to inspect or resume.', 'danger')
    await checkSetup()
  } finally {
    state.pending = false
  }
}

async function openNew() {
  if (isSetupBlocking(state.setup)) {
    state.draft = null
    render()
    tracker.querySelector('[data-focus-key^="setup-"]')?.focus()
    return
  }
  const draft = { projectId: '', name: '', base: '' }
  state.draft = draft
  state.projects = []
  state.projectsLoading = true
  announce('')
  render()
  try {
    const projects = await orca.plugin.request('tracker.projects')
    if (state.draft !== draft) return
    state.projects = projects
    draft.projectId = projects.find(project => project.id === state.snapshot?.lastSelected?.projectId)?.id ??
      (projects.length === 1 ? projects[0].id : '')
  } catch {
    if (state.draft === draft) announce('Orca could not list local repositories.', 'danger')
  } finally {
    if (state.draft === draft) {
      state.projectsLoading = false
      render()
      tracker.querySelector(state.projects.length ? 'select' : '.form button')?.focus()
    }
  }
}

async function run(method, input) {
  if (state.pending) return
  state.pending = true
  // Keep progress and routine confirmations out of the banner so the page stays still.
  status.textContent = 'Running Tracker action…'
  try {
    const result = await orca.plugin.request(method, input, { timeoutMs: 120000 })
    if (result.ok && !result.tone) {
      announce('')
      status.textContent = result.message || ''
    } else {
      status.textContent = ''
      announce(result.message || '', result.tone || 'danger')
    }
    if (result.missingRuntime) {
      state.draft = null
      await checkSetup()
      tracker.querySelector('[data-focus-key^="setup-"]')?.focus()
      return
    }
    if (method === 'tracker.task') {
      if (result.ok) await refresh()
      else tracker.querySelector('[role="tab"][aria-selected="true"]')?.focus()
    }
    if (result.ok && input?.kind === 'new') {
      state.draft = null
      render()
      tracker.querySelector('[data-focus-key="new"]')?.focus()
    }
  } catch {
    status.textContent = ''
    announce('Orca could not confirm the action. Check the worktree before trying again.', 'danger')
  } finally {
    state.pending = false
  }
}

refreshButton.addEventListener('click', () => void refresh(true))
orca.plugin.on('tracker.changed', () => void refresh())
void orca.document.get().catch(() => {})
void refresh()
void checkSetup()
