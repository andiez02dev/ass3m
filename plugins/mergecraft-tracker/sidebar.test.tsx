import { assert, mockHost, mount, test, type TreeSnapshot } from 'orca/testing'
import * as panel from './sidebar.jsx'
import { scenarios, task } from './sidebar.check.ts'

test('sidebar T14 shows the active worktree and shared label while loading', async () => {
  const host = mockHost({ requests: { 'tracker.sidebar': { state: 'loading', name: 'demo-worktree' } } })
  const view = await mount(panel, { host })
  try {
    assert.ok(view.find({ text: 'Active in Orca' }))
    assert.ok(view.find({ text: 'demo-worktree' }))
    assert.ok(view.find({ text: 'Shared by all windows. This window may show another worktree.' }))
    assert.ok(view.find({ type: 'Spinner', label: 'Loading task…' }))
    assert.ok(view.find({ type: 'Button', text: 'Full view' }))
  } finally {
    await view.unmount()
  }
})

function nodes(tree: TreeSnapshot | string | null): TreeSnapshot[] {
  if (!tree || typeof tree === 'string') return []
  return [tree, ...(tree.children ?? []).flatMap(nodes)]
}

const lead = scenarios['agent-wait'].agents[0]
const held = { ...task, owner: false, next: 'Plan for refs/heads/other', agents: [] }
const both = { ...scenarios['owner-wait'], agents: [lead] }
const unsafe = { ...held, next: 'Plan file unsafe' }
const shared = 'Shared by all windows. This window may show another worktree.'

test('sidebar T14 T15 T16 all states expose only Full view and the failed-read retry', async () => {
  for (const [fixture, message] of [
    [scenarios.loading, 'Loading task…'],
    [scenarios['no-task'], 'No ASS3M task found'],
    [scenarios.unresolved, 'Orca workspace list unavailable.'],
    [scenarios.tracker, 'Select a worktree to see its task'],
    [task, task.title],
    [both, both.title],
    [held, held.title],
    [unsafe, unsafe.title],
    [null, "Couldn't load the task"]
  ] as const) {
    let current = fixture
    const host = mockHost({ requests: {
      'tracker.sidebar': () => {
        if (!current) throw Error('Could not read')
        return current
      },
      'tracker.openTab': { ok: true }
    } })
    const view = await mount(panel, { host })
    try {
      assert.ok(view.find({ text: 'Active in Orca' }))
      assert.ok(view.find({ text: shared }))
      if (message === 'Loading task…') assert.ok(view.find({ type: 'Spinner', label: message }))
      else assert.ok(view.find({ text: message }), message)
      const tree = nodes(view.tree())
      assert.ok(!tree.some(node => node.type === 'Link' || node.props?.href))
      assert.deepEqual(tree.filter(node => Object.keys(node.props ?? {}).some(key => /^on[A-Z]/.test(key)))
        .map(node => node.type), fixture ? ['Button'] : ['Button', 'Button'])
      assert.equal(view.findAll({ type: 'Button' }).length, fixture ? 1 : 2)
      await view.post('sidebar.changed', null)
      await view.press({ type: 'Button', text: 'Full view' })
      if (!fixture) {
        current = scenarios['no-task']
        await view.press({ type: 'Button', text: 'Try again' })
        assert.ok(view.find({ text: 'No ASS3M task found' }))
      }
      assert.deepEqual(host.calls.map(({ method, params }) => {
        const { name, input } = params as { name: string; input?: unknown }
        assert.equal(input, undefined)
        assert.equal(method, 'plugin.request')
        return name
      }), ['tracker.sidebar', 'tracker.sidebar', 'tracker.openTab', ...(!fixture ? ['tracker.sidebar'] : [])])
      assert.deepEqual(view.errors, [])
      assert.deepEqual(view.warnings, [])
      assert.deepEqual(view.refusals, [])
    } finally {
      await view.unmount()
    }
  }
})

test('sidebar T15 T18 T21 shows progress, attention and next steps without controls', async () => {
  let current = scenarios['long-names']
  const host = mockHost({ requests: { 'tracker.sidebar': () => current } })
  const view = await mount(panel, { host })
  try {
    assert.ok(view.find({ text: current.name }))
    assert.ok(view.find({ text: current.title }))
    assert.ok(view.find({ type: 'Progress', label: 'Plan 2/6 · Planned' }))
    assert.ok(view.find({ type: 'Badge', text: 'Working' }))
    for (const [model, waits, showsNext] of [
      [scenarios['owner-wait'], true, false],
      [scenarios['agent-wait'], true, true],
      [both, true, false],
      [{ ...task, agents: [{ name: 'Builder', state: 'failed', label: 'Failed' }] }, true, true],
      [{ ...held, next: 'Plan for refs/heads/other: Owner — approve' }, false, true],
      [held, false, true],
      [{ ...held, agents: [lead] }, true, true],
      [unsafe, false, true],
      [{ ...held, next: 'Next step not recorded' }, false, true],
      [{ ...task, agents: null }, false, true]
    ] as const) {
      current = model
      await view.post('sidebar.changed', null)
      const tree = nodes(view.tree())
      assert.equal(tree.some(node => node.props?.title === 'Waiting for you'), waits)
      assert.equal(Boolean(view.find({ text: 'Next' })), showsNext)
      if (model.owner) assert.ok(view.find({ text: model.next }))
      if (model.agents === null) {
        assert.ok(view.find({ text: 'Agent status unavailable' }))
        assert.equal(view.findAll({ type: 'Badge' }).length, 0)
      } else if (model.agents.length === 0) assert.ok(view.find({ text: 'No agents' }))
    }
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
  } finally {
    await view.unmount()
  }
})

test('sidebar T14 T17 replaces the name and task together and ignores late reads', async () => {
  const settledTask = { ...task, name: 'next-worktree', title: 'Next worktree task' }
  let next = () => task as unknown
  const host = mockHost({ requests: { 'tracker.sidebar': () => next() } })
  const view = await mount(panel, { host })
  try {
    for (const fail of [false, true]) {
      let finish: () => void
      let start: () => void
      const started = new Promise<void>(resolve => { start = resolve })
      next = () => new Promise((resolve, reject) => {
        finish = () => fail ? reject(Error('Old request failed')) : resolve(task)
        start()
      })
      const older = view.post('sidebar.changed', null)
      await started
      next = () => settledTask
      const newer = view.post('sidebar.changed', null)
      finish!()
      await Promise.all([older, newer])
      assert.ok(view.find({ text: settledTask.name }))
      assert.ok(view.find({ text: settledTask.title }))
      assert.equal(view.find({ text: task.name }), null)
      assert.equal(view.find({ text: task.title }), null)
      assert.equal(view.find({ text: "Couldn't load the task" }), null)
    }
  } finally {
    await view.unmount()
  }
})

test('sidebar T17 keeps opener feedback in one mount and fetches current data on remount', async () => {
  let current = task
  let open = () => ({ ok: true }) as unknown
  const host = mockHost({ requests: { 'tracker.sidebar': () => current, 'tracker.openTab': () => open() } })
  const first = await mount(panel, { host })
  const success = 'Full view is open. It may be in another window.'
  await first.press({ text: 'Full view' })
  assert.ok(first.find({ text: success }))
  open = () => ({ ok: false, message: 'Editor unavailable' })
  await first.press({ text: 'Full view' })
  assert.ok(first.find({ text: 'Editor unavailable' }))
  assert.equal(first.find({ text: success }), null)
  current = { ...task, name: 'New worktree' }
  await first.post('sidebar.changed', null)
  assert.equal(first.find({ text: 'Editor unavailable' }), null)

  let start: () => void
  let finish: (result: unknown) => void
  const started = new Promise<void>(resolve => { start = resolve })
  open = () => new Promise(resolve => { finish = resolve; start() })
  const pending = first.press({ text: 'Full view' })
  await started
  await first.unmount()
  finish!({ ok: true })
  await pending

  current = { ...task, name: 'Current on reopen' }
  const reopened = await mount(panel, { host })
  try {
    assert.ok(reopened.find({ text: 'Current on reopen' }))
    assert.equal(reopened.find({ text: success }), null)
    assert.ok(reopened.find({ text: 'Full view' }))
    assert.equal(host.callsOf('plugin.request').filter(call =>
      (call as { name: string }).name === 'tracker.sidebar').length, 3)
  } finally {
    await reopened.unmount()
  }
})
