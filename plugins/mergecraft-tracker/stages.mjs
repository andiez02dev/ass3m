export const STAGES = [
  { id: 'intake', name: 'Intake', owners: ['lead'] },
  { id: 'plan', name: 'Plan', owners: ['lead'] },
  { id: 'build', name: 'Build', owners: ['builder'] },
  { id: 'verify', name: 'Verify', owners: ['builder', 'tester'] },
  { id: 'review', name: 'Review', owners: ['reviewer', 'lead'] },
  { id: 'ship', name: 'Ship', owners: ['lead'] }
]

export function reviewReport(review) {
  if (!review || review.state === 'missing') return null
  if (review.verdict === 'CHANGES' && review.sha) return 'Changes'
  if (review.state === 'current') return 'Passed'
  if (review.state === 'outdated') return 'Outdated'
  return 'Unverified'
}

export function stageFor({ phase, review, tester }) {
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
