import { atom, Badge, Box, Button, Callout, Heading, IconButton, Input, Link, plugin, read, RelativeTime, Row, Separator, set, Stack, Text } from 'orca'
import { countSummary } from './agents.mjs'

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })
const state = atom({ rows: [], note: 'Loading worktrees…' })

const allWorktrees = atom(false)
const draft = atom(null)
const pending = atom('')
const feedback = atom(null)
const agentsOpen = atom(false)
const chipStyle = {
  needs: { tone: 'warning', variant: 'solid', icon: 'bell' },
  failed: { tone: 'danger', variant: 'solid', icon: 'error' },
  working: { tone: 'accent', variant: 'outline', icon: 'activity' },
  done: { tone: 'neutral', variant: 'ghost', icon: 'check' },
  stopped: { tone: 'neutral', variant: 'ghost', icon: 'stop' }
}

function sameSelection(a, b) {
  return a && b && a.workspaceId === b.workspaceId && a.projectId === b.projectId
}

async function invoke(kind, selection, values = {}) {
  if (read(pending) || !sameSelection(selection, read(state).selection)) return
  set(pending, kind)
  try {
    const { workspaceId, projectId } = selection
    const result = await plugin.request('tracker.action', { kind, workspaceId, projectId, ...values }, { timeoutMs: 120000 })
    if (kind === 'new' && result.ok) set(draft, null)
    if (kind !== 'plan' || !result.ok) set(feedback, result)
  } catch {
    set(feedback, { ok: false, message: 'Orca could not confirm the action. Check the worktree and open terminals before continuing.' })
  } finally {
    set(pending, '')
  }
}

async function focusAgent(method, input) {
  try {
    const result = await plugin.request(method, input)
    set(feedback, result.ok ? null : result)
  } catch {
    set(feedback, { ok: false, message: 'Orca could not focus that agent.' })
  }
}

function TrackerActions({ selection, all, project, count }) {
  const form = read(draft)
  const open = sameSelection(form, selection)
  const running = Boolean(read(pending))
  const result = running ? { ok: true, message: 'Running Tracker action…' } : read(feedback)
  return <Stack gap="xs">
    <Row justify="between" wrap align="center" gap="xs">
      <Row gap="xs" align="center" wrap>
        {!all && <Link onPress={() => set(allWorktrees, true)}>All worktrees</Link>}
        {!all && <Text muted>/</Text>}
        <Heading>{all ? 'All worktrees' : project || 'Current repository'}</Heading>
        <Badge tone="neutral">{String(count)}</Badge>
        {all && <Link onPress={() => set(allWorktrees, false)}>Current repository</Link>}
      </Row>
      <Row gap="xs" wrap>
        <Button size="xs" variant="ghost" icon="file-text" tooltip="Open plan" disabled={running || !selection?.plan}
          onPress={() => invoke('plan', selection)}>Plan</Button>
        <Button size="xs" variant="ghost" icon="layers" disabled={running || !selection?.linked}
          tooltip={selection && !selection.linked ? 'Requires a linked worktree' : 'Open layout'}
          onPress={() => invoke('layout', selection)}>Layout</Button>
        <Button size="xs" variant="solid" tone="accent" icon="add" disabled={running || !selection}
          onPress={() => set(draft, open ? null : { ...selection, name: '', base: '' })}>New worktree</Button>
      </Row>
    </Row>
    {result && <Callout tone={result.tone || (result.ok ? 'neutral' : 'danger')}>
      <Text size="xs">{result.message}</Text>
    </Callout>}
    {!selection && <Text size="xs" muted>Select a local Git worktree to use Tracker actions.</Text>}
    {selection && !selection.plan && <Text size="xs" muted>Plan unavailable.</Text>}
    {open && <Box padding="sm" gap="sm" border radius="md" background="muted">
      <Text size="xs">{selection.project || 'Current repository'}</Text>
      <Input label="Task name" value={form.name} disabled={running}
        onChange={name => set(draft, { ...read(draft), name })} />
      <Input label="Base branch (optional)" value={form.base} disabled={running}
        onChange={base => set(draft, { ...read(draft), base })} />
      <Row gap="xs" wrap>
        <Button size="sm" variant="solid" disabled={running || !form.name.trim()}
          onPress={() => invoke('new', selection, { name: form.name, base: form.base })}>Create and open layout</Button>
        <Button size="sm" variant="ghost" disabled={running}
          onPress={() => set(draft, null)}>Cancel</Button>
      </Row>
    </Box>}
  </Stack>
}

export function setup(ctx) {
  let latest = 0
  async function refresh() {
    const request = ++latest
    try {
      const result = await plugin.request('tracker.get')
      if (request === latest) {
        if (!sameSelection(read(state).selection, result.selection)) set(draft, null)
        set(state, result)
      }
    } catch {
      if (request === latest) {
        set(draft, null)
        set(state, { rows: [], note: 'Mergecraft tracker unavailable.' })
      }
    }
  }
  ctx.subscriptions.push(plugin.on('tracker.changed', refresh))
  void refresh()
}

function AgentChip({ agent, workspaceId }) {
  const { terminalId, role, title, state, label } = agent
  const { tone, variant, icon } = chipStyle[state]
  return <Button size="xs" variant={variant} tone={tone} icon={icon}
    tooltip={`${title || role} · ${terminalId ? 'click to focus' : 'open worktree'}`}
    onPress={() => focusAgent('tracker.focus', terminalId ? { terminalId } : { workspaceId })}>
    {`${role} · ${label}`}
  </Button>
}

function AgentsBar({ agents, rows }) {
  if (!agents) return null
  const { next, queued, unavailable, counts } = agents
  if (!countSummary(counts) && !unavailable) return null
  const { needs, failed, working, done, stopped } = counts
  const attention = needs + failed
  const open = read(agentsOpen)
  const summary = countSummary({ working, done, stopped })
  const finished = countSummary({ done, stopped })
  return <Box padding="xs" paddingX="sm" gap="xs" radius="md"
    border={attention ? 'warning' : true} background={attention ? 'warning' : 'none'}>
    <Row align="center" gap="xs" wrap>
      <IconButton size="xs" variant="ghost" icon={open ? 'collapse' : 'expand'}
        label={open ? 'Hide agents' : 'Show agents'} onPress={() => set(agentsOpen, !open)} />
      <Text size="sm" weight="medium">{attention ? countSummary({ needs, failed }) : 'No agent needs you'}</Text>
      {summary && <Text size="xs" muted>{summary}</Text>}
      <Box grow />
      {next && <Text size="xs" muted>
        {next.state === 'failed' ? 'Failed ' : 'Waiting '}
        <RelativeTime at={next.since} format="duration" />
      </Text>}
      {next && <Button size="sm" icon="next" variant="solid" tone={chipStyle[next.state].tone}
        tooltip={`Focus the next agent (${queued} in queue)`} onPress={() => focusAgent('tracker.next')}>
        {`Next: ${next.role} · ${next.name}`}
      </Button>}
    </Row>
    {open && ['needs', 'failed', 'working'].flatMap(state => rows.flatMap(row =>
      (row.agents ?? []).filter(agent => agent.state === state).map((agent, index) =>
        <Row key={`${row.id}:${state}:${index}`} align="center" gap="xs">
          <AgentChip agent={agent} workspaceId={row.id} />
          <Text size="xs" muted>{row.name}</Text>
        </Row>)))}
    {open && finished && <Text size="xs" muted>{finished}</Text>}
    {open && unavailable && <Text size="xs" muted>Some agent status is unavailable.</Text>}
  </Box>
}

const phaseBadge = {
  'review-pass': ['Passed', 'success'],
  'review-outdated': ['Outdated', 'neutral'],
  'review-unverified': ['Unverified', 'neutral']
}
const testerBadge = {
  PASS: ['Pass', 'success'],
  FAIL: ['Fail', 'danger'],
  BLOCKED: ['Blocked', 'warning'],
  'PASS (outdated)': ['Pass (outdated)', 'neutral'],
  'FAIL (outdated)': ['Fail (outdated)', 'danger'],
  'BLOCKED (outdated)': ['Blocked (outdated)', 'warning'],
  unverified: ['Unverified', 'neutral']
}

function WorktreeColumns({ selected, children, phase, tester }) {
  return <Box direction="row" gap="sm" align="stretch" paddingY="xs" radius="sm"
    background={selected ? 'muted' : 'none'}>
    <Box width={3} shrink={false} radius="full" background={selected ? 'accent' : 'none'} />
    <Box direction="row" wrap gap="sm" align="center" grow>
      <Box grow minWidth={160} gap="xs">{children}</Box>
      <Box direction="row" gap="sm" shrink={false} align="center">
        <Box width={120} align="start">{phase}</Box>
        <Box width={112} align="start">{tester}</Box>
      </Box>
    </Box>
  </Box>
}

function worktreeRow(row) {
  const [label, tone] = phaseBadge[row.phase] ?? [row.label, row.phase === 'changes' ? 'warning' : 'neutral']
  const tester = testerBadge[row.tester]
  return <WorktreeColumns key={row.id} selected={row.selected} phase={<Badge tone={tone}>{label}</Badge>}
    tester={tester ? <Badge tone={tester[1]}>{tester[0]}</Badge> : <Text size="xs" muted>—</Text>}>
    <Row align="center" gap="xs" wrap>
      {row.selected ? <Text weight="semibold" truncate>{row.name}</Text> :
        <Link onPress={() => focusAgent('tracker.focus', { workspaceId: row.id })}>{row.name}</Link>}
      {row.selected && <Badge tone="accent">Current</Badge>}
      {row.base && <Badge tone="neutral">Base</Badge>}
    </Row>
    {row.agents?.length > 0 && <Row gap="xs" wrap>
      {row.agents.map((agent, index) =>
        <AgentChip key={agent.terminalId ? 'terminal:' + agent.terminalId : 'workspace:' + index}
          agent={agent} workspaceId={row.id} />)}
    </Row>}
  </WorktreeColumns>
}

function RepositoryRows({ rows, heading }) {
  const list = <Stack gap="xs">
    <WorktreeColumns phase={<Text size="xs" muted>Phase</Text>} tester={<Text size="xs" muted>Tester</Text>}>
      <Text size="xs" muted>Worktree</Text>
    </WorktreeColumns>
    {rows.map(worktreeRow)}
  </Stack>
  if (!heading) return list
  return <Box padding="xs" border radius="md" background="muted">
    <Box paddingX="sm" paddingY="xs">
      <Heading level={2}><Text weight="semibold">{heading}</Text></Heading>
    </Box>
    <Separator />
    {list}
  </Box>
}

function repositoryGroups(rows) {
  const byId = new Map()
  for (const row of rows) {
    if (!byId.has(row.projectId)) byId.set(row.projectId, { id: row.projectId, rows: [] })
    const group = byId.get(row.projectId)
    group.name ||= row.project
    group.rows.push(row)
  }
  const groups = [...byId.values()]
  for (const group of groups) {
    const duplicate = groups.some(other => other !== group && other.name === group.name)
    let heading = group.name || 'Unknown repository'
    if (group.id && (!group.name || duplicate)) heading = (group.name || 'Repository') + ' · ' + group.id
    group.heading = heading
  }
  groups.sort((a, b) => collator.compare(a.heading, b.heading) ||
    ((a.id ?? '') < (b.id ?? '') ? -1 : (a.id ?? '') > (b.id ?? '') ? 1 : 0))
  return <Stack gap="md">{groups.map(group =>
    <RepositoryRows key={group.id ?? ''} rows={group.rows} heading={group.heading} />
  )}</Stack>
}

export default function Panel() {
  const { rows, projectId, project, note, selection, agents } = read(state)
  const all = read(allWorktrees)
  const visible = all ? rows : rows.filter(row => projectId && row.projectId === projectId)
  let empty = 'No Mergecraft worktrees in this repository.'
  if (all) empty = 'No local Mergecraft worktrees.'
  else if (!projectId) empty = 'Open a repository to see its worktrees.'
  return <Stack gap="sm">
    <TrackerActions selection={selection} all={all} project={project} count={visible.length} />
    <AgentsBar agents={agents} rows={rows} />
    {note && <Text muted>{note}</Text>}
    {!note && !visible.length && <Text muted>{empty}</Text>}
    {visible.length > 0 && (all ? repositoryGroups(visible) : <RepositoryRows rows={visible} />)}
  </Stack>
}
