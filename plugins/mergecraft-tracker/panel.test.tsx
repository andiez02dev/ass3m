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
  const textOf = node => typeof node === 'string' ? node : (node?.children || []).map(textOf).filter(Boolean).join('')
  assert.equal(view.find(toggle('Show agents')), null)

  agents = { counts: noCounts, unavailable: true, next: null, queued: 0 }
  await view.post('tracker.changed')
  assert.ok(view.find(toggle('Show agents')))
  assert.ok(view.find({ text: 'No agent needs you' }))
  assert.ok(view.find({ text: 'Status partial' }))
  assert.equal(view.find({ text: 'Some agent status is unavailable.' }), null)
  await view.press(toggle('Show agents'))
  assert.equal(view.find({ text: 'Status partial' }), null)
  assert.equal(agentsBar().children[1]?.type, 'Separator')
  assert.ok(view.find({ text: 'Some agent status is unavailable.' }))
  assert.equal(view.find({ text: 'No active agents.' }), null)
  await view.press(toggle('Hide agents'))

  agents = { ...agents, unavailable: false, counts: { ...noCounts, working: 2, done: 3 } }
  await view.post('tracker.changed')

  assert.ok(view.find({ text: 'No agent needs you' }))
  assert.ok(view.find({ text: '2 working · 3 done' }))
  assert.equal(view.find({ text: 'Status partial' }), null)
  assert.equal(agentsBar().type, 'Box')
  assert.equal(agentsBar().props.border, true)
  assert.equal(agentsBar().props.background, 'none')
  const headerLeft = agentsBar().children[0].children[0]
  assert.equal(headerLeft.children[1].props.gap, 'sm')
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
    ['Builder · Needs you', 'warning', 'solid', 'bell'],
    ['Code Reviewer · Failed', 'danger', 'solid', 'error'],
    ['QA Tester · Working', 'accent', 'ghost', 'activity'],
    ['Tech Lead · Stopped', 'neutral', 'ghost', 'stop'],
    ['codex · Done', 'neutral', 'ghost', 'check']
  ]) {
    const props = view.find(button(text))?.props
    assert.deepEqual([props?.tone, props?.variant, props?.icon], [tone, variant, icon])
  }
  const firstRowChips = view.tree().children[2].children[2].children[2].children
  assert.equal(firstRowChips[0].type, 'Button')
  assert.equal(firstRowChips[2].type, 'Box')
  assert.deepEqual([firstRowChips[2].props.radius, firstRowChips[2].props.border, firstRowChips[2].props.background],
    ['sm', 'accent', 'accent'])
  assert.equal(firstRowChips[2].children[0].type, 'Button')
  assert.equal(agentsBar().props.border, 'warning')
  assert.equal(agentsBar().props.background, 'warning')
  const jump = button('Next: Code Reviewer')
  assert.equal(view.find(button('Next: Code Reviewer · Second task')), null)
  assert.equal(view.find(jump)?.props.tone, 'danger')
  assert.equal(view.find(jump)?.props.size, 'xs')
  assert.equal(view.find(jump)?.props.tooltip, 'Focus Code Reviewer · Second task (2 in queue)')
  const nextGroup = agentsBar().children[0].children[1]
  assert.deepEqual([nextGroup.props.maxWidth, nextGroup.props.minWidth, nextGroup.props.wrap], ['100%', 0, true])
  assert.equal(nextGroup.children[1].type, 'Button')
  const nextNameBox = nextGroup.children[2]
  assert.deepEqual([nextNameBox.type, nextNameBox.props.grow, nextNameBox.props.minWidth, nextNameBox.props.maxWidth],
    ['Box', true, 0, '100%'])
  assert.deepEqual(
    [nextNameBox.children[0].type, nextNameBox.children[0].props.size, nextNameBox.children[0].props.muted, nextNameBox.children[0].props.truncate, nextNameBox.children[0].children[0]],
    ['Text', 'xs', true, true, 'Second task']
  )
  assert.equal(view.find({ type: 'RelativeTime' })?.props.at, next.since)
  assert.equal(view.find({ type: 'RelativeTime' })?.props.format, 'duration')
  assert.ok(view.findAll({ type: 'Text' }).some(element => /^Failed\b/.test(element.text)))
  agents = { ...agents, next: { ...next, name: 'feature/APP-9691-companion-video-call', state: 'needs' } }
  await view.post('tracker.changed')
  assert.equal(view.find(jump)?.props.tone, 'warning')
  assert.equal(view.find(jump)?.props.tooltip, 'Focus Code Reviewer · feature/APP-9691-companion-video-call (2 in queue)')
  assert.equal(agentsBar().children[0].children[1].children[2].children[0].children[0], 'feature/APP-9691-companion-video-call')
  assert.equal(agentsBar().children[0].children[1].children[2].children[0].props.truncate, true)
  assert.equal(view.find({ type: 'RelativeTime' })?.props.format, 'duration')
  assert.ok(view.findAll({ type: 'Text' }).some(element => /^Waiting\b(?! since\b)/.test(element.text)))
  assert.ok(view.find({ text: '1 needs you · 1 failed' }))
  assert.equal(view.find({ text: 'Status partial' }), null)
  assert.equal(view.find({ text: 'Some agent status is unavailable.' }), null)
  assert.equal(agentsBar().children.some(child => child.type === 'Separator'), false)
  await view.press(toggle('Show agents'))
  assert.equal(agentsBar().children[1]?.type, 'Separator')
  const activeStack = agentsBar().children[2]
  assert.equal(activeStack?.type, 'Stack')
  assert.equal(activeStack.children.length, 4)
  for (const item of activeStack.children) {
    assert.deepEqual([item.type, item.props.direction, item.props.wrap, item.props.align, item.props.gap],
      ['Box', 'row', true, 'center', 'xs'])
    const [chipTrack, nameTrack] = item.children
    assert.deepEqual([chipTrack.props.minWidth, chipTrack.props.maxWidth, chipTrack.props.align], [136, '100%', 'start'])
    assert.deepEqual([nameTrack.props.grow, nameTrack.props.minWidth, nameTrack.props.maxWidth], [true, 110, '100%'])
    assert.equal(nameTrack.children[0].props.truncate, true)
  }
  assert.deepEqual(activeStack.children.map(item => textOf(item.children[0])),
    ['Builder · Needs you', 'Code Reviewer · Failed', 'Builder · Working', 'QA Tester · Working'])
  assert.deepEqual(activeStack.children.map(item => textOf(item.children[1])),
    ['First task', 'First task', 'Alpha task', 'First task'])
  assert.equal(view.find({ text: '1 done · 1 stopped' }), null)
  assert.ok(view.find({ text: '2 working · 1 done · 1 stopped' }))
  assert.ok(view.find({ text: 'Some agent status is unavailable.' }))
  await view.press(button('Builder · Needs you'))
  const controls = view.tree().children[0]
  assert.equal(controls.children[1]?.type, 'Callout')
  assert.equal(controls.children[1]?.props.tone, 'neutral')
  assert.ok(view.find({ text: 'Try again.' }))
  await view.press(toggle('Hide agents'))
  await view.press(button('codex · Done'))
  assert.equal(view.find({ type: 'Callout' }), null)
  await view.press(button('Builder · Needs you'))
  assert.ok(view.find({ text: 'Try again.' }))
  await view.press(button('Tech Lead · Stopped'))
  await view.press(button('QA Tester · Working'))
  await view.press(button('Code Reviewer · Failed'))
  await view.press(jump)
  assert.equal(view.find({ type: 'Callout' }), null)
  assert.deepEqual(calls, [
    ['focus', { terminalId: '1' }], ['focus', { workspaceId: 'a' }], ['focus', { terminalId: '1' }],
    ['focus', { terminalId: '4' }], ['focus', { terminalId: '3' }], ['focus', { terminalId: '2' }], ['next']
  ])
  other.agents = []
  row.agents = [{ terminalId: null, role: 'codex', label: 'Done', state: 'done' }]
  agents = { counts: { ...noCounts, done: 1 }, unavailable: false, next: null, queued: 0 }
  await view.post('tracker.changed')
  assert.ok(view.find({ type: 'Text', text: 'No agent needs you' }))
  assert.equal(view.find({ text: 'Some agent status is unavailable.' }), null)
  await view.press(toggle('Show agents'))
  assert.equal(agentsBar().children[1]?.type, 'Separator')
  assert.ok(view.find({ text: 'No active agents.' }))
  assert.equal(view.findAll({ type: 'Text', text: '1 done' }).length, 1)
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
  assert.ok(!shows('Worktree'))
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
        assert.ok(shows('Phase') && shows('QA Tester'))
        assert.ok(shows('Passed'))
      }
      delete rows[1].tester
      await view.post('tracker.changed')
      assert.ok(!shows('—'))
      assert.ok(!shows('QA Tester'))
      assert.ok(shows('Phase'))
      assert.equal(view.findAll({ type: 'Badge', text: /^(Review|Tester) / }).length, 0)
    }
    if (id === 'empty') assert.ok(shows('No ASS3M worktrees in this repository.'))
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
  const headings = () => view.findAll({ type: 'Text' })
    .filter(el => el.props.weight === 'semibold' && (el.props.size === 'md' || el.props.size === 'sm'))
    .map(element => element.text)
  const names = () => view.findAll({ text: /^[A-E]$/ }).map(element => element.text)
  assert.deepEqual(names(), ['C', 'D'])
  await view.press({ type: 'Link', text: 'All worktrees' })
  assert.ok(view.find({ type: 'Link', text: 'Current repository' }))
  for (const projectId of ['two', 'one']) {
    snapshot.projectId = projectId
    rows[2].selected = projectId === 'two'
    Object.assign(rows[1], { selected: projectId === 'one' })
    await view.post('tracker.changed')
    assert.equal(view.findAll({ type: 'Heading' }).length, 0)
    assert.deepEqual(headings(), ['All worktrees', 'Repo · one', 'Repo · two', 'Repository · three'])
    assert.deepEqual(names(), ['A', 'B', 'C', 'D', 'E'])
    assert.equal(view.findAll({ text: 'Base' }).length, 1)
    for (const groupBox of view.tree().children[1].children) {
      assert.equal(groupBox.type, 'Box')
      assert.equal(groupBox.props.background, 'card')
      assert.equal(groupBox.props.minWidth, 0)
      assert.equal(groupBox.children[0].props.minWidth, 0)
      const groupHeading = groupBox.children[0].children[0]
      assert.deepEqual(
        [groupHeading.type, groupHeading.props.size, groupHeading.props.weight, groupHeading.props.truncate],
        ['Text', 'sm', 'semibold', true]
      )
    }
  }
  await view.press({ type: 'Link', text: 'Current repository' })
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('worktree rows keep stable order, uniform vertical layout, and open on name press', async () => {
  const rows = [
    { id: 'a', projectId: 'one', project: 'Repo', name: 'A', phase: 'planned', label: 'Planned', selected: true },
    { id: 'b', projectId: 'one', project: 'Repo', name: 'B', phase: 'built', label: 'Built', tester: 'PASS', base: true },
    {
      id: 'c',
      projectId: 'one',
      project: 'Repo',
      name: 'feature/APP-9691-companion-video-call',
      phase: 'changes',
      label: 'Changes requested',
      tester: 'BLOCKED (outdated)',
      agents: [
        { terminalId: 't1', role: 'lead', label: 'Working', state: 'working' },
        { terminalId: 't2', role: 'builder', label: 'Needs you', state: 'needs' },
        { terminalId: 't3', role: 'reviewer', label: 'Done', state: 'done' }
      ]
    }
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
  const collectBoxes = node => {
    if (!node || typeof node === 'string') return []
    return [...(node.type === 'Box' ? [node] : []), ...(node.children || []).flatMap(collectBoxes)]
  }

  for (const selectedId of ['a', 'b', 'c']) {
    for (const row of rows) row.selected = row.id === selectedId
    await view.post('tracker.changed')
    assert.equal(view.find({ text: 'Worktree' }), null)
    assert.deepEqual(
      view.findAll({ text: /^(A|B|feature\/APP-9691-companion-video-call)$/ }).reduce((acc, el) =>
        acc.at(-1) === el.text ? acc : [...acc, el.text], []),
      ['A', 'B', 'feature/APP-9691-companion-video-call']
    )
    const items = listNodes()
    const rowBoxes = items.filter(node => node.type === 'Box')
    const separators = items.filter(node => node.type === 'Separator')
    assert.equal(rowBoxes.length, 3)
    assert.equal(separators.length, selectedId === 'b' ? 0 : 1)
    assert.equal(view.findAll({ type: 'Badge', text: 'Current' }).length, 1)
    assert.equal(view.find({ type: 'Badge', text: 'Current' })?.props.tone, 'accent')
    assert.equal(view.findAll({ type: 'Badge', text: 'Base' }).length, 1)
    assert.equal(view.find({ type: 'Badge', text: 'Base' })?.props.tone, 'neutral')

    for (const [index, rowBox] of rowBoxes.entries()) {
      const expectedRow = rows[index]
      const isSelected = Boolean(expectedRow.selected)
      assert.equal(rowBox.props.direction, undefined)
      assert.deepEqual(
        [rowBox.props.paddingX, rowBox.props.paddingY, rowBox.props.radius, rowBox.props.gap, rowBox.props.border, rowBox.props.background],
        ['sm', 'xs', 'md', 'xs', isSelected ? 'accent' : false, isSelected ? 'accent' : 'none']
      )
      for (const box of collectBoxes(rowBox)) {
        assert.notEqual(box.props?.shrink, false)
        assert.equal(typeof box.props?.width === 'number', false)
      }

      const [titleLine, statusLine, agentsLine] = rowBox.children
      assert.deepEqual([titleLine.type, titleLine.props.wrap, titleLine.props.align, titleLine.props.gap],
        ['Row', true, 'center', 'xs'])
      const nameBox = titleLine.children[0]
      assert.deepEqual([nameBox.type, nameBox.props.maxWidth, nameBox.props.minWidth], ['Box', '100%', 0])
      const nameText = nameBox.children[0]
      assert.equal(nameText.type, 'Text')
      assert.equal(nameText.props.truncate, true)
      if (isSelected) {
        assert.equal(nameText.props.weight, 'semibold')
        assert.equal(nameText.children[0], expectedRow.name)
      } else {
        assert.equal(nameText.children[0].type, 'Link')
        assert.equal(nameText.children[0].children[0], expectedRow.name)
      }
      assert.equal(textOf(titleLine).includes('Current'), isSelected)
      assert.equal(textOf(titleLine).includes('Base'), Boolean(expectedRow.base))

      assert.deepEqual([statusLine.type, statusLine.props.direction, statusLine.props.wrap, statusLine.props.gap],
        ['Box', 'row', true, 'sm'])
      assert.equal(statusLine.children.length, expectedRow.tester ? 2 : 1)
      for (const pair of statusLine.children) {
        assert.deepEqual([pair.type, pair.props.direction, pair.props.wrap, pair.props.gap], ['Box', 'row', true, 'xs'])
      }

      if (expectedRow.agents?.length) {
        assert.deepEqual([agentsLine?.type, agentsLine?.props.wrap, agentsLine?.props.gap], ['Row', true, 'xs'])
        assert.equal(agentsLine.children.length, expectedRow.agents.length)
      } else {
        assert.equal(agentsLine, undefined)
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

  for (const row of rows) row.selected = row.id === 'a'
  await view.post('tracker.changed')
  await view.press({ type: 'Link', text: 'feature/APP-9691-companion-video-call' })
  assert.deepEqual(calls, [{ workspaceId: 'a' }, { workspaceId: 'b' }, { workspaceId: 'c' }])
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('Tracker actions put persistent feedback immediately below the controls', async () => {
  const selection = { workspaceId: 'task', projectId: 'repo', project: 'Example', linked: true, plan: false }
  let snapshot = { rows: [], note: '', selection: null, project: null }
  let reply
  let fullViewOpens = 0
  const requests = []
  const host = mockHost({ requests: {
    'tracker.get': () => snapshot,
    'tracker.openTab': () => {
      fullViewOpens++
      return reply
    },
    'tracker.action': input => {
      requests.push(input)
      return reply
    }
  } })
  const view = await mount(panel, { host })
  const button = text => ({ type: 'Button', text })
  const actionNodes = () => view.tree().children[0].children.filter(node => typeof node !== 'string')
  const expectFeedback = (tone, message) => {
    assert.equal(actionNodes()[1]?.type, 'Callout')
    assert.equal(actionNodes()[1].props.tone, tone)
    assert.ok(view.find({ text: message }))
  }
  assert.equal(view.find({ text: '/' }), null)
  assert.ok(view.find({ type: 'Link', text: 'All worktrees' }))
  assert.equal(view.find({ type: 'Heading' }), null)
  const titleGroup = () => actionNodes()[0].children[1].children[0]
  const topTitle = () => titleGroup().children[0].children[0]
  assert.deepEqual([titleGroup().props.grow, titleGroup().props.minWidth, titleGroup().props.maxWidth], [undefined, 0, '100%'])
  assert.deepEqual([titleGroup().children[0].props.grow, titleGroup().children[0].props.shrink, titleGroup().children[0].props.minWidth], [undefined, true, 0])
  assert.deepEqual([topTitle().type, topTitle().props.size, topTitle().props.weight, topTitle().props.truncate, topTitle().children[0]],
    ['Text', 'md', 'semibold', true, 'Current repository'])
  assert.equal(titleGroup().children[1].props.shrink, false)
  assert.equal(view.find({ type: 'Badge', text: '0' })?.props.tone, 'neutral')
  assert.deepEqual([
    view.find(button('New'))?.props.variant,
    view.find(button('New'))?.props.tone,
    view.find(button('New'))?.props.icon,
    view.find(button('New'))?.props.size,
    view.find(button('New'))?.props.tooltip
  ], ['solid', 'accent', 'add', 'xs', 'New worktree'])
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
  assert.equal(view.find(button('New'))?.props.disabled, true)
  reply = { ok: false, message: 'No desktop window is open.' }
  await view.press(button('Full view'))
  assert.equal(fullViewOpens, 1)
  expectFeedback('danger', reply.message)
  reply = { ok: true }
  await view.press(button('Full view'))
  assert.equal(fullViewOpens, 2)
  assert.equal(actionNodes().some(node => node.type === 'Callout'), false)
  snapshot = { ...snapshot, selection, project: 'Example' }
  await view.post('tracker.changed')
  assert.equal(topTitle().children[0], 'Example')
  await view.press({ type: 'Link', text: 'All worktrees' })
  assert.equal(view.find({ text: '/' }), null)
  assert.equal(topTitle().children[0], 'All worktrees')
  assert.ok(view.find({ type: 'Link', text: 'Current repository' }))
  await view.press({ type: 'Link', text: 'Current repository' })
  assert.equal(topTitle().children[0], 'Example')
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

  reply = { ok: false, tone: 'neutral', message: 'An ASS3M layout is already open or starting.' }
  await view.press(button('Layout'))
  expectFeedback('neutral', reply.message)
  assert.deepEqual(requests.at(-1), { kind: 'layout', workspaceId: 'task', projectId: 'repo' })

  await view.press(button('New'))
  assert.equal(requests.length, 3)
  assert.equal(view.find(button('Create and open layout'))?.props.size, 'xs')
  assert.equal(view.find(button('Cancel'))?.props.size, 'xs')
  await view.type({ label: 'Task name' }, 'FNX-28-add-actions')
  await view.type({ label: 'Base branch (optional)' }, 'develop')
  reply = { ok: false, tone: 'warning', message: 'The worktree was created, but the layout may be incomplete.' }
  await view.press(button('Create and open layout'))
  assert.deepEqual(requests.at(-1), { kind: 'new', projectId: 'repo', name: 'FNX-28-add-actions', base: 'develop' })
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
