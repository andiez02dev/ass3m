import { UI_ICONS } from './icons.mjs'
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

const state = { collapsed: new Set(), snapshot: null, scope: null, draft: null, projects: [], projectsLoading: false, pending: false }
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
      tracker.replaceChildren(renderTracker(state, { render, run, openNew, refresh }))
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

async function openNew() {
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
