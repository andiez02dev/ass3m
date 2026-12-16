import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'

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
  Object.assign(rows[1], { phase: 'review-pass', label: 'Review passed' })
  for (const selected of [true, false]) {
    rows[1].selected = selected
    await view.post('tracker.changed')
    assert.equal(view.find({ type: 'Badge', text: 'Review passed' })?.props.tone, 'success')
    assert.equal(shows('Current'), selected)
  }
  assert.ok(!shows('Built'))
  await view.press({ text: 'Current repository' })
  for (const id of ['one', 'two', 'empty', null]) {
    projectId = id
    await view.post('tracker.changed')
    assert.equal(shows('First task'), id === 'one')
    assert.equal(shows('Second task'), id === 'two')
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
  rows[2].base = false
  await view.post('tracker.changed')
  assert.match(cards()[0], /Current B Built Sibling task Planned Parent task Built/)
  rows[3].selected = false
  snapshot.projectId = 'one'
  await view.post('tracker.changed')
  assert.ok(!view.find({ text: 'Base' }))
  assert.equal(cards().length, 3)
  assert.deepEqual(headings(), ['All worktrees', 'Repo · one', 'Repo · two', 'Repository · three'])
  await view.unmount()
})
