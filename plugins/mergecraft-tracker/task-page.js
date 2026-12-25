import { roleName } from './agents.mjs'
import { ROLE_AVATARS, ROLE_ICONS, STAGE_ICONS, UI_ICONS } from './icons.mjs'
import { relativeTime, STAGES } from './stages.mjs'
import { button, element, icon } from './tracker-page.js'

const svgNs = 'http://www.w3.org/2000/svg'
const activeStates = ['working', 'needs', 'failed']

function agentButton(agent, name, run, key, className, ...children) {
  const { focus } = agent
  if (!focus) return element('div', className, ...children)
  const terminal = Boolean(focus.terminalId)
  const label = terminal ? 'Focus ' + name : 'Open worktree of ' + name
  const control = button(label, () => run('tracker.focus', focus), { className, key, iconOnly: true })
  if (children.length) control.append(...children.filter(Boolean))
  else control.append(icon(terminal ? UI_ICONS.terminal : UI_ICONS.open, 13), terminal ? 'Focus' : 'Open worktree')
  return control
}

const agentKey = (agent, index) => agent.focus?.terminalId ? 'terminal:' + agent.focus.terminalId
  : agent.sessionId ? 'session:' + agent.sessionId : 'position:' + index

function roleCard(agent, run, compact) {
  const { role, state, focus } = agent
  const name = roleName(role)
  const avatar = element('span', 'avatar', element('span', 'dot'))
  if (compact) {
    avatar.prepend(icon(ROLE_ICONS[role], 16))
    avatar.setAttribute('aria-hidden', 'true')
  } else {
    const image = element('img', 'task-avatar')
    image.src = ROLE_AVATARS[role]
    image.alt = ''
    image.width = image.height = 48
    avatar.prepend(image)
  }
  const card = agentButton(agent, name, run, (compact ? 'party:' : 'role:') + role,
    compact ? 'task-party' : 'task-role',
    avatar, element('span', 'task-role-text',
      element('strong', '', name), element('span', 'task-role-state', agent.label),
      compact ? null : element('span', 'muted task-role-note',
        [agent.cli, relativeTime(agent.since), agent.record && 'Last record · ' + agent.record]
          .filter(Boolean).join(' · '))),
    focus && !compact ? icon(focus.terminalId ? UI_ICONS.terminal : UI_ICONS.open, 13) : null)
  card.dataset.role = role
  card.dataset.state = state
  return card
}

function otherAgents(agents, run) {
  if (!agents.length) return null
  return element('div', 'task-other-agents',
    element('p', 'muted', 'These agents have no ASS3M role in their titles or tasks. Orca chats open the worktree.'),
    element('div', 'task-role-grid', ...agents.map((agent, index) => {
      const name = agent.cli || agent.role
      const card = agentButton(agent, name, run, 'other-agent:' + agentKey(agent, index), 'task-role task-other-agent',
        element('span', 'avatar', icon(UI_ICONS.terminal, 16), element('span', 'dot')),
        element('span', 'task-role-text', element('strong', '', name),
          element('span', 'task-role-state', agent.label),
          element('span', 'muted task-role-note', [agent.title, relativeTime(agent.since)].filter(Boolean).join(' · '))))
      card.dataset.state = agent.state
      return card
    })))
}

function activity(items) {
  const heading = element('h3', 'task-section-title', 'Latest activity')
  if (!items.length) return element('aside', 'task-activity', heading, element('p', 'muted', 'No activity recorded yet'))
  const events = element('ol', 'task-events', ...items.map(item => {
    const summary = element('span', 'ellipsis', item.name + ' ' + item.text)
    summary.title = summary.textContent
    const entry = element('li', 'task-event', element('strong', '', item.source), summary,
      element('span', 'muted', relativeTime(item.at)))
    entry.dataset.source = item.source
    return entry
  }))
  return element('aside', 'task-activity', heading, events,
    element('p', 'muted task-activity-note', 'Agent changes since the Tracker started. Git commits since base. .flow file change times.'))
}

function diagram(task, actions, selected) {
  const current = STAGES.findIndex(stage => stage.id === task.stage)
  const parties = element('div', 'task-parties', ...task.roles.map(agent => roleCard(agent, actions.run, true)))
  const stages = element('div', 'task-stages', ...STAGES.map((stage, index) => {
    const detail = task.stages[stage.id]
    const title = element('span', 'task-stage-head',
      element('span', 'task-stage-icon', icon(STAGE_ICONS[stage.id], 13)),
      element('strong', '', stage.name),
      element('span', 'task-stage-state', index === current
        ? task.waits.length ? 'Waits for you' : 'Now'
        : current < 0 ? 'Unknown' : index < current ? 'Past' : 'Not yet'))
    const last = detail.last && element('span', 'task-stage-last',
      element('span', 'ellipsis', detail.last.name), element('span', 'muted', relativeTime(detail.last.at)))
    const card = element('button', 'task-stage', title, element('span', 'muted', detail.summary),
      detail.progress ? Object.assign(element('progress', 'task-progress'), {
        max: detail.progress.total, value: detail.progress.passed, title: 'Acceptance rows passed'
      }) : null, last)
    card.type = 'button'
    card.setAttribute('aria-pressed', String(stage.id === selected))
    if (index === current) card.setAttribute('aria-current', 'step')
    card.dataset.stage = stage.id
    card.dataset.focusKey = 'stage-card:' + stage.id
    card.addEventListener('click', () => actions.selectStage(stage.id))
    return card
  }))
  const lines = document.createElementNS(svgNs, 'svg')
  lines.setAttribute('class', 'task-lines')
  lines.setAttribute('aria-hidden', 'true')
  const graph = element('div', 'task-graph', parties, stages, lines)
  const active = new Set(task.roles.filter(agent => agent.terminalId && activeStates.includes(agent.state)).map(agent => agent.role))
  const observer = new ResizeObserver(() => {
    if (!lines.clientWidth) return
    const bounds = graph.getBoundingClientRect()
    lines.replaceChildren(...STAGES.flatMap((stage, index) => {
      const end = stages.children[index].getBoundingClientRect()
      return stage.owners.map((role, ownerIndex) => {
        const start = parties.querySelector('[data-role="' + role + '"]').getBoundingClientRect()
        const x1 = start.right - bounds.left + 4
        const x2 = end.left - bounds.left - 4
        const y1 = start.top - bounds.top + start.height / 2
        const y2 = end.top - bounds.top + end.height / 2 + (ownerIndex - (stage.owners.length - 1) / 2) * 10
        const middle = (x1 + x2) / 2
        const path = document.createElementNS(svgNs, 'path')
        path.dataset.role = role
        path.setAttribute('d', `M${x1},${y1} C${middle},${y1} ${middle},${y2} ${x2},${y2}`)
        if (stage.id === task.stage && active.has(role)) path.classList.add('active')
        return path
      })
    }))
  })
  observer.observe(graph)
  const node = element('div', 'task-diagram',
    element('section', 'task-stage-panel', element('h2', 'task-section-title', 'Stages'),
      element('p', 'muted task-diagram-note',
        'Lines show which roles own each stage. A bold line links the current stage to a role with an active pane.'), graph),
    activity(task.activity))
  return { node, disconnect: () => observer.disconnect() }
}

function detail(task, selected, actions) {
  const stage = STAGES.find(item => item.id === selected)
  const record = task.stages[selected]
  const tabs = element('nav', 'task-tabs', ...STAGES.map(item => {
    const tab = button(item.name, () => actions.selectStage(item.id), {
      path: STAGE_ICONS[item.id], key: 'stage-tab:' + item.id, className: 'task-tab'
    })
    tab.dataset.stage = item.id
    tab.setAttribute('aria-pressed', String(item.id === selected))
    return tab
  }))
  tabs.setAttribute('aria-label', 'Stage details')
  const facts = element('dl', 'task-detail-facts', ...[...record.facts, ['Owned by', stage.owners.map(roleName).join(', ')]]
    .flatMap(([label, value]) => [element('dt', 'muted', label), element('dd', '', value == null ? '—' : String(value))]))
  const files = record.records.map(file => {
    const open = button('Open', () => actions.run('tracker.openFile', { workspaceId: task.workspaceId, name: file.name }),
      { path: UI_ICONS.open, key: 'record:' + file.name })
    open.setAttribute('aria-label', 'Open ' + file.name)
    return element('div', 'task-record', icon(UI_ICONS.file, 13),
      element('span', '', element('span', 'mono', file.name), element('small', 'muted', 'Changed ' + relativeTime(file.at))), open)
  })
  return element('section', 'task-detail', tabs, element('div', 'task-detail-grid', facts,
    element('div', 'task-records', element('h3', 'task-section-title', icon(UI_ICONS.file, 12), 'Records in .flow'),
      ...(files.length ? files : [element('p', 'muted', 'No record yet')]))))
}

function repositories(header, actions) {
  const info = element('dl', 'ticket-info',
    element('dt', 'muted', 'Ticket'), element('dd', '', header.label),
    element('dt', 'muted', 'Shared Lead'), element('dd', '', header.sharedLead.text))
  const tabs = element('div', 'repo-tabs')
  tabs.setAttribute('role', 'tablist')
  tabs.setAttribute('aria-label', 'Repositories')
  const enabled = header.tabs.filter(tab => !tab.unavailable)
  const current = header.tabs.find(tab => tab.selected)
  const entry = current.unavailable ? enabled[0] ?? current : current
  for (const [index, tab] of header.tabs.entries()) {
    const activate = () => {
      if (tab.unavailable || tab.selected || actions.pending()) return
      return actions.run('tracker.task', { workspaceId: tab.workspaceId })
    }
    const control = button(tab.label, activate, { key: 'repo-tab:' + tab.workspaceId, className: 'repo-tab' })
    control.id = 'repo-tab-' + index
    control.tabIndex = entry === tab ? 0 : -1
    control.setAttribute('role', 'tab')
    control.setAttribute('aria-controls', 'repo-panel')
    control.setAttribute('aria-selected', String(tab.selected))
    control.title = tab.branch
    if (tab.unavailable) {
      control.setAttribute('aria-disabled', 'true')
      control.append(' (Not available)')
    } else if (tab.waiting) {
      control.append(element('span', 'warn-text', '⚑'), element('span', 'sr-only', 'needs you'))
    }
    control.addEventListener('keydown', event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
      event.preventDefault()
      if (actions.pending() || !enabled.length) return
      const offset = event.key === 'ArrowLeft' || event.key === 'End' ? -1 : 1
      let position = event.key === 'Home' ? -1 : event.key === 'End' ? header.tabs.length : index
      do {
        position = (position + offset + header.tabs.length) % header.tabs.length
      } while (header.tabs[position].unavailable)
      const destination = tabs.children[position]
      destination.focus()
      destination.click()
    })
    tabs.append(control)
  }
  return element('section', 'ticket-head', info, tabs)
}

export function renderTask(task, actions, stageTab) {
  const { run } = actions
  const stage = STAGES.find(item => item.id === task.stage)
  const selected = stageTab ?? stage?.id ?? 'intake'
  const workspace = { workspaceId: task.workspaceId }
  const target = { ...workspace, projectId: task.projectId }
  const back = button('Tracker', () => run('tracker.task', { workspaceId: null }),
    { key: 'back-to-tracker', path: UI_ICONS.back })
  const stageBadge = element('span', 'task-badge task-stage-badge', icon(STAGE_ICONS[task.stage] ?? UI_ICONS.alert, 13),
    stage?.name ?? 'Unknown')
  stageBadge.dataset.stage = task.stage
  const badges = element('div', 'task-badges',
    task.warning ? element('span', 'task-badge warn-text', task.warning) : null,
    task.ticket ? element('span', 'task-badge mono', task.ticket) : null, stageBadge,
    task.linked === false ? element('span', 'task-badge', 'Primary checkout') : null,
    task.round ? element('span', 'task-badge', 'Round ' + task.round) : null,
    task.waits.length ? element('span', 'task-badge warn-text',
      task.waits.length === 1 ? '1 needs you' : task.waits.length + ' need you') : null)
  const header = element('header', 'task-head', back, element('div', 'task-heading',
    element('h2', '', task.title), badges),
    element('div', 'task-actions',
      button('Open worktree', () => run('tracker.focus', workspace), { path: UI_ICONS.open }),
      button('Plan', task.plan ? () => run('tracker.openFile', { ...workspace, name: 'plan.md' }) : null, { path: UI_ICONS.file }),
      button('Layout', task.linked && task.projectId ? () => run('tracker.action', { kind: 'layout', ...target }) : null)))
  const waits = task.waits.length || task.heldWait ? element('section', 'waits',
    element('h2', 'waits-title', icon(UI_ICONS.bell), task.waits.length ? 'Waiting for you' : 'Plan wait (read-only)'),
    ...task.waits.map((wait, index) => element('div', 'task-wait',
      element('div', '', element('strong', '', wait.text),
        element('small', 'muted', [wait.source, relativeTime(wait.since)].filter(Boolean).join(' · '))),
      wait.file ? button('Open ' + wait.file, () => run('tracker.openFile', { ...workspace, name: wait.file }),
        { path: UI_ICONS.open, key: 'waiting:' + index })
        : wait.focus ? agentButton(wait, wait.name, run, 'waiting-agent:' + agentKey(wait, index), 'btn sm') : null))) : null
  if (task.heldWait) {
    const { text, source, reason } = task.heldWait
    waits.append(element('div', 'task-wait muted', element('div', '', text, element('small', '', source + ' · ' + reason))))
  }
  const facts = element('dl', 'task-facts', ...task.facts.map(([label, value]) => element('div', '',
    element('dt', 'muted', label), element('dd', label === 'Plan changed' ? '' : 'mono',
      (typeof value === 'number' ? relativeTime(value) : value) || '—'))))
  const review = element('p', 'task-review',
    element('strong', '', 'Review · ' + task.review.result), element('span', 'muted', task.review.reason))
  const roles = element('section', 'task-roles',
    element('h2', 'task-section-title', 'Roles'),
    task.agentStatusUnavailable ? element('p', 'muted', 'Agent status unavailable') : null,
    element('div', 'task-role-grid', ...task.roles.map(agent => roleCard(agent, run, false))),
    otherAgents(task.otherAgents, run))
  const panel = element('section', 'task-page', header, waits,
    element('section', 'task-fact-panel', facts, task.limited ? null : review), roles)
  let disconnect
  if (task.limited) panel.append(element('p', 'notice', task.notice))
  else {
    const graph = diagram(task, actions, selected)
    disconnect = graph.disconnect
    panel.append(graph.node, detail(task, selected, actions))
  }
  if (task.stale || task.limited) {
    for (const control of panel.querySelectorAll('.task-actions button, .waits button, .task-roles button, button.task-party, .task-record button')) {
      control.disabled = true
    }
  }
  if (!task.ticketHeader) return { page: panel, disconnect }
  const ticket = repositories(task.ticketHeader, actions)
  panel.id = 'repo-panel'
  panel.dataset.focusKey = 'repo-panel'
  panel.tabIndex = 0
  panel.setAttribute('role', 'tabpanel')
  panel.setAttribute('aria-labelledby', ticket.querySelector('[aria-selected="true"]').id)
  return { page: element('div', 'task-page', ticket, panel), disconnect }
}
