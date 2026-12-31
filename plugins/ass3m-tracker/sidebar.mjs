import { roleName } from './agents.mjs'
import { ROLE_ICONS, STAGE_ICONS, UI_ICONS } from './icons.mjs'
import { STAGES } from './stages.mjs'
import { element, icon } from './tracker-page.js'

const ENTRY = /^(Owner|Tech Lead|Builder|QA Tester|Code Reviewer) — /
const roleAt = part => ENTRY.exec(part.trim())?.[1]
// Only a tail that names a record is left out. Everything else is the author's text and stays.
const RECORD = /^(`?)(?:\.flow\/[\w./-]+|[\w-]+\.md|(?:ctx|task)_\w+)\1$/
const JOIN = /^(?:request|report|dispatch|and)$/
const isRecord = part => {
  const words = part.trim().split(/[\s,]+/)
  return words.some(word => RECORD.test(word)) && words.every(word => RECORD.test(word) || JOIN.test(word))
}

function nextStep(next) {
  // A semicolon inside `code` is not a separator. With an unmatched backtick, nothing is split.
  const parts = next.split('`').length % 2 ? next.split(/;(?=(?:[^`]*`[^`]*`)*[^`]*$)/) : [next]
  const role = roleAt(parts[0])
  const other = parts.findIndex(part => roleAt(part) && roleAt(part) !== role)
  const own = role && other > 0 ? parts.slice(0, other) : parts
  while (own.length > 1 && isRecord(own.at(-1))) own.pop()
  const text = own.join(';').trim().replace(ENTRY, '')
  if (!role || !text || text.startsWith(';')) return { roles: [], text: next }
  const roles = [...new Set([role, ...parts.map(roleAt).filter(Boolean)])]
  return { roles, text: text.replace(/^\p{Ll}(?=\p{L}*(?:[\s,;:]|$))/u, letter => letter.toUpperCase()) }
}

const roleOf = name => Object.keys(ROLE_ICONS).find(role => roleName(role) === name)
const desktopMessage = 'Open ASS3M in the Orca desktop app.'

function mark(role) {
  if (!role) return element('span', 'portrait neutral', icon(UI_ICONS.terminal, 14))
  const image = element('img', 'portrait')
  image.src = './assets/sidebar-avatars/' + role + '.svg'
  image.alt = ''
  return image
}

// A name outside the four roles is only the CLI that runs the agent.
const cliOf = (role, name) => !role && name !== 'agent' ? name : ''

function agentRow({ name, state, label }) {
  const role = roleOf(name)
  const who = element('span', 'who', role ? name : 'Role unknown', cliOf(role, name) ? element('small', '', name) : null)
  const row = element('li', '', mark(role), who, element('span', 'state', element('span', 'dot'), label))
  row.dataset.state = state
  return row
}

function waitingRow({ name, state }) {
  const role = roleOf(name)
  const who = role ? name : 'Agent with no known role' + (cliOf(role, name) ? ` (${name})` : '')
  return element('li', '', mark(role), element('span', '', element('strong', '', who), state === 'failed' ? ' failed' : ' is waiting'))
}

// `code` becomes a code element. A full commit SHA shows its first 7 characters.
const short = text => text.replace(/(?<![\w/-])[0-9a-f]{40}(?![\w/-])/g, sha => sha.slice(0, 7))
function stepText(text, next, formatted) {
  const parts = formatted ? text.split(/`([^`]+)`/).map((part, index) =>
    index % 2 ? element('code', '', short(part)) : short(part)) : [text]
  const body = element('p', 'step', ...parts)
  body.title = next
  return body
}

function taskCards({ ticket, title, stage, phase, owner, next, agents, review, qa }, worktree) {
  const { roles, text } = nextStep(next)
  const waiting = agents?.filter(({ state }) => state === 'needs' || state === 'failed') ?? []
  const others = agents?.filter(agent => !waiting.includes(agent))
  const also = roles.length > 1 ? ', also ' + roles.slice(1).join(', ') : ''
  const current = STAGES[stage.position - 1]
  const steps = element('div', 'steps', ...STAGES.map((_, index) =>
    element('span', index + 1 === stage.position ? 'now' : index + 1 < stage.position ? 'past' : '')))
  steps.setAttribute('aria-hidden', 'true')
  const results = [review && 'Review: ' + review, qa && 'QA: ' + qa].filter(Boolean).join(' · ')
  const step = stepText(text, next, roles.length > 0)
  const nextHeading = roles.length ? element('h3', '', 'Next · ', element('span', '', roles[0] + also)) : element('h3', '', 'Next step')
  const task = element('section', 'card task',
    ticket && !worktree?.toUpperCase().includes(ticket) ? element('span', 'quiet', ticket) : null,
    element('h2', '', title),
    current ? element('div', 'stage', icon(STAGE_ICONS[current.id], 16), element('strong', '', stage.label),
      element('span', 'muted', phase)) : element('p', 'muted', 'Stage unknown'),
    current ? element('div', 'bar', steps, element('span', 'quiet', `${stage.position} of ${STAGES.length}`)) : null,
    owner ? null : element('section', 'next-step', nextHeading, step),
    results ? element('span', 'quiet', results) : null)
  if (current) task.dataset.stage = current.id
  return [
    owner || waiting.length ? element('section', 'card needs-card',
      element('h2', '', icon(UI_ICONS.bell, 16), 'Needs you' + (owner ? also : '')),
      owner ? step : null,
      waiting.length ? element('ul', '', ...waiting.map(waitingRow)) : null) : null,
    task,
    !agents ? element('p', 'quiet', 'Agent status unavailable')
      : !agents.length ? element('p', 'quiet', 'No agents in this worktree')
        : others.length ? element('section', 'agents', element('h3', '', waiting.length ? 'Other agents' : 'Agents'),
          element('ul', '', ...others.map(agentRow))) : null
  ].filter(Boolean)
}

const messages = {
  loading: 'Loading task…', 'no-task': 'No ASS3M task in this worktree', tracker: 'Select a worktree to see its task',
  failed: "Couldn't load the task"
}

export function mountSidebar() {
  const [repo, fullView, name, feedback, content, retry] =
    ['repo', 'full-view', 'name', 'feedback', 'content', 'retry'].map(id => document.querySelector('#' + id))
  const bridge = window.orca?.plugin
  if (!bridge) {
    content.replaceChildren(element('p', 'muted', desktopMessage))
    return
  }

  let latest = 0
  let shown
  function render(model) {
    repo.textContent = model.repo ?? ''
    name.textContent = model.name ?? ''
    name.hidden = !model.name
    const cards = model.state === 'task' ? taskCards(model, model.name)
      : model.state === 'unresolved' ? [element('p', '', "Can't show this worktree's task"), element('p', 'quiet', model.reason)]
        : [element('p', 'muted', messages[model.state])]
    content.replaceChildren(...cards)
    const focusedRetry = document.activeElement === retry
    retry.hidden = model.state !== 'failed'
    if (focusedRetry && retry.hidden) fullView.focus()
  }

  function announce(message, tone = '') {
    feedback.textContent = message
    feedback.dataset.tone = tone
  }

  async function refresh() {
    const request = ++latest
    let model
    try {
      model = await bridge.request('tracker.sidebar')
    } catch {
      model = { state: 'failed', name: null }
    }
    if (request !== latest) return
    const serialized = JSON.stringify(model)
    if (serialized === shown) return
    announce('')
    shown = serialized
    render(model)
  }

  fullView.prepend(icon(UI_ICONS.open, 14))
  fullView.addEventListener('click', async () => {
    if (fullView.getAttribute('aria-busy') === 'true') return
    fullView.setAttribute('aria-busy', 'true')
    announce('')
    try {
      const result = await bridge.request('tracker.openTab')
      if (result.ok) announce('Full view is open. It may be in another window.')
      else announce(result.message, 'danger')
    } catch {
      announce('Orca could not open Full view.', 'danger')
    } finally {
      fullView.removeAttribute('aria-busy')
    }
  })
  retry.addEventListener('click', refresh)
  fullView.hidden = false
  bridge.on('sidebar.changed', refresh)
  void refresh()
}

if (typeof window !== 'undefined') mountSidebar()
