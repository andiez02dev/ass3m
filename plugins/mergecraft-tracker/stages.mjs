export const STAGES = [
  { id: 'intake', name: 'Intake', owners: ['lead'] },
  { id: 'plan', name: 'Plan', owners: ['lead'] },
  { id: 'build', name: 'Build', owners: ['builder'] },
  { id: 'verify', name: 'Verify', owners: ['builder', 'tester'] },
  { id: 'review', name: 'Review', owners: ['reviewer', 'lead'] },
  { id: 'ship', name: 'Ship', owners: ['lead'] }
]

export function stageProgress(stage) {
  const index = STAGES.findIndex(step => step.id === stage)
  return {
    label: index < 0 ? 'Unknown' : `${STAGES[index].name} ${index + 1}/${STAGES.length}`,
    steps: STAGES.map(({ name }, i) => ({ name, current: i === index, past: i < index }))
  }
}

export function reviewReport(review) {
  if (!review || review.state === 'missing') return null
  if (review.verdict === 'CHANGES' && review.sha) return 'Changes'
  if (review.state === 'current') return 'Passed'
  if (review.state === 'outdated') return 'Outdated'
  return 'Unverified'
}

export function stageFor({ phase, review, tester, testerPending, agents, lastAgents }) {
  const activeTester = (agents ?? lastAgents)?.some(agent => agent.role === 'tester' && ['working', 'needs'].includes(agent.state))
  if ((testerPending || activeTester) && (phase === 'built' || (phase === 'review-pass' && reviewReport(review) === 'Passed'))) return 'verify'
  switch (phase) {
    case 'no plan': return 'intake'
    case 'planned': return 'plan'
    case 'building':
    case 'changes': return 'build'
    case 'built': return tester && tester !== 'PASS' ? 'verify' : 'review'
    case 'review-pass': return reviewReport(review) === 'Passed' ? 'ship' : 'review'
    case 'review-outdated':
    case 'review-unverified': return 'review'
    default: return 'unknown'
  }
}

export function ownerItems(rows) {
  const items = new Map()
  for (const row of rows) {
    const agents = (row.agents ?? []).filter(agent => agent.state === 'needs' || agent.state === 'failed')
    if (row.owner || agents.length) items.set(row.id, { row, agents })
  }
  return [...items.values()]
}

const urgency = ['failed', 'needs', 'working', 'stopped', 'done']
const byName = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })

export function trackerModel(snapshot, scope) {
  const { rows, lastSelected } = snapshot
  const repo = lastSelected?.projectId ? lastSelected : null
  const all = scope === 'all' || !repo
  const needs = ownerItems(rows)
  const waiting = new Set(needs.map(item => item.row.id))
  const groups = new Map()
  let count = 0
  for (const row of rows) {
    if (!all && row.projectId !== repo.projectId) continue
    const open = { workspaceId: row.id }
    const target = { ...open, projectId: row.projectId }
    const roles = new Map()
    for (const agent of row.agents ?? row.lastAgents ?? []) {
      const previous = roles.get(agent.role)
      if (!previous || urgency.indexOf(agent.state) < urgency.indexOf(previous.state)) {
        roles.set(agent.role, { ...agent, focus: agent.terminalId ? { terminalId: agent.terminalId } : open })
      }
    }
    if (!groups.has(row.projectId)) {
      groups.set(row.projectId, { id: row.projectId, name: row.project || 'Unknown repository', rows: [] })
    }
    groups.get(row.projectId).rows.push({
      ...row, roles: [...roles.values()], open, waiting: waiting.has(row.id),
      lastSelected: row.id === lastSelected?.workspaceId,
      plan: row.plan && row.projectId ? { kind: 'plan', ...target } : null,
      layout: row.linked && row.projectId ? { kind: 'layout', ...target } : null
    })
    count++
  }
  return {
    all, repo, count, needs,
    groups: [...groups.values()].sort((a, b) => byName.compare(a.name, b.name) ||
      String(a.id).localeCompare(String(b.id)))
  }
}

export function relativeTime(timestamp, now = Date.now()) {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return ''
  const minutes = Math.floor(Math.max(0, now - timestamp) / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return minutes + ' min ago'
  if (minutes < 1440) return Math.floor(minutes / 60) + ' h ago'
  return Math.floor(minutes / 1440) + ' d ago'
}
