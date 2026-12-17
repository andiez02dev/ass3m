import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'

test('agent chips and Next focus panes and report unavailable status', async () => {
  const row = { id: 'a', projectId: 'one', name: 'First task', phase: 'built', label: 'Built', agents: [] }
  const allCounts = { needs: 1, failed: 1, working: 1, done: 1, stopped: 1 }
  const noCounts = { needs: 0, failed: 0, working: 0, done: 0, stopped: 0 }
  const next = { role: 'reviewer', name: 'Second task', state: 'failed', since: Date.now() - 60000 }
  let agents = { counts: noCounts, unavailable: false, next: null, queued: 0 }
  const calls = []
  const host = mockHost({ requests: {
    'tracker.get': () => ({ rows: [row], projectId: 'one', agents }),
    'tracker.focus': input => {
      calls.push(['focus', input])
      return input.terminalId ? { ok: false, tone: 'neutral', message: 'Try again.' } : { ok: true }
    },
    'tracker.next': () => {
      calls.push(['next'])
      return { ok: true }
    }
  } })
  const view = await mount(panel, { host })
  const button = text => ({ type: 'Button', text })
  assert.equal(view.find({ text: 'Agents' }), null)
  row.agents = [
    { terminalId: '1', role: 'builder', label: 'Needs you', state: 'needs', title: 'Builder · First task' },
    { terminalId: '2', role: 'reviewer', label: 'Failed', state: 'failed' },
    { terminalId: '3', role: 'tester', label: 'Working', state: 'working' },
    { terminalId: '4', role: 'lead', label: 'Stopped', state: 'stopped' },
    { terminalId: null, role: 'codex', label: 'Done', state: 'done' }
  ]
  agents = { counts: allCounts, unavailable: true, next, queued: 2 }
  await view.post('tracker.changed')
  for (const [text, tone] of [
    ['builder · Needs you', 'warning'], ['reviewer · Failed', 'danger'], ['tester · Working', 'accent'],
    ['lead · Stopped', 'neutral'], ['codex · Done', 'success']
  ]) {
    assert.equal(view.find(button(text))?.props.tone, tone)
    assert.equal(view.find(button(text))?.props.variant, 'outline')
  }
  const jump = button('Next: reviewer · Second task')
  assert.equal(view.find(jump)?.props.tone, 'danger')
  assert.match(view.find(jump)?.props.tooltip, /2 in queue/)
  assert.equal(view.find({ type: 'RelativeTime' })?.props.at, next.since)
  assert.equal(view.find({ type: 'RelativeTime' })?.props.format, 'duration')
  assert.ok(view.findAll({ type: 'Text' }).some(element => /^Failed\b/.test(element.text)))
  agents = { ...agents, next: { ...next, state: 'needs' } }
  await view.post('tracker.changed')
  assert.equal(view.find({ type: 'RelativeTime' })?.props.format, 'duration')
  assert.ok(view.findAll({ type: 'Text' }).some(element => /^Waiting\b(?! since\b)/.test(element.text)))
  assert.ok(view.find({ text: '1 needs you · 1 failed · 1 working · 1 done · 1 stopped' }))
  assert.ok(view.find({ text: 'Some agent status is unavailable.' }))
  await view.press(button('builder · Needs you'))
  const controls = view.tree().children[1]
  assert.equal(controls.children[1]?.type, 'Callout')
  assert.equal(controls.children[1]?.props.tone, 'neutral')
  assert.ok(view.find({ text: 'Try again.' }))
  await view.press(button('codex · Done'))
  assert.equal(view.find({ type: 'Callout' }), null)
  await view.press(button('builder · Needs you'))
  assert.ok(view.find({ text: 'Try again.' }))
  await view.press(jump)
  assert.equal(view.find({ type: 'Callout' }), null)
  assert.deepEqual(calls, [
    ['focus', { terminalId: '1' }], ['focus', { workspaceId: 'a' }], ['focus', { terminalId: '1' }], ['next']
  ])
  agents = { counts: { ...noCounts, done: 1 }, unavailable: false, next: null, queued: 0 }
  await view.post('tracker.changed')
  assert.equal(view.find(button('No agent needs you'))?.props.disabled, true)
  assert.equal(view.find({ text: 'Some agent status is unavailable.' }), null)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('an open panel follows the active repo and makes All worktrees an explicit choice', async () => {
  const rows = [
    { id: 'a', projectId: 'one', name: 'First task', phase: 'planned', label: 'Planned', project: 'Repo' },
    { id: 'b', projectId: 'two', name: 'Second task', phase: 'built', label: 'Built', project: 'Repo', selected: false }
  ]
  let projectId = null
  const host = mockHost({ requests: { 'tracker.get': () => ({ rows, projectId, project: 'Repository', note: '' }) } })
  const view = await mount(panel, { host })
  const shows = text => Boolean(view.find({ text }))
  assert.ok(shows('Open a repository to see its worktrees.'))
  assert.ok(!shows('First task') && !shows('Second task'))
  await view.press({ text: 'All worktrees' })
  assert.ok(shows('First task') && shows('Second task'))
  Object.assign(rows[1], { phase: 'review-pass', label: 'Review passed', tester: 'PASS' })
  for (const selected of [true, false]) {
    rows[1].selected = selected
    await view.post('tracker.changed')
    assert.equal(view.find({ type: 'Badge', text: 'Review passed' })?.props.tone, 'success')
    assert.equal(view.find({ type: 'Badge', text: 'Tester PASS' })?.props.tone, 'success')
    assert.equal(shows('Current'), selected)
  }
  assert.ok(!shows('Built'))
  await view.press({ text: 'Current repository' })
  for (const id of ['one', 'two', 'empty', null]) {
    projectId = id
    await view.post('tracker.changed')
    assert.equal(shows('First task'), id === 'one')
    assert.equal(shows('Second task'), id === 'two')
    if (id === 'two') {
      for (const [tester, tone] of [['PASS (outdated)', 'neutral'], ['FAIL', 'danger'], ['BLOCKED', 'warning'], ['unverified', 'neutral']]) {
        Object.assign(rows[1], { tester })
        await view.post('tracker.changed')
        assert.equal(view.find({ type: 'Badge', text: 'Tester ' + tester })?.props.tone, tone)
        assert.ok(shows('Review passed'))
      }
      delete rows[1].tester
      await view.post('tracker.changed')
      assert.ok(!shows('Tester unverified'))
    }
    if (id === 'empty') assert.ok(shows('No Mergecraft worktrees in this repository.'))
    if (id === null) assert.ok(shows('Open a repository to see its worktrees.'))
  }
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('All worktrees groups by identity and puts the current repository first', async () => {
  const rows = [
    { id: 'a', projectId: 'one', project: 'Repo', name: 'A', phase: 'changes', label: 'Changes requested' },
    { id: 'other', projectId: 'two', project: 'Repo', name: 'Sibling task', phase: 'planned', label: 'Planned' },
    { id: 'base', projectId: 'two', project: 'Repo', name: 'Parent task', base: true, phase: 'built', label: 'Built' },
    { id: 'b', projectId: 'two', project: 'Repo', name: 'B', phase: 'built', label: 'Built', selected: true },
    { id: 'c', projectId: 'three', project: null, name: 'C', phase: 'planned', label: 'Planned' },
    { id: 'd', projectId: 'one', project: 'Repo', name: 'D', phase: 'planned', label: 'Planned' }
  ]
  const snapshot = { projectId: 'two', project: 'Repo', rows, note: '' }
  const view = await mount(panel, { host: mockHost({ requests: { 'tracker.get': () => snapshot } }) })
  const headings = () => view.findAll({ type: 'Heading' }).map(element => element.text)
  const textOf = node => typeof node === 'string' ? node : (node.children || []).map(textOf).filter(Boolean).join(' ')
  const boundedGroups = node => {
    if (node.type === 'Card' || (node.type === 'Box' && node.props?.border)) return [textOf(node)]
    return (node.children || []).flatMap(boundedGroups)
  }
  const cards = () => boundedGroups(view.tree())
  assert.deepEqual(headings(), ['Repo'])
  assert.deepEqual(cards(), ['Current B Built Base Parent task Built'])
  assert.equal(view.findAll({ text: 'Base' }).length, 1)
  assert.equal(view.find({ type: 'Badge', text: 'Built' })?.props.tone, 'neutral')
  await view.press({ text: 'All worktrees' })
  assert.equal(view.findAll({ text: 'Base' }).length, 1)
  assert.deepEqual(cards(), [
    'Repo · two Current B Built Base Parent task Built Sibling task Planned',
    'Repo · one A Changes requested D Planned',
    'Repository · three C Planned'
  ])
  for (const name of ['B', 'Parent task', 'Sibling task']) {
    assert.equal(view.findAll({ type: 'Text', text: name }).length, 1)
  }
  assert.deepEqual(headings(), ['All worktrees', 'Repo · two', 'Repo · one', 'Repository · three'])
  assert.deepEqual(view.findAll({ type: 'Text' }).map(element => element.text).filter(t => ['A','B','C','D'].includes(t)),
    ['B', 'A', 'D', 'C'])
  assert.equal(view.find({ type: 'Badge', text: 'Changes requested' })?.props.tone, 'warning')
  for (const [phase, label] of [['review-outdated', 'Review outdated'], ['review-unverified', 'Review unverified']]) {
    Object.assign(rows[2], { phase, label })
    await view.post('tracker.changed')
    assert.equal(view.find({ type: 'Badge', text: label })?.props.tone, 'neutral')
    assert.equal(view.findAll({ text: 'Base' }).length, 1)
  }
  rows[2].base = false
  await view.post('tracker.changed')
  assert.match(cards()[0], /Current B Built Sibling task Planned Parent task Review unverified/)
  rows[3].selected = false
  snapshot.projectId = 'one'
  await view.post('tracker.changed')
  assert.ok(!view.find({ text: 'Base' }))
  assert.equal(cards().length, 3)
  assert.deepEqual(headings(), ['All worktrees', 'Repo · one', 'Repo · two', 'Repository · three'])
  await view.unmount()
})

test('Tracker actions put persistent feedback immediately below the controls', async () => {
  const selection = { workspaceId: 'task', projectId: 'repo', project: 'Example', linked: true, plan: false }
  let snapshot = { rows: [], note: '', selection: null }
  let reply
  const requests = []
  const host = mockHost({ requests: {
    'tracker.get': () => snapshot,
    'tracker.action': input => {
      requests.push(input)
      return reply
    }
  } })
  const view = await mount(panel, { host })
  const button = text => ({ type: 'Button', text })
  const actionNodes = () => view.tree().children.find(node =>
    node.type === 'Stack' && node.children?.[0]?.type === 'Row').children.filter(node => typeof node !== 'string')
  const expectFeedback = (tone, message) => {
    assert.equal(actionNodes()[1]?.type, 'Callout')
    assert.equal(actionNodes()[1].props.tone, tone)
    assert.ok(view.find({ text: message }))
  }
  assert.equal(view.find(button('New worktree'))?.props.disabled, true)
  snapshot = { ...snapshot, selection }
  await view.post('tracker.changed')
  assert.equal(view.find(button('Open plan'))?.props.disabled, true)
  assert.ok(view.find({ text: 'Plan unavailable.' }))

  snapshot = { ...snapshot, selection: { ...selection, plan: true } }
  await view.post('tracker.changed')
  reply = { ok: true, message: 'Plan opened.' }
  await view.press(button('Open plan'))
  assert.equal(view.find({ text: 'Plan opened.' }), null)
  assert.equal(actionNodes().some(node => node.type === 'Callout'), false)
  assert.deepEqual(requests.at(-1), { kind: 'plan', workspaceId: 'task', projectId: 'repo' })

  reply = { ok: false, message: 'Orca could not open this plan.' }
  await view.press(button('Open plan'))
  expectFeedback('danger', reply.message)

  reply = { ok: false, tone: 'neutral', message: 'A Mergecraft layout is already open or starting.' }
  await view.press(button('Open layout'))
  expectFeedback('neutral', reply.message)
  assert.deepEqual(requests.at(-1), { kind: 'layout', workspaceId: 'task', projectId: 'repo' })

  await view.press(button('New worktree'))
  assert.equal(requests.length, 3)
  await view.type({ label: 'Task name' }, 'FNX-28-add-actions')
  await view.type({ label: 'Base branch (optional)' }, 'develop')
  reply = { ok: false, tone: 'warning', message: 'The worktree was created, but the layout may be incomplete.' }
  await view.press(button('Create and open layout'))
  assert.deepEqual(requests.at(-1), { kind: 'new', workspaceId: 'task', projectId: 'repo', name: 'FNX-28-add-actions', base: 'develop' })
  expectFeedback('warning', reply.message)
  assert.equal(actionNodes()[2].type, 'Box')
  assert.equal(view.valueOf({ label: 'Task name' }), 'FNX-28-add-actions')
  snapshot = { ...snapshot, selection: { ...selection, workspaceId: 'primary', linked: false, plan: true } }
  await view.post('tracker.changed')
  assert.equal(view.find({ label: 'Task name' }), null)
  assert.equal(view.find(button('Open layout'))?.props.disabled, true)
  expectFeedback('warning', reply.message)
  reply = { ok: true }
  await view.press(button('Open plan'))
  expectFeedback('warning', 'The worktree was created, but the layout may be incomplete.')
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})
