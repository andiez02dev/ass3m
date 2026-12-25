import { repoOrder } from './repos.mjs'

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

function distinctLabel(label, id, peers) {
  const others = peers.filter(peer => peer !== id)
  if (!others.length) return label
  let length = 8
  while (length < id.length && others.some(peer => peer.startsWith(id.slice(0, length)))) length++
  return label + ' · ' + id.slice(0, length)
}

function uniqueLabel(label, id, used) {
  while (used.has(label)) label += ' · ' + id
  used.add(label)
  return label
}

function groupTickets(section) {
  const tickets = new Map()
  for (const row of section.rows) {
    if (!row.ticket || (!row.unavailable && row.binding.branchState !== 'full')) continue
    if (!tickets.has(row.ticket)) tickets.set(row.ticket, [])
    tickets.get(row.ticket).push(row)
  }
  for (const [ticket, rows] of tickets) {
    if (rows.length < 2) continue
    rows.sort((a, b) => repoOrder(a.repo, b.repo) || byName.compare(a.name, b.name) || a.id.localeCompare(b.id))
    const count = new Set(rows.map(row => row.repo.id)).size
    const label = ticket + ' · ' + count + ' repos' + (count < rows.length ? ' · ' + rows.length + ' worktrees' : '')
    const key = section.key + '|' + ticket
    const labels = new Set()
    for (const row of rows) {
      const peers = rows.filter(r => r.repo.name === row.repo.name).map(r => r.repo.id)
      row.repoLabel = distinctLabel(row.repo.name, row.repo.id, peers)
      const siblings = rows.filter(r => r.repo.id === row.repo.id)
      if (siblings.length > 1) {
        const sameName = siblings.filter(r => r.name === row.name).map(r => r.id)
        row.repoLabel += ' · ' + distinctLabel(row.name, row.id, sameName)
      }
      row.repoLabel = uniqueLabel(row.repoLabel, row.id, labels)
      row.bandKey = key
    }
    section.bands.push({ key, label, ticket, rows })
  }
  section.rows = section.rows.filter(row => !row.bandKey)
}

export function bandOf(snapshot, workspaceId) {
  return trackerModel(snapshot, 'all').sections.flatMap(s => s.bands)
    .find(band => band.rows.some(row => row.id === workspaceId))
}

export function trackerModel(snapshot, scope) {
  const { rows, lastSelected } = snapshot
  const repo = lastSelected?.projectId ? lastSelected : null
  const all = scope === 'all' || !repo
  const needs = ownerItems(rows)
  const waiting = new Set(needs.map(item => item.row.id))
  const groups = new Map()
  const sections = new Map()
  let count = 0
  for (const row of rows) {
    const open = { workspaceId: row.id }
    const target = { ...open, projectId: row.projectId }
    const roles = new Map()
    for (const agent of row.agents ?? row.lastAgents ?? []) {
      const previous = roles.get(agent.role)
      if (!previous || urgency.indexOf(agent.state) < urgency.indexOf(previous.state)) {
        roles.set(agent.role, { ...agent, focus: agent.terminalId ? { terminalId: agent.terminalId } : open })
      }
    }
    const item = {
      ...row, roles: [...roles.values()], open, waiting: waiting.has(row.id),
      ticket: row.binding?.ticket ?? null, lastSelected: row.id === lastSelected?.workspaceId,
      plan: row.plan && row.projectId ? { kind: 'plan', ...target } : null,
      layout: row.linked && row.projectId ? { kind: 'layout', ...target } : null
    }
    add(item)
    if (!all && row.projectId !== repo.projectId) continue
    if (!groups.has(row.projectId)) {
      groups.set(row.projectId, { id: row.projectId, name: row.project || 'Unknown repository', rows: [] })
    }
    groups.get(row.projectId).rows.push(item)
    count++
  }
  for (const entry of snapshot.unavailable ?? []) {
    add({ ...entry, id: entry.workspaceId, projectId: entry.repo.id, unavailable: true })
  }
  function add(row) {
    const key = row.repo?.groupKey ?? (row.projectId ? 'repo:' + row.projectId : 'workspace:' + row.id)
    const label = row.repo?.sectionLabel ?? (row.projectId ?
      (row.project || row.repo?.name || row.projectId) + ' · group unverified' : row.name + ' · repo unknown')
    if (!sections.has(key)) sections.set(key, { key, label, count: 0, rows: [], bands: [], waits: [], unavailable: [] })
    const section = sections.get(key)
    row.sectionKey = key
    row.repoLabel = row.repo?.name || row.project || 'Unknown repository'
    section.rows.push(row)
    if (row.unavailable) section.unavailable.push(row)
    else section.count++
  }
  const labels = new Map()
  const idOf = key => key.slice(key.indexOf(':') + 1)
  for (const { key, label } of sections.values()) {
    if (!labels.has(label)) labels.set(label, [])
    labels.get(label).push(idOf(key))
  }
  const active = new Map(needs.map(item => [item.row.id, item]))
  const inert = []
  const used = new Set()
  for (const section of sections.values()) {
    const id = idOf(section.key)
    const label = distinctLabel(section.label, id, labels.get(section.label))
    section.label = uniqueLabel(label, id, used)
    const members = section.rows
    groupTickets(section)
    for (const row of members) {
      const path = [section.label, row.ticket ?? row.name, row.repoLabel]
      const item = active.get(row.id)
      const held = row.heldNext?.split(' — ', 1)[0] === 'Owner'
      if (item) {
        const agent = item.agents.find(a => a.state === 'failed') ?? item.agents[0]
        item.path = path
        item.target = !row.owner && agent?.terminalId ? { terminalId: agent.terminalId } : { workspaceId: row.id }
        if (held) item.held = row.next
        section.waits.push(item)
      } else if (row.unavailable && row.wait) {
        inert.push({ kind: 'unavailable', workspaceId: row.id, path, text: row.wait, branch: row.branch,
          seenAt: row.seenAt, since: row.since })
      } else if (held) {
        inert.push({ kind: 'held', workspaceId: row.id, path, text: row.heldNext,
          planBranch: row.binding.planBranch, reason: row.binding.reason })
      }
    }
  }
  return {
    all, repo, count, needs, inert, sections: all ? [...sections.values()].sort((a, b) => byName.compare(a.label, b.label)) : [],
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
