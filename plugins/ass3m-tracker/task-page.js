import { paneRole, roleName } from './agents.mjs'
import { ROLE_AVATARS, STAGE_ICONS, UI_ICONS } from './icons.mjs'
import { relativeTime, STAGES } from './stages.mjs'
import { button, element, icon } from './tracker-page.js'

const activeStates = ['working', 'needs', 'failed']

const roleOf = agent => agent.state === 'off' ? agent.role : paneRole(agent.title, null, agent.task)
const agentKey = (agent, index) => agent.focus?.terminalId ? 'terminal:' + agent.focus.terminalId
  : agent.sessionId ? 'session:' + agent.sessionId : 'position:' + index

function agentButton(agent, name, run, key) {
  if (!agent.focus) return null
  const terminal = Boolean(agent.focus.terminalId)
  const label = terminal ? 'Focus' : 'Open worktree'
  const control = button(label, run && (() => run('tracker.focus', agent.focus)),
    { key, path: terminal ? UI_ICONS.terminal : UI_ICONS.open })
  control.setAttribute('aria-label', (terminal ? 'Focus ' : 'Open worktree of ') + name)
  return control
}

function openRecord(task, name, run, key, label = 'Open', owner) {
  const open = button(label, run && (() => run('tracker.openFile', { workspaceId: task.workspaceId, name })),
    { path: UI_ICONS.open, key: key + ':' + name })
  open.setAttribute('aria-label', 'Open ' + name + (owner ? ' for ' + owner : ''))
  return open
}

function agentCard(task, agent, run, section, index) {
  const role = roleOf(agent)
  const known = Object.hasOwn(ROLE_AVATARS, role)
  const name = known ? roleName(role) : agent.cli || 'Agent'
  const face = known ? Object.assign(element('img', ''), {
    src: ROLE_AVATARS[role], alt: '', width: 48, height: 48
  }) : icon(UI_ICONS.terminal, 20)
  const note = agent.state === 'off' ? (agent.record ? 'Last record · ' + agent.record : 'No record yet') :
    [section === 'session' && agent.title, agent.cli, relativeTime(agent.since)].filter(Boolean).join(' · ')
  const action = agent.record ? openRecord(task, agent.record, run, section + ':' + role, 'Open', name)
    : agentButton(agent, [name, agent.title || agent.sessionId].filter(Boolean).join(', '), run,
      section + ':' + agentKey(agent, index))
  const unavailable = task.agentStatusUnavailable && section !== 'session'
  const card = element('li', 'task-agent', element('span', 'task-face', face, element('span', 'dot')),
    element('div', '', element('div', 'task-agent-line', element('strong', '', name), element('span', '', unavailable ? 'Status unavailable' : agent.label),
      known ? null : element('span', 'muted', 'Role unknown')), element('small', 'muted', note)), action)
  card.dataset.role = known ? role : 'unknown'
  card.dataset.state = unavailable ? 'off' : agent.state
  return card
}

function allSessions(task, run, openSections) {
  const active = [...task.roles.filter(agent => agent.state !== 'off'), ...task.otherAgents]
  const missing = task.roles.filter(agent => agent.state === 'off')
  const list = agents => element('ul', 'task-sessions', ...agents.map((agent, i) => agentCard(task, agent, run, 'session', i)))
  if (task.agentStatusUnavailable) {
    return fold(openSections, 'sessions', 'All sessions', 'Agent status unavailable', element('div', 'task-body',
      element('p', 'muted', active.length ? 'Last known sessions' : 'Agent status unavailable'),
      active.length ? list(active) : null))
  }
  const counts = ['Working', 'Needs you', 'Failed', 'Done', 'Stopped'].flatMap(label => {
    const n = active.filter(agent => agent.label === label).length
    return n ? [n + ' ' + label.toLowerCase()] : []
  })
  if (missing.length) counts.push(missing.length + ' not open')
  return fold(openSections, 'sessions', 'All sessions (' + active.length + ')', counts.join(' · '),
    element('div', 'task-body',
      active.length ? element('h4', 'task-caption', 'Open in Orca') : element('p', 'muted', 'Orca lists no agent session in this worktree.'),
      active.length ? list(active) : null,
      missing.length ? element('h4', 'task-caption', 'Not open') : null, missing.length ? list(missing) : null))
}

const alertEvent = item => item.source === 'Agent' && ['Needs you', 'Failed'].includes(item.text)

function recentActivity(items, stage, roles, records) {
  const names = new Set([...roles].map(roleName))
  const files = new Set(records.map(file => file.name))
  const groups = new Map()
  for (const item of items) {
    const agent = item.source === 'Agent'
    if (agent ? !names.has(item.name) : item.source === 'Git' ? stage !== 'build' : !files.has(item.name)) continue
    const key = agent && item.key ? JSON.stringify([item.key, item.text]) : item
    const existing = groups.get(key)
    if (existing) existing.count++
    else groups.set(key, { ...item, count: 1 })
  }
  // Reserve space for older alerts, then restore chronological order.
  const ranked = [...groups.values()].sort((a, b) => alertEvent(b) - alertEvent(a))
  const omitted = ranked.slice(6).filter(alertEvent)
  const counts = ['Failed', 'Needs you'].flatMap(label => {
    const count = omitted.reduce((total, item) => total + (item.text === label ? item.count : 0), 0)
    return count ? [count + ' ' + label.toLowerCase()] : []
  })
  return { rows: ranked.slice(0, 6).sort((a, b) => b.at - a.at), omitted: counts.join(' · ') }
}

function events(items, history = false) {
  if (!items.length) return element('p', 'muted', 'No activity recorded yet')
  return element('ol', history ? 'task-history' : 'task-events', ...items.map(item => {
    const time = element('time', 'muted', relativeTime(item.at))
    const source = element('span', 'muted task-source', item.source)
    const text = [item.name, item.text].filter(Boolean).join(item.source === 'Agent' ? ' · ' : ' ')
    const summary = element('span', !history && item.source === 'Git' ? 'ellipsis' : '', text,
      item.count > 1 ? element('span', 'task-times', ' ×' + item.count) : null)
    if (item.source === 'Git') summary.title = text
    const row = element('li', 'task-event', history ? time : null, source, summary, history ? null : time)
    if (alertEvent(item)) row.dataset.state = item.text === 'Failed' ? 'failed' : 'needs'
    return row
  }))
}

function activityHistory(items, openSections) {
  const hint = ['Agent', '.flow', 'Git'].map(source => source + ' ' + items.filter(i => i.source === source).length)
  return fold(openSections, 'history', 'Activity history (' + items.length + ')', items.length ? hint.join(' · ') : 'No events',
    element('div', 'task-body', events(items, true),
      element('p', 'muted task-note', 'Agent changes since the Tracker started. Git commits since base. .flow file change times.')))
}

function fold(openSections, id, title, hint, body) {
  const summary = element('summary', '', icon(UI_ICONS.chevron, 13), element('strong', '', title), element('span', 'muted', hint))
  summary.dataset.focusKey = 'fold:' + id
  const details = element('details', '', summary, body)
  details.open = openSections.has(id)
  // A refresh can run before the native toggle event.
  summary.addEventListener('click', () => {
    if (details.open) openSections.delete(id)
    else openSections.add(id)
  })
  return details
}

function pendingAction(task, run) {
  const waits = task.waits.length || task.heldWait ? element('section', 'task-pending task-waiting',
    element('span', 'task-sign', icon(UI_ICONS.bell)),
    element('h3', 'task-caption', task.waits.length ? 'Waiting for you' : 'Plan wait (read-only)')) : null
  task.waits.forEach((wait, index) => {
    const open = wait.file ? openRecord(task, wait.file, run, 'waiting', 'Open ' + wait.file)
      : wait.focus ? agentButton(wait, wait.name, run, 'waiting-agent:' + agentKey(wait, index)) : null
    waits.append(element('div', 'task-wait',
      element('div', '', element('strong', '', wait.text),
        element('small', 'muted', [wait.source, relativeTime(wait.since)].filter(Boolean).join(' · '))), open))
  })
  if (task.heldWait) {
    const { text, source, reason } = task.heldWait
    waits.append(element('div', 'task-wait muted', element('div', '', text, element('small', '', source + ' · ' + reason))))
  }
  const next = task.owner || task.heldWait ? null : element('section', 'task-pending',
    element('span', 'task-sign', icon(UI_ICONS.next)), element('h3', 'task-caption', 'Next step'),
    element('div', '', element('strong', '', task.next || 'Next step not recorded'),
      task.next ? element('small', 'muted', 'plan.md · Next') : null))
  return [waits, next]
}

function workflow(task, selected, actions, showHistory) {
  const index = STAGES.findIndex(stage => stage.id === task.stage)
  const stage = STAGES.find(item => item.id === selected)
  const record = task.stages[selected]
  const steps = STAGES.map((item, i) => {
    const when = index < 0 ? 'Unknown' : i === index ? 'Now' : i < index ? 'Past' : 'Not yet'
    const step = element('button', 'task-step',
      element('span', 'task-step-icon', icon(STAGE_ICONS[item.id], 15)),
      element('strong', '', item.name), element('span', 'task-when', when))
    step.type = 'button'
    step.dataset.stage = item.id
    step.dataset.when = when
    step.dataset.focusKey = 'stage:' + item.id
    step.setAttribute('aria-controls', 'stage-panel')
    step.setAttribute('aria-pressed', String(item === stage))
    if (i === index) step.setAttribute('aria-current', 'step')
    step.addEventListener('click', () => actions.selectStage(item.id))
    return element('li', '', step)
  })
  const nav = element('nav', '', element('ol', 'task-steps', ...steps))
  nav.setAttribute('aria-label', 'Workflow')
  const when = index < 0 ? 'Unknown' : selected === task.stage ? 'Current stage' :
    STAGES.indexOf(stage) < index ? 'Past stage' : 'Not started'
  const title = element('h3', '', stage.name)
  title.id = 'stage-title'
  const panel = element('section', 'task-detail',
    element('div', 'task-detail-head', title, element('span', '', when), element('span', 'muted', record.summary)),
    stageColumns(task, stage, record, actions.run, showHistory))
  panel.id = 'stage-panel'
  panel.dataset.stage = selected
  panel.setAttribute('aria-labelledby', title.id)
  return element('div', 'task-workflow', nav, panel)
}

function stageColumns(task, stage, record, run, showHistory) {
  const facts = element('dl', 'task-detail-facts', ...record.facts.flatMap(([label, value]) => [
    element('dt', 'muted', label), element('dd', '', value == null ? 'Not recorded' : String(value))
  ]))
  const files = record.records.map(file => {
    const open = openRecord(task, file.name, run, 'record')
    return element('div', 'task-record', icon(UI_ICONS.file, 13),
      element('span', '', element('span', 'mono', file.name), element('small', 'muted', 'Changed ' + relativeTime(file.at))), open)
  })
  const progress = record.progress && element('progress', 'task-progress')
  if (progress) {
    progress.max = record.progress.total
    progress.value = record.progress.passed
    progress.setAttribute('aria-label', 'Acceptance rows passed')
  }
  const evidence = element('section', '', element('h4', 'task-caption', 'Evidence'), facts, progress,
    files.length ? element('div', 'task-records', ...files) : element('p', 'muted', 'No records in .flow for this stage yet'))
  const roles = new Set(stage.owners)
  if (stage.id === task.stage && !task.agentStatusUnavailable) {
    for (const agent of task.roles) if (activeStates.includes(agent.state)) roles.add(roleOf(agent))
  }
  const cards = element('ul', 'task-records')
  const agents = element('section', '', element('h4', 'task-caption', roles.size === 1 ? 'Agent' : 'Agents'), cards)
  for (const role of roles) {
    const agent = task.roles.find(item => roleOf(item) === role)
    cards.append(agentCard(task, agent, run, 'stage-agent', role))
    const extra = task.otherAgents.filter(item => roleOf(item) === role).length
    if (extra && !task.agentStatusUnavailable) agents.append(element('small', 'muted', extra + ' more ' + roleName(role) +
      (extra === 1 ? ' session' : ' sessions') + ' in All sessions'))
  }
  const { rows, omitted } = recentActivity(task.activity, stage.id, roles, record.records)
  const activity = element('section', '', element('h4', 'task-caption', 'Recent activity'), events(rows),
    omitted ? element('p', 'muted', 'Not shown: ' + omitted) : null,
    rows.length ? button('Show all in Activity history', showHistory, { className: 'task-link', key: 'to-history' }) : null)
  return element('div', 'task-columns', agents, evidence, activity)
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

export function renderTask(task, actions, stageTab, openSections = new Set()) {
  const run = task.stale || task.limited ? null : actions.run
  const stage = STAGES.find(item => item.id === task.stage)
  const selected = stageTab ?? stage?.id ?? 'intake'
  const workspace = { workspaceId: task.workspaceId }
  const target = { ...workspace, projectId: task.projectId }
  const back = button('Tracker', () => actions.run('tracker.task', { workspaceId: null }),
    { key: 'back-to-tracker', path: UI_ICONS.back })
  const { sha, dirty } = task.head
  const info = new Map(task.facts)
  const where = element('div', 'task-where',
    task.ticket ? element('span', 'task-badge mono', task.ticket) : null,
    element('span', '', icon(UI_ICONS.folder, 13), element('span', 'sr-only', 'Repo '), info.get('Repo')),
    task.limited ? null : element('span', 'mono', icon(UI_ICONS.branch, 13), element('span', 'sr-only', 'Branch '),
      info.get('Branch') || 'Not recorded'),
    task.limited ? null : element('span', 'mono', icon(UI_ICONS.commit, 13), 'HEAD ' + (sha?.slice(0, 7) ?? 'Not recorded')),
    dirty == null ? null : element('span', dirty ? 'task-changed' : 'task-clean', dirty ? 'Uncommitted changes' : 'Clean'),
    task.round ? element('span', 'muted', 'Round ' + task.round) : null)
  const header = element('header', 'task-head', back, element('div', 'task-heading',
    element('h2', '', task.title),
    task.warning ? element('span', 'task-badge warn-text', task.warning) : null,
    task.linked === false ? element('span', 'task-badge', 'Primary checkout') : null, where),
    element('div', 'task-actions',
      button('Open worktree', run && (() => run('tracker.focus', workspace)), { path: UI_ICONS.open }),
      button('Plan', run && task.plan ? () => run('tracker.openFile', { ...workspace, name: 'plan.md' }) : null, { path: UI_ICONS.file }),
      button('Layout', run && task.linked && task.projectId ? () => run('tracker.action', { kind: 'layout', ...target }) : null)))
  const labels = ['HEAD SHA', 'Reviewed SHA', 'Last reviewed (plan)', 'Base', 'Last reviewed',
    'Worktree', 'Repo ID', 'Repo identity', 'Workspace ID', 'Plan changed']
  const facts = element('dl', 'task-facts', ...labels.filter(label => info.has(label)).map(label => {
    const value = info.get(label)
    const missing = (label === 'Repo ID' && value === 'Unknown') || (label === 'Repo identity' && value === 'Not available')
    const text = label === 'Plan changed' ? relativeTime(value) : value
    return element('div', '', element('dt', 'muted', label),
      element('dd', label === 'Plan changed' ? '' : 'mono', missing || !text ? 'Not recorded' : text))
  }))
  const { result, reason, file } = task.review
  const verdict = result === 'Outdated' ? 'PASS out of date' : result === 'Changes' ? 'Changes requested' : result
  const review = element('div', 'task-review', element('h3', '', 'Review'),
    element('p', '', element('span', 'task-verdict', result === 'Outdated' ? icon(UI_ICONS.alert, 12) : null, verdict),
      element('span', '', reason)),
    file ? openRecord(task, file, run, 'review', 'Open ' + file) : null)
  const panel = element('section', 'task-page', header, ...task.limited ? [] : pendingAction(task, run),
    task.limited ? facts : element('section', 'task-box', review,
      fold(openSections, 'git', 'Git details', info.get('Base') ? 'Full SHA, base and IDs' : 'Full SHA and IDs. Base not recorded', facts)))
  const history = task.limited ? null : activityHistory(task.activity, openSections)
  if (task.limited) panel.append(element('p', 'notice', task.notice))
  else panel.append(workflow(task, selected, { ...actions, run }, () => {
    openSections.add('history')
    history.open = true
    const summary = history.querySelector('summary')
    summary.focus({ preventScroll: true })
    summary.scrollIntoView({ block: 'start' })
  }))
  panel.append(element('section', 'task-box', allSessions(task, run, openSections), history))
  if (!task.ticketHeader) return { page: panel }
  const ticket = repositories(task.ticketHeader, actions)
  panel.id = 'repo-panel'
  panel.dataset.focusKey = 'repo-panel'
  panel.tabIndex = 0
  panel.setAttribute('role', 'tabpanel')
  panel.setAttribute('aria-labelledby', ticket.querySelector('[aria-selected="true"]').id)
  return { page: element('div', 'task-page', ticket, panel) }
}
