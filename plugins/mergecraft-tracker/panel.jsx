import { atom, Badge, Box, Button, Callout, IconButton, Input, Link, plugin, read, RelativeTime, Row, Separator, set, Stack, Text } from 'orca'
import { countSummary, roleName } from './agents.mjs'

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
  working: { tone: 'accent', variant: 'ghost', icon: 'activity' },
  done: { tone: 'neutral', variant: 'ghost', icon: 'check' },
  stopped: { tone: 'neutral', variant: 'ghost', icon: 'stop' }
}

function sameSelection(a, b) {
  return a && b && a.workspaceId === b.workspaceId && a.projectId === b.projectId
}

async function invoke(kind, selection, values = {}) {
  const fullView = kind === 'openTab'
  if (read(pending) || (!fullView && !sameSelection(selection, read(state).selection))) return
  set(pending, kind)
  try {
    const { workspaceId, projectId } = selection ?? {}
    const target = kind === 'new' ? { projectId } : { workspaceId, projectId }
    const result = fullView ? await plugin.request('tracker.openTab') :
      await plugin.request('tracker.action', { kind, ...target, ...values }, { timeoutMs: 120000 })
    if (kind === 'new' && result.ok) set(draft, null)
    if (fullView && result.ok) set(feedback, null)
    else if (kind !== 'plan' || !result.ok) set(feedback, result)
  } catch {
    set(feedback, { ok: false, message: fullView ? 'Orca could not open the full-width Tracker.' :
      'Orca could not confirm the action. Check the worktree and open terminals before continuing.' })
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
    <Stack gap="xs">
      <Row align="center" justify="between" gap="xs">
        <Text size="xs">
          {all
            ? <Link onPress={() => set(allWorktrees, false)}>Current repository</Link>
            : <Link onPress={() => set(allWorktrees, true)}>All worktrees</Link>}
        </Text>
      </Row>
      <Row justify="between" align="center" gap="xs" wrap>
        <Box direction="row" align="center" gap="xs" minWidth={0} maxWidth="100%">
          <Box shrink minWidth={0}>
            <Text size="md" weight="semibold" truncate>{all ? 'All worktrees' : project || 'Current repository'}</Text>
          </Box>
          <Box shrink={false}><Badge tone="neutral">{String(count)}</Badge></Box>
        </Box>
        <Row gap="xs" wrap align="center">
          <Button size="xs" variant="ghost" icon="open-external" disabled={running}
            onPress={() => invoke('openTab')}>Full view</Button>
          <Button size="xs" variant="ghost" icon="file-text" tooltip="Open plan" disabled={running || !selection?.plan}
            onPress={() => invoke('plan', selection)}>Plan</Button>
          <Button size="xs" variant="ghost" icon="layers" disabled={running || !selection?.linked}
            tooltip={selection && !selection.linked ? 'Requires a linked worktree' : 'Open layout'}
            onPress={() => invoke('layout', selection)}>Layout</Button>
          <Button size="xs" variant="solid" tone="accent" icon="add" disabled={running || !selection}
            tooltip="New worktree"
            onPress={() => set(draft, open ? null : { ...selection, name: '', base: '' })}>New</Button>
        </Row>
      </Row>
    </Stack>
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
        <Button size="xs" variant="solid" disabled={running || !form.name.trim()}
          onPress={() => invoke('new', selection, { name: form.name, base: form.base })}>Create and open layout</Button>
        <Button size="xs" variant="ghost" disabled={running}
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
        set(state, { rows: [], note: 'ASS3M tracker unavailable.' })
      }
    }
  }
  ctx.subscriptions.push(plugin.on('tracker.changed', refresh))
  void refresh()
}

function AgentChip({ agent, workspaceId }) {
  const { terminalId, role, title, state, label } = agent
  const { tone, variant, icon } = chipStyle[state]
  const button = <Button size="xs" variant={variant} tone={tone} icon={icon}
    tooltip={`${title || roleName(role)} · ${terminalId ? 'click to focus' : 'open worktree'}`}
    onPress={() => focusAgent('tracker.focus', terminalId ? { terminalId } : { workspaceId })}>
    {`${roleName(role)} · ${label}`}
  </Button>
  if (state !== 'working') return button
  return <Box radius="sm" border="accent" background="accent">{button}</Box>
}

function AgentsBar({ agents, rows }) {
  if (!agents) return null
  const { next, queued, unavailable, counts } = agents
  if (!countSummary(counts) && !unavailable) return null
  const { needs, failed, working, done, stopped } = counts
  const attention = needs + failed
  const open = read(agentsOpen)
  const summary = countSummary({ working, done, stopped })
  const activeItems = open
    ? ['needs', 'failed', 'working'].flatMap(state => rows.flatMap(row =>
        (row.agents ?? []).filter(agent => agent.state === state).map((agent, index) => ({ row, agent, state, index }))))
    : []
  return <Box padding="xs" paddingX="sm" gap="xs" radius="md"
    border={attention ? 'warning' : true} background={attention ? 'warning' : 'none'}>
    <Row align="center" justify="between" gap="xs" wrap>
      <Box direction="row" align="center" gap="xs" grow minWidth={0} maxWidth="100%">
        <Box shrink={false}>
          <IconButton size="xs" variant="ghost" icon={open ? 'collapse' : 'expand'}
            label={open ? 'Hide agents' : 'Show agents'} onPress={() => set(agentsOpen, !open)} />
        </Box>
        <Box direction="row" align="center" gap="sm" wrap grow minWidth={0}>
          <Text size="sm" weight="medium">{attention ? countSummary({ needs, failed }) : 'No agent needs you'}</Text>
          {summary && <Text size="xs" muted>{summary}</Text>}
          {!open && unavailable && !attention && !summary && <Text size="xs" muted>Status partial</Text>}
        </Box>
      </Box>
      {next && <Box direction="row" align="center" gap="xs" wrap maxWidth="100%" minWidth={0}>
        <Text size="xs" muted>
          {next.state === 'failed' ? 'Failed ' : 'Waiting '}
          <RelativeTime at={next.since} format="duration" />
        </Text>
        <Button size="xs" icon="next" variant="solid" tone={chipStyle[next.state].tone}
          tooltip={`Focus ${roleName(next.role)} · ${next.name} (${queued} in queue)`} onPress={() => focusAgent('tracker.next')}>
          {`Next: ${roleName(next.role)}`}
        </Button>
        <Box grow minWidth={0} maxWidth="100%">
          <Text size="xs" muted truncate>{next.name}</Text>
        </Box>
      </Box>}
    </Row>
    {open && <Separator />}
    {open && activeItems.length > 0 && <Stack gap="xs">
      {activeItems.map(({ row, agent, state, index }) =>
        <Box key={`${row.id}:${state}:${index}`} direction="row" wrap align="center" gap="xs">
          <Box minWidth={136} maxWidth="100%" align="start">
            <AgentChip agent={agent} workspaceId={row.id} />
          </Box>
          <Box grow minWidth={110} maxWidth="100%">
            <Text size="xs" muted truncate>{row.name}</Text>
          </Box>
        </Box>)}
    </Stack>}
    {open && activeItems.length === 0 && !unavailable && <Text size="xs" muted>No active agents.</Text>}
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

function WorktreeRow({ row }) {
  const [label, tone] = phaseBadge[row.phase] ?? [row.label, row.phase === 'changes' ? 'warning' : 'neutral']
  const tester = testerBadge[row.tester]
  const selected = Boolean(row.selected)
  return <Box paddingX="sm" paddingY="xs" radius="md" gap="xs" minWidth={0}
    border={selected ? 'accent' : false} background={selected ? 'accent' : 'none'}>
    <Row align="center" gap="xs" wrap>
      <Box maxWidth="100%" minWidth={0}>
        {selected
          ? <Text weight="semibold" truncate>{row.name}</Text>
          : <Text truncate><Link onPress={() => focusAgent('tracker.focus', { workspaceId: row.id })}>{row.name}</Link></Text>}
      </Box>
      {selected && <Badge tone="accent">Current</Badge>}
      {row.base && <Badge tone="neutral">Base</Badge>}
    </Row>
    <Box direction="row" wrap gap="sm" align="center">
      <Box direction="row" wrap align="center" gap="xs">
        <Text size="xs" muted>Phase</Text>
        <Badge tone={tone}>{label}</Badge>
      </Box>
      {tester && <Box direction="row" wrap align="center" gap="xs">
        <Text size="xs" muted>QA Tester</Text>
        <Badge tone={tester[1]}>{tester[0]}</Badge>
      </Box>}
    </Box>
    {row.agents?.length > 0 && <Row align="center" gap="xs" wrap>
      {row.agents.map((agent, index) =>
        <AgentChip key={agent.terminalId ? 'terminal:' + agent.terminalId : 'workspace:' + index}
          agent={agent} workspaceId={row.id} />)}
    </Row>}
  </Box>
}

function RepositoryRows({ rows, heading }) {
  const items = []
  for (const [index, row] of rows.entries()) {
    if (index > 0 && !rows[index - 1].selected && !row.selected) {
      items.push(<Separator key={`sep:${row.id}`} />)
    }
    items.push(<WorktreeRow key={row.id} row={row} />)
  }
  const list = <Stack gap="xs">{items}</Stack>
  if (!heading) return list
  return <Box padding="xs" gap="xs" border radius="md" background="card" minWidth={0}>
    <Box paddingX="sm" paddingY="xs" minWidth={0}>
      <Text size="sm" weight="semibold" truncate>{heading}</Text>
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
  let empty = 'No ASS3M worktrees in this repository.'
  if (all) empty = 'No local ASS3M worktrees.'
  else if (!projectId) empty = 'Open a repository to see its worktrees.'
  return <Stack gap="sm">
    <TrackerActions selection={selection} all={all} project={project} count={visible.length} />
    <AgentsBar agents={agents} rows={rows} />
    {note && <Text muted>{note}</Text>}
    {!note && !visible.length && <Text muted>{empty}</Text>}
    {visible.length > 0 && (all ? repositoryGroups(visible) : <RepositoryRows rows={visible} />)}
  </Stack>
}
