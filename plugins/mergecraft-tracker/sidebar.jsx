import { atom, Badge, Box, Button, Callout, Heading, plugin, Progress, read, Separator, set, Spinner, Stack, Text } from 'orca'
import { STAGES } from './stages.mjs'

const model = atom({ state: 'loading', name: null })
const actions = atom({})
const opening = atom(false)
const feedback = atom(null)

export function setup(ctx) {
  let latest = 0

  async function refresh() {
    const request = ++latest
    let next
    try {
      next = await plugin.request('tracker.sidebar')
    } catch {
      next = { state: 'failed', name: null }
    }
    if (ctx.signal.aborted || request !== latest) return
    if (JSON.stringify(read(model)) !== JSON.stringify(next)) set(feedback, null)
    set(model, next)
  }

  async function openFullView() {
    if (read(opening)) return
    set(opening, true)
    set(feedback, null)
    let result
    try {
      result = await plugin.request('tracker.openTab')
    } catch {
      result = { ok: false, message: 'Orca could not open Full view.' }
    }
    if (ctx.signal.aborted) return
    set(opening, false)
    set(feedback, result.ok
      ? { message: 'Full view is open. It may be in another window.', tone: 'neutral' }
      : { message: result.message, tone: 'danger' })
  }

  set(actions, { refresh, openFullView })
  ctx.subscriptions.push(plugin.on('sidebar.changed', refresh))
  void refresh()
}

const agentTone = { needs: 'warning', failed: 'danger', done: 'success' }

function Task({ task }) {
  const { ticket, title, stage, phase, owner, next, agents, review, qa } = task
  const waiting = agents?.filter(agent => agent.state === 'needs' || agent.state === 'failed') ?? []
  const progressLabel = stage.position
    ? `${stage.label} ${stage.position}/${STAGES.length} · ${phase}`
    : `${stage.label} · ${phase}`
  return <Stack gap="sm">
    {ticket && <Text size="sm" muted>{ticket}</Text>}
    <Heading level={3}>{title}</Heading>
    {(owner || waiting.length > 0) && <Callout title="Waiting for you" icon="warning" tone="warning">
      <Stack gap="xs">
        {owner && <Text>{next}</Text>}
        {waiting.map((agent, index) => <Text key={index}>{agent.name} {agent.label.toLowerCase()}</Text>)}
        <Text size="sm" muted>Use Full view to open the plan or an agent.</Text>
      </Stack>
    </Callout>}
    <Progress label={progressLabel} value={100 * stage.position / STAGES.length} />
    {!owner && <Text><Text weight="semibold">Next</Text> {next}</Text>}
    <Text weight="semibold">Agents</Text>
    {agents === null ? <Text muted>Agent status unavailable</Text> : agents.length === 0
      ? <Text muted>No agents</Text>
      : agents.map((agent, index) => <Box key={index} direction="row" wrap justify="between" align="center" gap="xs" minWidth={0}>
        <Text>{agent.name}</Text>
        <Badge tone={agentTone[agent.state] ?? 'neutral'}>{agent.label}</Badge>
      </Box>)}
    <Text size="sm" muted>Review: {review ?? 'none'} · QA: {qa ?? 'none'}</Text>
  </Stack>
}

export default function Sidebar() {
  const current = read(model)
  const { refresh, openFullView } = read(actions)
  const notice = read(feedback)
  return <Box padding="sm" minWidth={0} gap="sm">
    <Box direction="row" wrap justify="between" align="center" gap="xs" minWidth={0}>
      <Text weight="semibold">Active in Orca</Text>
      <Button variant="outline" size="sm" disabled={read(opening)} onPress={openFullView}>Full view</Button>
    </Box>
    {current.name && <Text weight="semibold">{current.name}</Text>}
    {current.state === 'task' && <>
      <Text size="sm" muted>{current.repo}</Text>
      {current.branch && <Box minWidth={0}>
        <Text size="sm" muted truncate>⑂ {current.branch}</Text>
      </Box>}
    </>}
    <Text size="sm" muted>Shared by all windows. This window may show another worktree.</Text>
    {notice && <Text tone={notice.tone}>{notice.message}</Text>}
    <Separator />
    {current.state === 'task' && <Task task={current} />}
    {current.state === 'loading' && <Spinner label="Loading task…" />}
    {current.state === 'no-task' && <Text>No ASS3M task found</Text>}
    {current.state === 'tracker' && <Text>Select a worktree to see its task</Text>}
    {current.state === 'unresolved' && <Callout title="Can't show a task" tone="warning">
      <Text>{current.reason}</Text>
    </Callout>}
    {current.state === 'failed' && <Stack gap="xs">
      <Text tone="danger">Couldn't load the task</Text>
      <Button onPress={refresh} size="sm">Try again</Button>
    </Stack>}
  </Box>
}
