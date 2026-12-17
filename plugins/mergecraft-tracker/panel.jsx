import { atom, Badge, Box, Button, Callout, Heading, Input, List, ListItem, plugin, read, RelativeTime, Row, Separator, set, Stack, Text } from 'orca'
import { countSummary } from './agents.mjs'

const state = atom({ rows: [], note: 'Loading worktrees…' })

const allWorktrees = atom(false)
const draft = atom(null)
const pending = atom('')
const feedback = atom(null)
const agentTone = { needs: 'warning', failed: 'danger', working: 'accent', done: 'success', stopped: 'neutral' }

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

function TrackerActions({ selection }) {
  const form = read(draft)
  const open = sameSelection(form, selection)
  const running = Boolean(read(pending))
  const result = running ? { ok: true, message: 'Running Tracker action…' } : read(feedback)
  return <Stack gap="xs">
    <Row gap="xs" wrap>
      <Button size="xs" disabled={running || !selection}
        onPress={() => set(draft, open ? null : { ...selection, name: '', base: '' })}>New worktree</Button>
      <Button size="xs" disabled={running || !selection?.linked}
        tooltip={selection && !selection.linked ? 'Requires a linked worktree' : undefined}
        onPress={() => invoke('layout', selection)}>Open layout</Button>
      <Button size="xs" disabled={running || !selection?.plan}
        onPress={() => invoke('plan', selection)}>Open plan</Button>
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

function AgentsStrip({ agents }) {
  if (!agents) return null
  const { next, queued, unavailable } = agents
  const summary = countSummary(agents.counts)
  if (!summary && !unavailable) return null
  return <Box padding="sm" gap="xs" border radius="md">
    <Heading level={2}>Agents</Heading>
    <Row gap="xs" align="center" wrap>
      <Button size="sm" icon="next" variant="solid" tone={next ? agentTone[next.state] : 'neutral'}
        disabled={!next} tooltip={next ? `Focus the next agent (${queued} in queue)` : undefined}
        onPress={() => focusAgent('tracker.next')}>
        {next ? `Next: ${next.role} · ${next.name}` : 'No agent needs you'}
      </Button>
      {next && <Text size="xs" muted>
        {next.state === 'failed' ? 'Failed ' : 'Waiting '}
        <RelativeTime at={next.since} format="duration" />
      </Text>}
    </Row>
    {summary && <Text size="xs" muted>{summary}</Text>}
    {unavailable && <Text size="xs" muted>Some agent status is unavailable.</Text>}
  </Box>
}

function worktreeRow(row) {
  const tone = { 'review-pass': 'success', changes: 'warning' }[row.phase] || 'neutral'
  const testerTone = { PASS: 'success', FAIL: 'danger', BLOCKED: 'warning' }[row.tester] || 'neutral'
  const role = row.selected ? 'Current' : row.base ? 'Base' : null
  return <ListItem key={row.id} current={row.selected}>
    <Row align="center" gap="xs" wrap>
      <Box grow>
        {role && <Text size="xs" weight="medium">{role}</Text>}
        <Text weight={row.selected ? 'semibold' : 'regular'}>{row.name}</Text>
        {row.agents?.length > 0 && <Row gap="xs" wrap>
          {row.agents.map(({ terminalId, role, title, state, label }, index) =>
            <Button key={terminalId ? 'terminal:' + terminalId : 'workspace:' + index}
              size="xs" variant="outline" tone={agentTone[state]}
              tooltip={`${title || role} · ${terminalId ? 'click to focus' : 'open worktree'}`}
              onPress={() => focusAgent('tracker.focus', terminalId ? { terminalId } : { workspaceId: row.id })}>
              {`${role} · ${label}`}
            </Button>)}
        </Row>}
      </Box>
      <Box shrink={false}><Badge tone={tone}>{row.label}</Badge></Box>
      {row.tester && <Badge tone={testerTone}>{'Tester ' + row.tester}</Badge>}
    </Row>
  </ListItem>
}

function RepositoryRows({ rows, heading }) {
  const current = rows.find(row => row.selected)
  const base = current && rows.find(row => row.base && row !== current)
  const otherRows = rows.filter(row => row !== current && row !== base)
  const pair = current ? [current, ...(base ? [base] : [])] : []
  if (heading) return <Box padding="xs" border radius="md" background="muted">
    <Box paddingX="sm" paddingY="xs">
      <Heading level={2}><Text weight="semibold">{heading}</Text></Heading>
    </Box>
    <Separator />
    <List>{[...pair, ...otherRows].map(worktreeRow)}</List>
  </Box>
  return <Stack gap="xs">
    {current && <Box padding="xs" border radius="md" background="muted">
      <List>{pair.map(worktreeRow)}</List>
    </Box>}
    {otherRows.length > 0 && <List>{otherRows.map(worktreeRow)}</List>}
  </Stack>
}

function repositoryGroups(rows, currentId) {
  const byId = new Map()
  for (const row of rows) {
    if (!byId.has(row.projectId)) byId.set(row.projectId, { id: row.projectId, rows: [] })
    const group = byId.get(row.projectId)
    group.name ||= row.project
    group.rows.push(row)
  }
  const groups = [...byId.values()]
  if (currentId) groups.sort((a, b) => Number(b.id === currentId) - Number(a.id === currentId))
  return <Stack gap="md">{groups.map(group => {
    const duplicate = groups.some(other => other !== group && other.name === group.name)
    let heading = group.name || 'Unknown repository'
    if (group.id && (!group.name || duplicate)) heading = (group.name || 'Repository') + ' · ' + group.id
    return <RepositoryRows key={group.id ?? ''} rows={group.rows} heading={heading} />
  })}</Stack>
}

export default function Panel() {
  const { rows, projectId, project, note, selection, agents } = read(state)
  const all = read(allWorktrees)
  const visible = all ? rows : rows.filter(row => projectId && row.projectId === projectId)
  let empty = 'No Mergecraft worktrees in this repository.'
  if (all) empty = 'No local Mergecraft worktrees.'
  else if (!projectId) empty = 'Open a repository to see its worktrees.'
  return <Stack gap="sm">
    <Row justify="between" wrap>
      <Heading>{all ? 'All worktrees' : project || 'Current repository'}</Heading>
      <Button size="sm" variant="ghost" onPress={() => set(allWorktrees, !all)}>
        {all ? 'Current repository' : 'All worktrees'}
      </Button>
    </Row>
    <TrackerActions selection={selection} />
    <AgentsStrip agents={agents} />
    {note && <Text muted>{note}</Text>}
    {!note && !visible.length && <Text muted>{empty}</Text>}
    {visible.length > 0 && (all ? repositoryGroups(visible, projectId) : <RepositoryRows rows={visible} />)}
  </Stack>
}
