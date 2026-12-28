import { paneRole, roleName } from './agents.mjs'
import { planFacts } from './flow.mjs'
import { ownerItems, reviewReport, STAGES } from './stages.mjs'

const reviewName = /^review(?:-r[1-9][0-9]*)?\.md$/
const testerName = /^test-report-[1-9][0-9]*\.md$/
const requestName = /^[a-z]+-request(?:-[a-z0-9]+)?\.md$/
const roles = ['lead', 'builder', 'tester', 'reviewer']
const urgency = ['failed', 'needs', 'working', 'stopped', 'done']
const timestamp = value => Number.isFinite(value) ? value : null
const countLabel = (count, single, plural = single + 's') => count + ' ' + (count === 1 ? single : plural)

export function taskFileName(name) {
  return typeof name === 'string' && (['plan.md', 'plan-check.md', 'pr.md'].includes(name) ||
    reviewName.test(name) || testerName.test(name) || requestName.test(name))
}

export function ticketHeader(band, workspaceId) {
  if (!band) return null
  return {
    ticket: band.ticket, label: band.label,
    sharedLead: { state: 'unverified',
      text: 'Not verified — Orca records no Lead scope across worktrees. Each tab shows its repo’s own Lead.' },
    tabs: band.rows.map(row => ({ workspaceId: row.id, label: row.repoLabel, branch: row.branch,
      waiting: Boolean(row.waiting), unavailable: Boolean(row.unavailable), selected: row.id === workspaceId }))
  }
}

export function taskModel(row, { band, plan = '', files = [], git = {}, events = [] } = {}) {
  const facts = planFacts(plan.split(/^## /m, 1)[0])
  const { binding } = row
  const limited = row.limited === 'not-root'
  const held = binding?.state === 'held'
  const ticket = binding ? binding.ticket : facts.ticket
  const intake = [['Ticket', binding?.planTicket && !ticket ? binding.planTicket + ' (plan)' : ticket], ['Worktree', row.name]]
  if (held) intake.push(['Plan branch', binding.planBranch])
  if (binding?.branchState === 'absent') intake.push(['Branch', 'not recorded in plan'])
  if (binding?.branchState === 'short') intake.push(['Plan branch', binding.planBranch + ' (short ref)'])
  const heldWait = held && row.heldNext?.split(' — ', 1)[0] === 'Owner'
    ? { text: row.heldNext, reason: binding.reason, source: 'plan.md · Next: Owner (read-only)' } : null
  const section = name => plan.match(new RegExp('^## ' + name + '[ \\t]*\\r?\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))', 'm'))?.[1] ?? ''
  const acceptance = [...section('Acceptance').matchAll(/^\|[ \t]*A[1-9][0-9]*\b[^|\n]*\|([^|\n]*)\|/gm)]
  const passed = acceptance.filter(([, cell]) => /^\s*PASS\b/.test(cell)).length
  const buildLog = section('Build log')
  const entries = buildLog.split(/^### /m).slice(1)
  const checks = entry => [...entry.matchAll(/^(?:- )?`?([a-f0-9]{40}|[a-f0-9]{64})`?\s+→[^\n]+→ exit \d+\b/gm)]
  const buildCount = entries.length || checks(buildLog).length
  const lastChecked = checks(entries.at(-1) ?? buildLog).at(-1)?.[1]
  const flow = files.map(({ name, at }) => ({ name: name ?? null, at: timestamp(at) }))
  const records = flow.filter(file => taskFileName(file.name))
  const byName = name => records.find(file => file.name === name)
  const reports = pattern => records.filter(file => pattern.test(file.name))
    .sort((a, b) => b.name.length - a.name.length || b.name.localeCompare(a.name))
  const reviews = reports(reviewName)
  const tests = reports(testerName)
  const planFile = byName('plan.md')
  const checkFile = byName('plan-check.md')
  const prFile = byName('pr.md')
  const report = row.review
  const result = reviewReport(report) ?? 'Unverified'
  const reviewed = report?.sha?.slice(0, 7)
  const head = git.head?.slice(0, 7)
  const reason = {
    Passed: 'PASS covers ' + reviewed + (head ? ', the current HEAD.' : '.'),
    Outdated: 'PASS covers ' + reviewed + '.' + (head ? ' HEAD is now ' + head + ', which has not been reviewed.' : ''),
    Changes: 'The review of ' + reviewed + ' asks for changes.' +
      (head && git.head !== report?.sha ? ' HEAD is now ' + head + '.' : '')
  }[result] ?? report?.reason ?? 'No review report found.'
  const reportName = report?.file
  const reviewFile = reportName && reportName === reviews[0]?.name && (report.verdict || report.sha) ? reportName : null
  const reviewedFacts = report?.sha ? [['Reviewed SHA', report.sha]] : [['Last reviewed', facts.lastReviewedSha]]
  if (report?.sha && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(facts.lastReviewedSha) &&
      facts.lastReviewedSha.toLowerCase() !== report.sha) {
    reviewedFacts.push(['Last reviewed (plan)', facts.lastReviewedSha])
  }
  const changed = file => file && { name: file.name + ' changed', at: file.at }

  const focusFor = terminalId => terminalId ? { terminalId } : row.id ? { workspaceId: row.id } : null
  const waitingAgents = ownerItems([row])[0]?.agents ?? []
  const waits = waitingAgents.map(agent => {
    const name = roleName(agent.role)
    return { name, text: name + ' · ' + agent.label, source: 'Orca agent status', since: timestamp(agent.since),
      focus: focusFor(agent.terminalId), sessionId: agent.sessionId ?? null }
  })
  if (row.owner) waits.unshift({ text: row.next?.split(' — ').slice(1).join(' — ') || 'Owner',
    source: 'plan.md · Next: Owner', file: planFile?.name ?? null })

  const planSummary = [acceptance.length ? countLabel(acceptance.length, 'acceptance row') : '', checkFile && 'Plan check present']
    .filter(Boolean).join(' · ')
  const commitCount = Number.isFinite(git.commitCount) ? git.commitCount : null
  const dispatches = facts.dispatch?.match(/\bctx_[a-z0-9]+\b/g) ?? []
  const earlier = dispatches.length - 1
  const dispatchSummary = dispatches.length
    ? 'Dispatch ' + dispatches.at(-1) + (earlier ? ' +' + earlier + ' earlier' : '')
    : ''
  const buildSummary = [commitCount !== null ? countLabel(commitCount, 'commit') + ' since base' : '',
    dispatchSummary].filter(Boolean).join(' · ')
  const logSummary = buildCount ? countLabel(buildCount, 'build log entry', 'build log entries') +
    (lastChecked && git.head ? (lastChecked === git.head ? ' · last on HEAD' : ' · last on another commit') : '') : null
  const qaSummary = tests[0] ? tests[0].name + ' · ' + (row.tester || 'Unverified') : null
  const reviewSummary = reportName ? reportName + ' · ' + result : null
  const upstream = git.upstream && git.head ? (git.upstream === git.head ? 'Matches HEAD' : 'Differs from HEAD') : null

  const stages = {
    intake: { summary: planFile ? [ticket && 'Ticket ' + ticket, 'Plan present'].filter(Boolean).join(' · ') : 'No plan yet',
      facts: intake, records: [planFile], last: changed(planFile) },
    plan: { summary: planSummary, facts: [['Status', row.label], ['Acceptance rows', acceptance.length || null],
      ['Plan check', checkFile?.name]], records: [planFile, checkFile], last: changed(checkFile ?? planFile) },
    build: { summary: buildSummary, facts: [['Commits since base', commitCount], ['Builder dispatch', facts.dispatch],
      ['Round', facts.round]], records: reports(/^builder-/),
      last: git.commits?.[0] && { name: git.commits[0].sha.slice(0, 7) + ' ' + git.commits[0].subject, at: timestamp(git.commits[0].at) } },
    verify: { summary: [logSummary, qaSummary].filter(Boolean).join(' · '),
      facts: [['Build log', logSummary], ['Acceptance', acceptance.length ? passed + ' of ' + acceptance.length + ' PASS' : null],
        ['QA report', qaSummary]], records: [planFile, ...tests, ...reports(/^tester-/)],
      progress: acceptance.length ? { passed, total: acceptance.length } : null, last: changed(tests[0] ?? planFile) },
    review: { summary: reviewSummary, facts: [['Latest report', reportName], ['Review type', report?.type ?? null],
      ['Verdict in report', report?.verdict], ['Reviewed SHA', report?.sha]],
      records: [...reviews, ...reports(/^reviewer-/)], last: changed(reviews[0]) },
    ship: { summary: [prFile && 'PR draft present', upstream && 'Upstream ' + upstream.toLowerCase()]
      .filter(Boolean).join(' · '), facts: [['PR draft', prFile?.name], ['Upstream', upstream]],
      records: [prFile], last: changed(prFile) }
  }
  for (const stage of STAGES) {
    if (limited) {
      stages[stage.id] = { summary: 'Not available for a nested path', records: [], facts: [], last: null }
      continue
    }
    const detail = stages[stage.id]
    detail.summary ||= 'No record yet'
    detail.facts = detail.facts.map(([label, value]) => [label, value ?? null])
    detail.last ??= null
    detail.records = detail.records.filter(Boolean)
  }

  const lastRecord = { lead: checkFile, builder: buildCount && planFile, tester: tests[0], reviewer: reviews[0] }
  const available = (row.agents ?? row.lastAgents ?? []).map(agent => ({
    role: agent.role ?? null, title: agent.title ?? null, cli: agent.cli ?? null,
    ...(agent.task ? { task: agent.task } : {}),
    state: agent.state ?? null, label: agent.label ?? null, since: timestamp(agent.since),
    terminalId: row.agents ? agent.terminalId ?? null : null, sessionId: agent.sessionId ?? null,
    focus: row.agents ? focusFor(agent.terminalId) : null
  }))
  const primary = roles.map(role => {
    const agent = available.filter(agent => paneRole(agent.title, null, agent.task) === role)
      .sort((a, b) => urgency.indexOf(a.state) - urgency.indexOf(b.state))[0]
    if (agent) return agent
    return { role, state: 'off', label: row.agents === null ? 'Status unavailable' : 'Not open', focus: null,
      record: lastRecord[role]?.name ?? null }
  })
  return {
    ticketHeader: ticketHeader(band, row.id),
    workspaceId: row.id ?? null, projectId: row.projectId ?? null, title: row.title ?? row.name ?? null,
    worktree: row.name ?? null, stage: row.stage ?? null, label: row.label ?? null,
    plan: row.plan ?? null, linked: row.linked ?? null, ticket, round: facts.round, heldWait, limited,
    owner: Boolean(row.owner), next: row.next ?? null, head: { sha: git.head ?? null, dirty: git.dirty ?? null },
    notice: limited ? 'This workspace is inside another checkout. ASS3M records are read only at a worktree root.' : null,
    warning: binding?.branchState === 'absent' && !held && binding.ticketState !== 'invalid' ? null : binding?.reason ?? null,
    facts: [
      ['Repo', row.repo?.name || row.project || 'Unknown repository'], ['Repo ID', row.projectId || 'Unknown'],
      ['Repo identity', row.repo?.identity || 'Not available'], ['Worktree', row.name ?? null], ['Workspace ID', row.id ?? null],
      ...limited ? [] : [
      ['Branch', row.branch ?? null],
      ['HEAD SHA', git.head ?? null],
      ['Base', [facts.baseBranch, facts.baseSha].filter(Boolean).join(' @ ') || null],
      ...reviewedFacts, ['Plan changed', planFile?.at ?? null]]
    ],
    waits, agentStatusUnavailable: row.agents === null,
    roles: primary,
    otherAgents: available.filter(agent => !primary.includes(agent)),
    stages, review: { result, reason, file: reviewFile },
    activity: [
      ...events.map(({ source, at, name, text, key }) => ({ key: key ?? null, source: source ?? null, at: timestamp(at),
        name: name ?? 'Unknown agent', text: text ?? null })),
      ...flow.map(file => ({ source: '.flow', at: file.at, name: file.name, text: 'changed' })),
      ...(git.commits ?? []).map(commit => ({ source: 'Git', at: timestamp(commit.at), name: commit.sha.slice(0, 7), text: commit.subject ?? null }))
    ].sort((a, b) => b.at - a.at)
  }
}
