import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'

test('agent chips and Next focus panes and report unavailable status', async () => {
  const other = { id: '0', projectId: 'one', name: 'Alpha task', phase: 'building', label: 'Building', agents: [] }
  const row = { id: 'a', projectId: 'one', name: 'First task', phase: 'built', label: 'Built', agents: [] }
  const allCounts = { needs: 1, failed: 1, working: 2, done: 1, stopped: 1 }
  const noCounts = { needs: 0, failed: 0, working: 0, done: 0, stopped: 0 }
  const next = { role: 'reviewer', name: 'Second task', state: 'failed', since: Date.now() - 60000 }
  let agents = { counts: noCounts, unavailable: false, next: null, queued: 0 }
  const calls = []
  const host = mockHost({ requests: {
    'tracker.get': () => ({ rows: [other, row], projectId: 'one', agents }),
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
  const toggle = label => ({ type: 'IconButton', label })
  const agentsBar = () => view.tree().children[1]
  assert.equal(view.find(toggle('Show agents')), null)
  agents = { ...agents, counts: { ...noCounts, working: 2, done: 3 } }
  await view.post('tracker.changed')

  assert.ok(view.find({ text: 'No agent needs you' }))
  assert.ok(view.find({ text: '2 working · 3 done' }))
  assert.equal(agentsBar().type, 'Box')
  assert.equal(agentsBar().props.border, true)
  assert.equal(agentsBar().props.background, 'none')
  other.agents = [{ terminalId: '0', role: 'builder', label: 'Working', state: 'working' }]
  row.agents = [
    { terminalId: '1', role: 'builder', label: 'Needs you', state: 'needs', title: 'Builder · First task' },
    { terminalId: '2', role: 'reviewer', label: 'Failed', state: 'failed' },
    { terminalId: '3', role: 'tester', label: 'Working', state: 'working' },
    { terminalId: '4', role: 'lead', label: 'Stopped', state: 'stopped' },
    { terminalId: null, role: 'codex', label: 'Done', state: 'done' }
  ]
  agents = { counts: allCounts, unavailable: true, next, queued: 2 }
  await view.post('tracker.changed')
  for (const [text, tone, variant, icon] of [
    ['builder · Needs you', 'warning', 'solid', 'bell'],
    ['reviewer · Failed', 'danger', 'solid', 'error'],
    ['tester · Working', 'accent', 'outline', 'activity'],
    ['lead · Stopped', 'neutral', 'ghost', 'stop'],
    ['codex · Done', 'neutral', 'ghost', 'check']
  ]) {
    const props = view.find(button(text))?.props
    assert.deepEqual([props?.tone, props?.variant, props?.icon], [tone, variant, icon])
  }
  assert.equal(agentsBar().props.border, 'warning')
  assert.equal(agentsBar().props.background, 'warning')
  const jump = button('Next: reviewer · Second task')
  assert.equal(view.find(jump)?.props.tone, 'danger')
  assert.match(view.find(jump)?.props.tooltip, /2 in queue/)
  assert.equal(view.find({ type: 'RelativeTime' })?.props.at, next.since)
  assert.equal(view.find({ type: 'RelativeTime' })?.props.format, 'duration')
  assert.ok(view.findAll({ type: 'Text' }).some(element => /^Failed\b/.test(element.text)))
  agents = { ...agents, next: { ...next, state: 'needs' } }
  await view.post('tracker.changed')
  assert.equal(view.find(jump)?.props.tone, 'warning')
  assert.equal(view.find({ type: 'RelativeTime' })?.props.format, 'duration')
  assert.ok(view.findAll({ type: 'Text' }).some(element => /^Waiting\b(?! since\b)/.test(element.text)))
  assert.ok(view.find({ text: '1 needs you · 1 failed' }))
  assert.equal(view.find({ text: 'Some agent status is unavailable.' }), null)
  await view.press(toggle('Show agents'))
  const drawer = agentsBar().children.slice(1)
  assert.deepEqual(drawer.slice(0, 4).map(item => item.children[0].children.join('')),
    ['builder · Needs you', 'reviewer · Failed', 'builder · Working', 'tester · Working'])
  assert.deepEqual(drawer.slice(0, 4).map(item => item.children[1].children.join('')),
    ['First task', 'First task', 'Alpha task', 'First task'])
  assert.equal(drawer[4].children.join(''), '1 done · 1 stopped')
  assert.ok(view.find({ text: 'Some agent status is unavailable.' }))
  await view.press(button('builder · Needs you'))
  const controls = view.tree().children[0]
  assert.equal(controls.children[1]?.type, 'Callout')
  assert.equal(controls.children[1]?.props.tone, 'neutral')
  assert.ok(view.find({ text: 'Try again.' }))
  await view.press(toggle('Hide agents'))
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
  assert.ok(view.find({ type: 'Text', text: 'No agent needs you' }))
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
  assert.equal(view.find({ type: 'Badge', text: 'Built' })?.props.tone, 'neutral')
  for (const [phase, label, badgeText, tone] of [
    ['changes', 'Changes requested', 'Changes requested', 'warning'],
    ['review-outdated', 'Review outdated', 'Outdated', 'neutral'],
    ['review-unverified', 'Review unverified', 'Unverified', 'neutral'],
    ['review-pass', 'Review passed', 'Passed', 'success']
  ]) {
    Object.assign(rows[1], { phase, label })
    await view.post('tracker.changed')
    assert.equal(view.find({ type: 'Badge', text: badgeText })?.props.tone, tone)
    assert.equal(view.findAll({ type: 'Badge', text: /^(Review|Tester) / }).length, 0)
  }
  rows[1].tester = 'PASS'
  for (const selected of [true, false]) {
    rows[1].selected = selected
    await view.post('tracker.changed')
    assert.equal(view.find({ type: 'Badge', text: 'Passed' })?.props.tone, 'success')
    assert.equal(view.find({ type: 'Badge', text: 'Pass' })?.props.tone, 'success')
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
      for (const [tester, text, tone] of [
        ['PASS (outdated)', 'Pass (outdated)', 'neutral'], ['FAIL', 'Fail', 'danger'],
        ['BLOCKED', 'Blocked', 'warning'], ['unverified', 'Unverified', 'neutral'],
        ['FAIL (outdated)', 'Fail (outdated)', 'danger'], ['BLOCKED (outdated)', 'Blocked (outdated)', 'warning']
      ]) {
        Object.assign(rows[1], { tester })
        await view.post('tracker.changed')
        assert.equal(view.find({ type: 'Badge', text })?.props.tone, tone)
        assert.ok(shows('Passed'))
      }
      delete rows[1].tester
      await view.post('tracker.changed')
      assert.ok(shows('—'))
      assert.equal(view.findAll({ type: 'Badge', text: /^(Review|Tester) / }).length, 0)
    }
    if (id === 'empty') assert.ok(shows('No Mergecraft worktrees in this repository.'))
    if (id === null) assert.ok(shows('Open a repository to see its worktrees.'))
  }
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('All worktrees keeps repository and row order across selection changes', async () => {
  const rows = [
    { id: 'c', projectId: 'two', project: 'Repo', name: 'C', label: 'Built', base: true },
    { id: 'a', projectId: 'one', project: 'Repo', name: 'A', label: 'Planned' },
    { id: 'd', projectId: 'two', project: 'Repo', name: 'D', label: 'Built', selected: true },
    { id: 'b', projectId: 'one', project: 'Repo', name: 'B', label: 'Planned' },
    { id: 'e', projectId: 'three', project: null, name: 'E', label: 'Planned' }
  ]
  const snapshot = { projectId: 'two', project: 'Repo', rows }
  const view = await mount(panel, { host: mockHost({ requests: { 'tracker.get': () => snapshot } }) })
  const headings = () => view.findAll({ type: 'Heading' }).map(element => element.text)
  const names = () => view.findAll({ text: /^[A-E]$/ }).map(element => element.text)
  assert.deepEqual(names(), ['C', 'D'])
  await view.press({ type: 'Link', text: 'All worktrees' })
  assert.ok(view.find({ type: 'Link', text: 'Current repository' }))
  for (const projectId of ['two', 'one']) {
    snapshot.projectId = projectId
    rows[2].selected = projectId === 'two'
    Object.assign(rows[1], { selected: projectId === 'one' })
    await view.post('tracker.changed')
    assert.deepEqual(headings(), ['All worktrees', 'Repo · one', 'Repo · two', 'Repository · three'])
    assert.deepEqual(names(), ['A', 'B', 'C', 'D', 'E'])
    assert.equal(view.findAll({ text: 'Base' }).length, 1)
  }
  await view.press({ type: 'Link', text: 'Current repository' })
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('worktree rows keep stable order, aligned columns, and open on name press', async () => {
  const rows = [
    { id: 'a', projectId: 'one', project: 'Repo', name: 'A', phase: 'planned', label: 'Planned', selected: true },
    { id: 'b', projectId: 'one', project: 'Repo', name: 'B', phase: 'built', label: 'Built', base: true },
    { id: 'c', projectId: 'one', project: 'Repo', name: 'C', phase: 'changes', label: 'Changes requested' }
  ]
  const calls = []
  let focusReply = { ok: true }
  const host = mockHost({ requests: {
    'tracker.get': () => ({ projectId: 'one', project: 'Repo', rows }),
    'tracker.focus': input => {
      calls.push(input)
      return focusReply
    }
  } })
  const view = await mount(panel, { host })
  const textOf = node => typeof node === 'string' ? node : (node.children || []).map(textOf).filter(Boolean).join(' ')
  const listNodes = () => view.tree().children[1].children

  for (const selectedId of ['a', 'b', 'c']) {
    for (const row of rows) row.selected = row.id === selectedId
    await view.post('tracker.changed')
    assert.deepEqual(view.findAll({ text: /^[A-C]$/ }).map(element => element.text), ['A', 'B', 'C'])
    const items = listNodes()
    assert.equal(items.length, 4)
    assert.equal(view.findAll({ type: 'Badge', text: 'Current' }).length, 1)
    assert.equal(view.find({ type: 'Badge', text: 'Current' })?.props.tone, 'accent')
    assert.equal(view.findAll({ type: 'Badge', text: 'Base' }).length, 1)
    assert.equal(view.find({ type: 'Badge', text: 'Base' })?.props.tone, 'neutral')

    for (const [index, item] of items.entries()) {
      const [accent, inner] = item.children
      const [worktreeCell, statusPair] = inner.children
      const [phaseCell, testerCell] = statusPair.children
      const isSelected = index > 0 && rows[index - 1].selected
      assert.equal(item.props.background, isSelected ? 'muted' : 'none')
      assert.equal(accent.props.width, 3)
      assert.equal(accent.props.background, isSelected ? 'accent' : 'none')
      assert.equal(worktreeCell.props.minWidth, 160)
      assert.equal(phaseCell.props.width, 120)
      assert.equal(testerCell.props.width, 112)
      if (index === 0) {
        assert.equal(textOf(worktreeCell), 'Worktree')
        assert.equal(textOf(phaseCell), 'Phase')
        assert.equal(textOf(testerCell), 'Tester')
      } else {
        const expectedRow = rows[index - 1]
        assert.equal(textOf(worktreeCell).includes('Current'), Boolean(expectedRow.selected))
        assert.equal(textOf(worktreeCell).includes('Base'), Boolean(expectedRow.base))
      }
    }
    const selectedName = rows.find(row => row.selected).name
    assert.equal(view.find({ type: 'Link', text: selectedName }), null)
    assert.equal(view.find({ type: 'Text', text: selectedName })?.props.weight, 'semibold')
    for (const row of rows.filter(row => !row.selected)) {
      assert.ok(view.find({ type: 'Link', text: row.name }))
    }
  }

  focusReply = { ok: false, tone: 'neutral', message: 'Orca did not open that worktree. Try again.' }
  await view.press({ type: 'Link', text: 'A' })
  assert.deepEqual(calls, [{ workspaceId: 'a' }])
  assert.equal(view.find({ type: 'Callout' })?.props.tone, 'neutral')
  assert.ok(view.find({ text: focusReply.message }))

  focusReply = { ok: true }
  await view.press({ type: 'Link', text: 'B' })
  assert.deepEqual(calls, [{ workspaceId: 'a' }, { workspaceId: 'b' }])
  assert.equal(view.find({ type: 'Callout' }), null)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('Tracker actions put persistent feedback immediately below the controls', async () => {
  const selection = { workspaceId: 'task', projectId: 'repo', project: 'Example', linked: true, plan: false }
  let snapshot = { rows: [], note: '', selection: null, project: null }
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
  assert.ok(view.find({ type: 'Link', text: 'All worktrees' }))
  assert.equal(view.find({ type: 'Heading' })?.text, 'Current repository')
  assert.equal(view.find({ type: 'Badge', text: '0' })?.props.tone, 'neutral')
  assert.deepEqual([
    view.find(button('New worktree'))?.props.variant,
    view.find(button('New worktree'))?.props.tone,
    view.find(button('New worktree'))?.props.icon
  ], ['solid', 'accent', 'add'])
  assert.deepEqual([
    view.find(button('Plan'))?.props.variant,
    view.find(button('Plan'))?.props.icon,
    view.find(button('Plan'))?.props.tooltip
  ], ['ghost', 'file-text', 'Open plan'])
  assert.deepEqual([
    view.find(button('Layout'))?.props.variant,
    view.find(button('Layout'))?.props.icon,
    view.find(button('Layout'))?.props.tooltip
  ], ['ghost', 'layers', 'Open layout'])
  assert.equal(view.find(button('New worktree'))?.props.disabled, true)
  snapshot = { ...snapshot, selection, project: 'Example' }
  await view.post('tracker.changed')
  assert.equal(view.find({ type: 'Heading' })?.text, 'Example')
  await view.press({ type: 'Link', text: 'All worktrees' })
  assert.equal(view.find({ type: 'Heading' })?.text, 'All worktrees')
  assert.ok(view.find({ type: 'Link', text: 'Current repository' }))
  await view.press({ type: 'Link', text: 'Current repository' })
  assert.equal(view.find({ type: 'Heading' })?.text, 'Example')
  assert.equal(view.find(button('Plan'))?.props.disabled, true)
  assert.ok(view.find({ text: 'Plan unavailable.' }))

  snapshot = { ...snapshot, selection: { ...selection, plan: true } }
  await view.post('tracker.changed')
  reply = { ok: true, message: 'Plan opened.' }
  await view.press(button('Plan'))
  assert.equal(view.find({ text: 'Plan opened.' }), null)
  assert.equal(actionNodes().some(node => node.type === 'Callout'), false)
  assert.deepEqual(requests.at(-1), { kind: 'plan', workspaceId: 'task', projectId: 'repo' })

  reply = { ok: false, message: 'Orca could not open this plan.' }
  await view.press(button('Plan'))
  expectFeedback('danger', reply.message)

  reply = { ok: false, tone: 'neutral', message: 'A Mergecraft layout is already open or starting.' }
  await view.press(button('Layout'))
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
  assert.equal(view.find(button('Layout'))?.props.disabled, true)
  assert.equal(view.find(button('Layout'))?.props.tooltip, 'Requires a linked worktree')
  expectFeedback('warning', reply.message)
  reply = { ok: true }
  await view.press(button('Plan'))
  expectFeedback('warning', 'The worktree was created, but the layout may be incomplete.')
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})
