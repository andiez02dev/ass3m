import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const html = readFileSync(new URL('./sidebar.html', import.meta.url), 'utf8')
const { mountSidebar } = await import('./sidebar.mjs')
const noBridge = 'Open ASS3M in the Orca desktop app.'
const task = {
  state: 'task', name: 'release-work', repo: 'storefront', branch: 'release-work',
  ticket: 'AND-34', title: 'Schedule reports', stage: { label: 'Verify', position: 4 },
  phase: 'Built', owner: false, next: 'QA Tester — next action', review: null, qa: null, agents: []
}
const agent = (name, state = 'working', label = 'Working') => ({ name, state, label })

class Element {
  children = []
  attrs = {}
  dataset = {}
  handlers = {}
  constructor(tag) { this.tag = tag }
  append(...children) { this.children.push(...children) }
  prepend(...children) { this.children.unshift(...children) }
  replaceChildren(...children) { this.children = children }
  set textContent(text) { this.replaceChildren(text) }
  get textContent() { return this.children.map(child => child instanceof Element ? child.textContent : String(child)).join('') }
  setAttribute(key, value) { this.attrs[key] = String(value) }
  getAttribute(key) { return this.attrs[key] ?? null }
  removeAttribute(key) { delete this.attrs[key] }
  addEventListener(type, handler) { this.handlers[type] = handler }
  focus() { document.activeElement = this }
  press() { return this.handlers.click() }
}

const descendants = node => [node, ...node.children.filter(child => child instanceof Element).flatMap(descendants)]
const byClass = (node, name) => descendants(node).filter(child => child.className?.split(' ').includes(name))
const tick = () => Promise.resolve()
function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

async function withSidebar(model, check, { connected = true } = {}) {
  const controls = Object.fromEntries([...html.matchAll(/<(\w+) ([^>]*\bid="([^"]+)"[^>]*)>/g)].map(([, tag, attrs, id]) => {
    const node = new Element(tag)
    node.hidden = /\bhidden\b/.test(attrs)
    node.id = id
    return [id, node]
  }))
  const fake = {
    querySelector: selector => controls[selector.slice(1)],
    createElement: tag => new Element(tag),
    createElementNS: (_namespace, tag) => new Element(tag)
  }
  let subscribed
  const calls = []
  const bridge = {
    read: () => model,
    open: () => ({ ok: true }),
    on(event, listener) {
      calls.push(['on', event])
      subscribed = listener
    },
    request(...args) {
      calls.push(args)
      if (args[0] === 'tracker.sidebar') return bridge.read()
      if (args[0] === 'tracker.openTab') return bridge.open()
      throw Error('Unexpected request: ' + args)
    }
  }
  const previous = { document: globalThis.document, window: globalThis.window }
  try {
    globalThis.document = fake
    globalThis.window = connected ? { orca: { plugin: bridge } } : {}
    mountSidebar()
    await tick()
    const { content, name, repo, retry, feedback, 'full-view': full } = controls
    await check({
      content, name, repo, retry, feedback, full, bridge, calls, controls, fake,
      async show(next) {
        bridge.read = () => next
        await subscribed()
      },
      change: () => subscribed()
    })
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key]
      else globalThis[key] = value
    }
  }
}

test('T14: the unconnected HTML panel tells users to open the desktop app', async () => {
  await withSidebar(task, ({ content, full, retry, calls }) => {
    assert.equal(content.textContent, noBridge)
    assert.ok(full.hidden && retry.hidden)
    assert.deepEqual(calls, [])
  }, { connected: false })
  assert.match(html, /id="full-view" hidden/)
  assert.ok(html.includes(`onerror="document.querySelector('#content').textContent = '${noBridge}'"`))
})

test('T23: Next step keeps the author’s words, removing only structured records', async () => {
  const sha = '3f9c2b7' + '4'.repeat(33)
  const cases = [
    [`QA Tester — run D1-D7, D9 and D10 on \`${sha}\`; .flow/tester-request-1.md, report \`test-report-1.md\``,
      'QA Tester', 'Run D1-D7, D9 and D10 on 3f9c2b7'],
    ['Builder — build it; .flow/a.md; Owner — answer Q5', 'Builder, also Owner', 'Build it'],
    ['Builder — a; Builder — b', 'Builder', 'A; Builder — b'],
    ['Builder — a; Builder — b; Owner — c; QA Tester — d; Owner — e', 'Builder, also Owner, QA Tester', 'A; Builder — b'],
    ['Builder — keep `a; Owner — literal` intact', 'Builder', 'Keep a; Owner — literal intact'],
    ['Builder — keep `a; Owner — b', 'Builder', 'Keep `a; Owner — b'],
    ...['; report', '; on', '; Q5', '; no merge approved', '; push/PR', '; `deploy`', '; .flow/a.md not ready',
      '; (.flow/a.md)', '; [two words](.flow/a.md)', '; `.flow/my file.md`', '; then Tech Lead — go',
      '; https://example.com/a.md', '; D4', ';'].map(suffix =>
      ['Builder — build' + suffix, 'Builder', 'Build' + suffix.replaceAll('`', '')]),
    ['Builder — build; task_a; report a.md, dispatch and `ctx_afa`', 'Builder', 'Build'],
    ['Builder — .flow/a.md', 'Builder', '.flow/a.md'],
    ['Builder — `review` the diff', 'Builder', 'review the diff'],
    ['Builder — docs/x.md needs work', 'Builder', 'docs/x.md needs work'],
    ...['then Builder — x', 'builder — x', 'Builder — ;', 'Builder — ;.flow/a.md', 'Builder —',
      'Plan for refs/heads/another: Builder — build it', 'unstructured `text`'].map(line => [line, null, line])
  ]
  await withSidebar(task, async ({ content, show }) => {
    for (const [next, roles, expected] of cases) {
      await show({ ...task, next })
      const section = byClass(content, 'next-step')[0]
      assert.equal(section.children[0].textContent, roles ? 'Next · ' + roles : 'Next step', next)
      const body = byClass(section, 'step')[0]
      assert.equal(body.textContent, expected, next)
      assert.equal(body.title, next)
    }
  })
})

test('T14 T16: each state has its own message and only the allowed controls', async () => {
  assert.ok(html.includes('>Shared across windows<'))
  assert.ok(html.includes('Every window shows the worktree that is active in Orca. This window may have another one open.'))
  assert.match(html, /id="feedback" role="status"/)
  assert.doesNotMatch(html, /<a[ >]|\btabindex=/i)
  await withSidebar({ state: 'loading', name: 'worktree A' }, async ({
    show, change, content, full, retry, name, bridge, controls, calls
  }) => {
    assert.deepEqual(calls, [['on', 'sidebar.changed'], ['tracker.sidebar']])
    assert.equal(name.textContent, 'worktree A')
    assert.equal(content.textContent, 'Loading task…')
    const states = [
      [{ state: 'loading', name: 'worktree B' }, 'Loading task…'],
      [{ state: 'no-task', name: 'worktree B' }, 'No ASS3M task in this worktree'],
      [{ state: 'unresolved', name: 'worktree B', reason: 'List unavailable' }, "Can't show this worktree's taskList unavailable"],
      [{ state: 'tracker', name: 'ASS3M' }, 'Select a worktree to see its task'],
      [task, task.title]
    ]
    const interactive = () => Object.values(controls).flatMap(descendants).filter(node =>
      ['a', 'button', 'input', 'select', 'textarea'].includes(node.tag) || node.attrs.tabindex !== undefined
      || Object.keys(node.handlers).length)
    for (const [model, message] of states) {
      await show(model)
      assert.equal(name.textContent, model.name)
      assert.ok(content.textContent.includes(message), model.state)
      assert.deepEqual(interactive(), [full, retry])
      assert.ok(!full.hidden && retry.hidden)
      await full.press()
    }
    bridge.read = () => { throw Error('read unavailable') }
    await change()
    assert.equal(content.textContent, "Couldn't load the task")
    assert.ok(name.hidden && !retry.hidden && !full.hidden)
    await retry.press()
    assert.ok(calls.slice(1).every(args => args.length === 1 && ['tracker.sidebar', 'tracker.openTab'].includes(args[0])))
  })
})

test('T15 T25: the snapshot reads in approved order with text results and stage', async () => {
  await withSidebar({ ...task, agents: [agent('QA Tester', 'needs'), agent('Tech Lead')], review: 'Passed', qa: 'Failed' },
    async ({ content, repo, name, show }) => {
      assert.equal(repo.textContent, task.repo)
      assert.equal(name.textContent, task.name)
      let offset = -1
      for (const text of ['Needs you', 'QA Tester is waiting', 'AND-34', task.title, 'Verify', 'Built', '4 of 6',
        'Next · QA Tester', 'Next action', 'Review: Passed', 'QA: Failed', 'Other agents', 'Tech Lead', 'Working']) {
        const index = content.textContent.indexOf(text, offset + 1)
        assert.ok(index > offset, text)
        offset = index
      }
      const steps = byClass(content, 'steps')[0]
      assert.equal(steps.attrs['aria-hidden'], 'true')
      assert.equal(steps.children.length, 6)
      assert.equal(byClass(content, 'task')[0].dataset.stage, 'verify')
      await show({ ...task, name: 'and-34-reports', stage: { label: 'Unknown', position: 0 } })
      assert.match(content.textContent, /Stage unknown/)
      assert.doesNotMatch(content.textContent, /AND-34|Review:|QA:/)
      assert.equal(byClass(content, 'bar').length, 0)
      assert.equal(byClass(content, 'task')[0].dataset.stage, undefined)
    })
})

test('T17: late reads and failures cannot overwrite newer content, and identical models do not redraw', async () => {
  const oldReply = deferred()
  await withSidebar(oldReply.promise, async ({ content, name, full, change, show, fake, bridge }) => {
    full.focus()
    const loading = { state: 'loading', name: 'worktree B' }
    await show(loading)
    assert.equal(name.textContent, 'worktree B')
    oldReply.resolve(task)
    await tick()
    assert.equal(content.textContent, 'Loading task…')
    const oldFailure = deferred()
    bridge.read = () => oldFailure.promise
    const stale = change()
    const current = { ...task, name: 'worktree B', title: 'B task' }
    await show(current)
    oldFailure.reject(Error('late failure'))
    await stale
    const cards = content.children
    assert.equal(name.textContent, current.name)
    assert.ok(content.textContent.includes(current.title))
    assert.equal(fake.activeElement, full)
    await show({ ...current })
    assert.equal(content.children, cards)
  })
  await withSidebar({ ...task, title: 'Current on reopen' }, ({ content, calls }) => {
    assert.match(content.textContent, /Current on reopen/)
    assert.deepEqual(calls, [['on', 'sidebar.changed'], ['tracker.sidebar']])
  })
})

test('T17: Full view is single-flight across updates and retry preserves or hands off focus', async () => {
  await withSidebar(task, async ({ full, retry, calls, change, show, bridge, fake, feedback, content }) => {
    const opening = deferred()
    bridge.open = () => opening.promise
    full.focus()
    const open = full.press()
    await full.press()
    await show({ ...task, title: 'Updated task' })
    await full.press()
    assert.equal(full.getAttribute('aria-busy'), 'true')
    assert.equal(fake.activeElement, full)
    assert.equal(calls.filter(([request]) => request === 'tracker.openTab').length, 1)
    opening.resolve({ ok: true })
    await open
    assert.equal(feedback.textContent, 'Full view is open. It may be in another window.')
    assert.equal(full.getAttribute('aria-busy'), null)
    bridge.open = () => ({ ok: false, message: 'Could not open Tracker' })
    await full.press()
    assert.equal(feedback.textContent, 'Could not open Tracker')
    bridge.open = () => { throw Error('opener unavailable') }
    await full.press()
    assert.match(feedback.textContent, /could not open Full view/)
    await show(task)
    assert.equal(feedback.textContent, '')
    bridge.read = () => { throw Error('read unavailable') }
    await change()
    retry.focus()
    await retry.press()
    assert.equal(content.textContent, "Couldn't load the task")
    assert.equal(fake.activeElement, retry)
    assert.ok(!retry.hidden)
    bridge.read = () => task
    await retry.press()
    assert.ok(retry.hidden)
    assert.equal(fake.activeElement, full)
  })
})

test('T18: model and opener markup remains text with no extra elements or destinations', async () => {
  const hostile = field => `<img src="https://example.com/${field}">`
  const hazard = Object.fromEntries(['name', 'repo', 'ticket', 'title', 'phase', 'next', 'review', 'qa'].map(key => [key, hostile(key)]))
  const hostileTask = {
    ...task, ...hazard, stage: { label: hostile('stage'), position: 4 },
    agents: [agent('Builder'), agent(hostile('agent'), hostile('state'), hostile('label'))]
  }
  await withSidebar(hostileTask, async ({ content, name, repo, full, feedback, show, bridge }) => {
    assert.equal(name.textContent, hazard.name)
    assert.equal(repo.textContent, hazard.repo)
    for (const field of ['ticket', 'title', 'phase', 'next', 'review', 'qa', 'stage', 'agent', 'label']) {
      assert.ok(content.textContent.includes(hostile(field)), field)
    }
    assert.equal(byClass(content, 'step')[0].title, hazard.next)
    assert.equal(descendants(content).filter(node => node.tag === 'li').at(-1).dataset.state, hostile('state'))
    const tree = descendants(content)
    assert.deepEqual(tree.filter(node => node.tag === 'img').map(node => node.src), ['./assets/sidebar-avatars/builder.svg'])
    assert.ok(tree.every(node => node.tag !== 'a' && !node.href && !node.attrs.href))
    bridge.open = () => ({ ok: false, message: hostile('opener') })
    await full.press()
    assert.equal(feedback.textContent, hostile('opener'))
    await show({ state: 'unresolved', reason: hostile('reason') })
    assert.ok(content.textContent.includes(hostile('reason')))
    assert.ok(!descendants(content).some(node => node.tag === 'img'))
  })
})

test('T21: only owner flag and waiting or failed agents raise Needs you', async () => {
  const held = 'Plan for refs/heads/other: Owner — approve Q5'
  const cases = [
    [{ owner: true, next: 'Owner — approve it; Builder — run tests' }, 'Needs you, also Builder', 'Approve it'],
    [{ owner: true, next: 'Owner' }, 'Needs you', 'Owner'],
    [{ next: 'Owner —' }, '', 'Owner —'],
    [{ next: 'Builder — build it; Owner — answer' }, '', 'Build it'],
    [{ next: 'Builder — build it', agents: [agent('Tech Lead', 'needs')] }, 'Needs you', 'Build it', 'Tech Lead is waiting'],
    [{ owner: true, next: 'Owner — decide', agents: [agent('Builder', 'failed')] }, 'Needs you', 'Decide', 'Builder failed'],
    [{ next: held }, '', held],
    [{ next: held, agents: [agent('claude', 'needs')] }, 'Needs you', held, 'Agent with no known role (claude) is waiting'],
    [{ next: 'Plan for refs/heads/other: Next step not recorded' }, '', 'Plan for refs/heads/other: Next step not recorded'],
    [{ next: 'Plan file unsafe' }, '', 'Plan file unsafe'],
    [{ next: 'Next step not recorded' }, '', 'Next step not recorded'],
    [{ agents: null }, '', 'Next action']
  ]
  await withSidebar(task, async ({ content, show }) => {
    for (const [overrides, heading, step, wait] of cases) {
      await show({ ...task, ...overrides })
      const attention = byClass(content, 'needs-card')[0]
      assert.equal(attention?.children[0].textContent ?? '', heading)
      const body = byClass(content, 'step')[0]
      assert.equal(body.textContent, step)
      assert.equal(body.title, overrides.next ?? task.next)
      if (wait) assert.ok(attention.textContent.includes(wait))
      if (!overrides.agents?.length) assert.ok(content.textContent.includes(overrides.agents === null
        ? 'Agent status unavailable' : 'No agents in this worktree'))
    }
  })
})

test('T22: only the four exact role names select portraits, preserving row identity and order', async () => {
  const roles = ['Tech Lead', 'Builder', 'Code Reviewer', 'QA Tester']
  const unknowns = ['builder', 'Tech lead', 'Builder ', 'constructor', 'claude', 'codex', 'agent', 'codex']
  await withSidebar({
    ...task, agents: [agent('Builder', 'needs'), ...roles.map(role => agent(role)), ...unknowns.map(name => agent(name))]
  }, ({ content }) => {
    const [waiting, ...rows] = descendants(content).filter(child => child.tag === 'li')
    assert.equal(waiting.textContent, 'Builder is waiting')
    assert.equal(waiting.children[0].src, './assets/sidebar-avatars/builder.svg')
    assert.match(content.textContent, /Other agents/)
    const known = rows.slice(0, roles.length)
    assert.deepEqual(known.map(row => row.children[1].textContent), roles)
    assert.deepEqual(known.map(row => row.children[0].src),
      ['lead', 'builder', 'reviewer', 'tester'].map(key => `./assets/sidebar-avatars/${key}.svg`))
    assert.ok(known.every(row => row.children[0].alt === ''))
    const unknown = rows.slice(roles.length)
    assert.equal(unknown.length, unknowns.length)
    assert.ok(unknown.every(row => row.children[0].className === 'portrait neutral'))
    assert.deepEqual(unknown.map(row => row.children[1].textContent),
      unknowns.map(name => 'Role unknown' + (name === 'agent' ? '' : name)))
  })
})
