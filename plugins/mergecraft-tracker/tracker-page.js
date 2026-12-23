import { roleName } from './agents.mjs'
import { ROLE_ICONS, STAGE_ICONS, UI_ICONS } from './icons.mjs'
import { relativeTime, reviewReport, stageProgress, trackerModel } from './stages.mjs'

export function element(tag, className, ...children) {
  const node = document.createElement(tag)
  if (className) node.className = className
  for (const child of children) {
    if (child === null || child === undefined) continue
    node.append(child)
  }
  return node
}

export function icon(path, size = 14) {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  const shape = document.createElementNS(ns, 'path')
  for (const [key, value] of Object.entries({
    width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true'
  })) svg.setAttribute(key, value)
  shape.setAttribute('d', path)
  svg.append(shape)
  return svg
}

export function button(label, click, { path, className = 'btn sm', key = label, iconOnly = false } = {}) {
  const control = element('button', className, path ? icon(path, 13) : null, iconOnly ? null : label)
  control.type = 'button'
  control.dataset.focusKey = key
  if (iconOnly) {
    control.title = label
    control.setAttribute('aria-label', label)
  }
  if (click) control.addEventListener('click', event => {
    if (control.getAttribute('aria-busy') === 'true') return
    const action = click(event)
    if (!(action instanceof Promise)) return
    // shortcut: a refresh replaces this button, restore busy by focus key if that becomes disruptive.
    control.setAttribute('aria-busy', 'true')
    action.finally(() => control.removeAttribute('aria-busy'))
  })
  else control.disabled = true
  return control
}

function avatar(agent) {
  const role = agent?.role
  const shape = Object.hasOwn(ROLE_ICONS, role) ? ROLE_ICONS[role] : UI_ICONS.terminal
  const node = element('span', 'avatar', icon(agent ? shape : UI_ICONS.file, 16),
    agent ? element('span', 'dot') : null)
  node.dataset.role = role || 'plan'
  if (agent) node.dataset.state = agent.state
  return node
}

function attention(model, snapshot, run) {
  const partial = Boolean(snapshot.note || snapshot.agents?.unavailable)
  if (!model.needs.length) {
    if (partial) return null
    const working = snapshot.agents?.counts.working ?? 0
    return element('p', 'calm', icon(UI_ICONS.check), element('strong', '', 'Nothing needs you.'),
      working === 1 ? '1 agent is working.' : working + ' agents are working.')
  }
  const heading = element('h2', 'waits-title', icon(UI_ICONS.bell), 'Needs you',
    element('span', 'count warn', model.needs.length + (model.needs.length === 1 ? ' task' : ' tasks')))
  const next = snapshot.agents?.next ? button('Next agent', () => run('tracker.next'),
    { path: UI_ICONS.terminal }) : null
  const list = element('div', 'needlist')
  for (const { row, agents } of model.needs) {
    const agent = agents.find(item => item.state === 'failed') ?? agents[0]
    const time = relativeTime(agent?.since)
    const agentText = agent ? roleName(agent.role) + ' · ' + agent.label + (time ? ' · ' + time : '') : ''
    const focus = !row.owner && agent?.terminalId
    const target = focus ? { terminalId: agent.terminalId } : { workspaceId: row.id }
    const ownerText = row.next?.slice('Owner — '.length).trim() || 'Waiting for you'
    const ownerDisplay = ownerText[0].toUpperCase() + ownerText.slice(1)
    const task = element('span', 'mono ellipsis', row.name)
    task.title = row.name
    const action = button(focus ? 'Focus' : 'Open worktree', () => run('tracker.focus', target), {
      path: focus ? UI_ICONS.terminal : UI_ICONS.open, key: 'needs:' + row.id
    })
    list.append(element('div', 'needrow',
      avatar(row.owner ? null : agent),
      element('div', 'need-task', task, element('small', 'muted', row.project || 'Unknown repository')),
      element('div', 'what', row.owner
        ? withTooltip(element('strong', 'owner-note', ownerDisplay), 'owner-note:' + row.id, ownerDisplay)
        : element('strong', '', agentText),
        row.owner && agent ? element('small', 'muted', agentText) : null),
      element('span', 'from muted', row.owner ? 'plan.md · Next: Owner' : 'Orca agent status'),
      action))
  }
  return element('section', 'waits', element('div', 'waits-head', heading, next), list)
}

function withTooltip(trigger, key, description) {
  trigger.tabIndex = 0
  trigger.dataset.focusKey = key
  const tip = element('span', 'tooltip', description)
  if (trigger.textContent === description) {
    tip.setAttribute('aria-hidden', 'true')
  } else {
    tip.id = encodeURIComponent(key)
    tip.setAttribute('role', 'tooltip')
    trigger.setAttribute('aria-describedby', tip.id)
  }
  return element('span', 'with-tooltip', trigger, tip)
}

function stageCell(row) {
  const progress = stageProgress(row.stage)
  const steps = element('span', 'steps', ...progress.steps.map(step =>
    element('span', step.current ? 'now' : step.past ? 'past' : '')))
  steps.setAttribute('aria-hidden', 'true')
  const bar = element('span', 'step-trigger', steps)
  bar.setAttribute('role', 'img')
  bar.setAttribute('aria-label', 'Stage progress')
  const description = progress.steps.map(step => step.name + (step.current ? ' (current)' : '')).join(' · ')
  const phase = element('span', 'muted phase-label', row.label)
  const reason = row.phase === 'review-unverified' && row.review?.reason
  const pill = element('div', 'pill', icon(STAGE_ICONS[row.stage] ?? UI_ICONS.alert), progress.label,
    reason ? withTooltip(phase, 'phase-review:' + row.id, reason) : phase)
  const stage = element('div', 'c-stage', pill, withTooltip(bar, 'stage:' + row.id, description))
  stage.dataset.stage = row.stage
  return stage
}

function rolesCell(row, run) {
  const roles = element('div', 'ricons')
  for (const agent of row.roles) {
    const label = roleName(agent.role) + ' · ' + agent.label
    const control = button(label, () => run('tracker.focus', agent.focus), {
      className: 'ricon', key: 'agent:' + row.id + ':' + agent.role, iconOnly: true
    })
    control.append(avatar(agent))
    roles.append(control)
  }
  if (!row.roles.length) {
    roles.append(element('span', 'muted', row.agents === null ? 'Status unavailable' : 'No pane open'))
  }
  return roles
}

function reports(row) {
  const review = reviewReport(row.review)
  const item = (label, value, tone, reason) => {
    const result = element('span', tone, value ?? '—')
    return element('span', '', element('span', 'report-label', label),
      reason ? withTooltip(result, 'report-review:' + row.id, reason) : result)
  }
  return element('div', 'checks',
    item('Review', review, review === 'Passed' ? 'ok' : review === 'Changes' ? 'bad' : 'muted',
      review === 'Unverified' ? row.review.reason : null),
    item('QA', row.tester, row.tester === 'PASS' ? 'ok' : row.tester === 'FAIL' ? 'bad' : 'muted'))
}

function taskRow(row, run) {
  const open = button('Open worktree ' + row.name, () => run('tracker.focus', row.open),
    { path: UI_ICONS.open, iconOnly: true, key: 'open:' + row.id })
  open.append(element('span', 'row-open-label', 'Open worktree'))
  const showTask = () => run('tracker.task', row.open)
  const title = button(row.title, showTask, { className: 'tname ellipsis', key: 'task:' + row.id })
  title.title = row.title
  const name = element('span', 'mono ellipsis', row.name)
  name.title = row.name
  const next = element('div', 'next' + (row.owner ? ' warn-text' : ''), row.next ||
    element('span', 'muted', row.stage === 'intake' ? 'No plan yet' : '—'))
  next.title = row.next ?? ''
  const result = element('article', row.waiting ? 'trow needs' : 'trow',
    element('div', 'c-name', title,
      element('div', 'tsub', name,
        row.linked === false ? element('span', 'here', 'Primary checkout') : null,
        row.lastSelected ? element('span', 'here', 'last selected') : null,
        row.base ? element('span', 'here', 'base') : null)),
    stageCell(row), rolesCell(row, run), next, reports(row),
    element('div', 'acts',
      open,
      button('Plan', row.plan ? () => run('tracker.action', row.plan) : null, { key: 'plan:' + row.id }),
      button('Layout', row.layout ? () => run('tracker.action', row.layout) : null, { key: 'layout:' + row.id })))
  result.addEventListener('click', event => {
    if (!event.target.closest('button, .with-tooltip') && !document.getSelection()?.toString()) showTask()
  })
  return result
}

function newForm(state, actions) {
  const { draft } = state
  const form = element('form', 'form')
  const select = element('select', '')
  select.dataset.focusKey = 'new-repo'
  const option = element('option', '', 'Choose a repository')
  option.value = ''
  option.disabled = true
  select.append(option)
  for (const project of state.projects) {
    const item = element('option', '', project.name || project.id)
    item.value = project.id
    select.append(item)
  }
  select.value = draft.projectId
  select.required = true
  const textInput = (field, placeholder) => {
    const input = element('input', '')
    input.dataset.focusKey = 'new-' + field
    input.value = draft[field]
    input.placeholder = placeholder
    input.addEventListener('input', () => { draft[field] = input.value })
    return input
  }
  const name = textInput('name', 'AND-24-export-csv')
  name.required = true
  name.maxLength = 100
  const base = textInput('base', 'repository default')
  const cancel = button('Cancel', () => {
    state.draft = null
    actions.render()
    document.querySelector('[data-focus-key="new"]')?.focus()
  })
  if (state.projectsLoading || !state.projects.length) {
    form.append(element('div', 'form-actions',
      state.projectsLoading ? 'Loading repositories…' : 'Add a local Git repository to Orca first', cancel))
    return form
  }
  select.addEventListener('change', () => { draft.projectId = select.value })
  const submit = element('button', 'btn primary', icon(UI_ICONS.plus, 13), 'Create and open layout')
  submit.type = 'submit'
  submit.dataset.focusKey = 'new-submit'
  form.append(element('label', '', 'Repository', select),
    element('label', '', 'Task name', name, element('span', '', 'With a ticket: TICKET-short-slug')),
    element('label', '', 'Base branch (optional)', base), element('div', 'form-actions', submit, cancel))
  form.addEventListener('submit', event => {
    event.preventDefault()
    void actions.run('tracker.action', { kind: 'new', ...draft })
  })
  return form
}

export function renderTracker(state, actions) {
  const { snapshot } = state
  const model = trackerModel(snapshot, state.scope)
  const view = document.createDocumentFragment()
  const setScope = scope => () => {
    state.scope = scope
    actions.render()
  }
  const repo = button(model.repo?.project || 'Current repository', model.repo ? setScope(null) : null,
    { className: model.all ? 'scope-button' : 'scope-button on', key: 'scope-repo' })
  const all = button('All worktrees', setScope('all'),
    { className: model.all ? 'scope-button on' : 'scope-button', key: 'scope-all' })
  repo.setAttribute('aria-pressed', String(!model.all))
  all.setAttribute('aria-pressed', String(model.all))
  const scope = element('div', 'seg', repo, all)
  scope.setAttribute('role', 'group')
  scope.setAttribute('aria-label', 'Scope')
  const toolbar = element('div', 'toolbar', scope,
    element('span', 'muted', model.count + (model.count === 1 ? ' task' : ' tasks')),
    button('New', actions.openNew, { className: 'btn primary new', key: 'new', path: UI_ICONS.plus }))
  const partial = snapshot.note || snapshot.agents?.unavailable
  if (partial) {
    view.append(element('div', 'notice',
      icon(UI_ICONS.alert),
      element('div', '', element('strong', '', snapshot.note ? snapshot.note : 'Partial data'),
        snapshot.agents?.unavailable ? element('div', 'muted', 'Agent status unavailable. Showing last known roles where available.') : null),
      button('Retry', () => void actions.refresh(true))))
  }
  const needs = attention(model, snapshot, actions.run)
  if (needs) view.append(needs)
  view.append(toolbar)
  if (state.draft && model.count) view.append(newForm(state, actions))
  if (model.count) {
    const header = element('div', 'thead',
      ...['Task', 'Stage', 'Agents', 'Next', 'Reports', ''].map((label, i) =>
        element('span', i === 4 ? 'checks' : '', label)))
    const list = element('section', 'tlist', header)
    list.setAttribute('aria-label', 'Tasks')
    for (const group of model.groups) {
      if (model.all) list.append(element('h2', 'group', icon(UI_ICONS.folder), group.name,
        element('span', 'count', String(group.rows.length))))
      for (const row of group.rows) list.append(taskRow(row, actions.run))
    }
    view.append(list)
  } else if (!snapshot.note) {
    view.append(element('section', 'first', element('div', 'logo', icon(UI_ICONS.list, 20)),
      element('h2', '', model.all ? 'No ASS3M tasks yet' : 'No ASS3M tasks in ' + (model.repo.project || 'this repository') + ' yet'),
      element('p', '', 'Create a task to open a worktree for the Tech Lead and Builder.')))
  }
  if (state.draft && !model.count) view.append(newForm(state, actions))
  view.append(element('footer', 'footer-line',
    element('span', '', 'Phases come from .flow and Git. Agent status comes from Orca.'),
    element('span', '', 'Local worktrees only')))
  return view
}
