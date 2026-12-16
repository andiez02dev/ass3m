import { atom, Badge, Box, Button, Heading, List, ListItem, plugin, read, Row, Separator, set, Stack, Text } from 'orca'

const state = atom({ rows: [], note: 'Loading worktrees…' })

const allWorktrees = atom(false)

export function setup(ctx) {
  let latest = 0
  async function refresh() {
    const request = ++latest
    try {
      const result = await plugin.request('tracker.get')
      if (request === latest) set(state, result)
    } catch {
      if (request === latest) set(state, { rows: [], note: 'Mergecraft tracker unavailable.' })
    }
  }
  ctx.subscriptions.push(plugin.on('tracker.changed', refresh))
  void refresh()
}

function worktreeRow(row) {
  const tone = { 'review-pass': 'success', changes: 'warning' }[row.phase] || 'neutral'
  const role = row.selected ? 'Current' : row.base ? 'Base' : null
  return <ListItem key={row.id} current={row.selected}>
    <Row align="center" gap="xs">
      <Box grow>
        {role && <Text size="xs" weight="medium">{role}</Text>}
        <Text weight={row.selected ? 'semibold' : 'regular'}>{row.name}</Text>
      </Box>
      <Box shrink={false}><Badge tone={tone}>{row.label}</Badge></Box>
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
  const { rows, projectId, project, note } = read(state)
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
    {note && <Text muted>{note}</Text>}
    {!note && !visible.length && <Text muted>{empty}</Text>}
    {visible.length > 0 && (all ? repositoryGroups(visible, projectId) : <RepositoryRows rows={visible} />)}
  </Stack>
}
