const roles = ['lead', 'builder', 'reviewer', 'tester']
const roleNames = new Map([
  ['lead', 'Tech Lead'],
  ['builder', 'Builder'],
  ['tester', 'QA Tester'],
  ['reviewer', 'Code Reviewer']
])
const labels = { needs: 'Needs you', failed: 'Failed', stopped: 'Stopped', done: 'Done', working: 'Working' }

export function roleName(role) {
  return roleNames.get(role) ?? role
}

export function paneState(state, outcome) {
  if (state === 'blocked' || state === 'waiting') return 'needs'
  if (state !== 'done') return 'working'
  if (outcome === 'failure') return 'failed'
  if (['cancellation', 'interruption', 'superseded'].includes(outcome)) return 'stopped'
  return 'done'
}

export function paneRole(title, agent, task) {
  return /^(lead|builder|reviewer|tester) · /i.exec(title ?? '')?.[1].toLowerCase() ||
    /^Read `?~\/\.agents\/(?:ass3m|mergecraft)\/(lead|builder|reviewer|tester)\.md`? before anything else\.$/.exec(task ?? '')?.[1] ||
    agent || 'agent'
}

export function rowAgents(list, outcomes) {
  const rank = role => roles.includes(role) ? roles.indexOf(role) : roles.length
  return list.map(a => {
    const event = outcomes.get(a.terminalId)
    const state = paneState(a.state, event?.state === 'done' ? event.outcome : null)
    const task = a.task?.title
    return { terminalId: a.terminalId, role: paneRole(a.title, a.agent, task), title: a.title, ...(task ? { task } : {}),
      state, label: labels[state], since: a.stateStartedAt, ...(a.sessionId ? { sessionId: a.sessionId } : {}),
      ...(a.agent ? { cli: a.agent } : {}) }
  }).sort((a, b) => rank(a.role) - rank(b.role) || (a.title ?? '').localeCompare(b.title ?? ''))
}

export function attentionQueue(rows) {
  const queue = []
  for (const row of rows) {
    for (const { terminalId, role, state, since } of row.agents ?? []) {
      if (terminalId && (state === 'needs' || state === 'failed')) {
        queue.push({ terminalId, workspaceId: row.id, name: row.name, role, state, since })
      }
    }
  }
  return queue.sort((a, b) => Number(a.state === 'failed') - Number(b.state === 'failed') ||
    a.since - b.since || a.terminalId.localeCompare(b.terminalId))
}

export function nextTarget(queue, cursor) {
  if (!queue.length) return { target: null, cursor: null }
  const head = queue[0].terminalId
  const index = cursor?.head === head ? cursor.index : 0
  return { target: queue[index % queue.length], cursor: { head, index: index + 1 } }
}

export function counts(rows) {
  const total = { needs: 0, failed: 0, working: 0, done: 0, stopped: 0 }
  for (const row of rows) {
    for (const agent of row.agents ?? []) total[agent.state]++
  }
  return total
}

const needsYou = count => count === 1 ? '1 needs you' : `${count} need you`

export function countSummary(total) {
  return Object.entries(total).filter(([, count]) => count > 0)
    .map(([state, count]) => state === 'needs' ? needsYou(count) : `${count} ${state}`).join(' · ')
}

export function statusItem(selectedRow, total, tasks, partial = false) {
  const base = selectedRow ? 'ASS3M · ' + selectedRow.label : 'ASS3M'
  const taskText = tasks ? ' · ' + needsYou(tasks) : ''
  const summary = countSummary(total)
  const details = [
    tasks ? (tasks === 1 ? '1 task needs you' : tasks + ' tasks need you') : '',
    summary ? 'Agents: ' + summary : '',
    partial ? 'status partial' : ''
  ].filter(Boolean).join(' · ')
  return {
    text: base.slice(0, 64 - taskText.length) + taskText,
    tone: total.failed ? 'danger' : tasks ? 'warning' : 'neutral',
    tooltip: details ? ('ASS3M — ' + details).slice(0, 256) : 'ASS3M'
  }
}
