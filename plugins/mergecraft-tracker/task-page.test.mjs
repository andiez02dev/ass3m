import assert from 'node:assert/strict'
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { Element, descendants, byClass } from './dom.fixture.mjs'
import { taskModel } from './task.mjs'
import { stageFor } from './stages.mjs'
import { renderTask } from './task-page.js'

globalThis.document = {
  createElement: tag => new Element(tag),
  createElementNS: (_, tag) => new Element(tag)
}

const model = (row = {}, input) => taskModel({
  id: 'w', projectId: 'p', name: 'work', branch: 'feature/task', stage: 'build', agents: [], ...row
}, input)
const render = (task, selected, run = () => {}) => renderTask(task, { run, pending: () => false }, selected).page
const tags = (node, tag) => descendants(node).filter(child => child.tag === tag)
const steps = page => tags(page, 'button').filter(b => b.dataset.stage)
const current = page => steps(page).filter(b => b.getAttribute('aria-current') === 'step').map(b => b.dataset.stage)
const pressed = page => steps(page).filter(b => b.getAttribute('aria-pressed') === 'true').map(b => b.dataset.stage)

test('T1: one ordered workflow separates selection from progress', () => {
  const page = render(model(), 'plan')
  assert.deepEqual(steps(page).map(b => b.dataset.stage), ['intake', 'plan', 'build', 'verify', 'review', 'ship'])
  assert.deepEqual(tags(page, 'nav').map(n => n.getAttribute('aria-label')), ['Workflow'])
  assert.equal(tags(tags(page, 'nav')[0], 'ol').length, 1)
  assert.deepEqual(current(page), ['build'])
  assert.deepEqual(pressed(page), ['plan'])
  assert.match(page.textContent, /Past stage/)
  for (const stage of ['unknown', null]) {
    const unknown = render(model({ stage }))
    assert.deepEqual(current(unknown), [])
    assert.equal(steps(unknown).filter(b => b.textContent.includes('Unknown')).length, 6)
  }
})

const fold = (page, name) => tags(page, 'details').find(d => d.children[0].textContent.startsWith(name))
const control = (page, label) => tags(page, 'button').find(b => b.textContent === label)
const head = 'a'.repeat(40)
const sha = 'b'.repeat(40)
const files = (...names) => names.map(name => ({ name, at: 500 }))

test('T4: header shows task context and known tree status, Git details keeps full values', () => {
  for (const dirty of [true, false, null]) {
    const page = render(model({ id: 'workspace-id', projectId: 'repo-id', project: 'web', linked: false },
      { plan: 'Ticket: AND-35\nRound: 2\nBase SHA: ' + sha, git: { head, dirty } }))
    const header = tags(page, 'header')[0]
    assert.match(header.textContent, /Primary checkout.*AND-35.*web.*feature\/task.*HEAD aaaaaaa.*Round 2/)
    assert.doesNotMatch(header.textContent, /aaaaaaaa|workspace-id|repo-id/)
    assert.equal(header.textContent.includes('Clean'), dirty === false)
    assert.equal(header.textContent.includes('Uncommitted changes'), dirty === true)
    assert.ok(control(header, 'Layout').disabled)
    const git = fold(page, 'Git details')
    assert.ok(!git.open)
    assert.match(git.textContent, /HEAD SHA.*Base.*Repo identityNot recorded/)
    for (const value of [head, sha, 'workspace-id', 'repo-id', 'Last reviewed']) assert.ok(git.textContent.includes(value))
  }
})

const pane = (title, terminalId, state = 'working', label = 'Working') =>
  ({ title, terminalId, role: title.split(' · ')[0].toLowerCase(), cli: 'codex', state, label, since: 10 })
const builder = pane('Builder · main', 'first')
const second = pane('Builder · spare', 'second', 'done', 'Done')
const approval = 'approve the production deployment; PR #2092 is merged'
const outdated = { verdict: 'PASS', state: 'outdated', sha, file: 'review-r1.md' }
const reviewTask = (review = outdated, row = {}) => model({
  review, stage: stageFor({ phase: 'review-pass', review }), owner: true, next: 'Owner — ' + approval, ...row
}, { git: { head }, plan: 'Last reviewed SHA: ' + 'c'.repeat(40), files: files('review-r1.md', 'plan.md') })

test('T5: the plan owns the pending action and the report describes its own commit', () => {
  const calls = []
  const page = render(reviewTask(), null, (...args) => calls.push(args))
  assert.ok(page.textContent.includes(approval))
  assert.match(page.textContent, /Waiting for you.*PASS out of date.*PASS covers bbbbbbb. HEAD is now aaaaaaa/)
  assert.deepEqual(current(page), ['review'])
  assert.match(steps(page)[5].textContent, /ShipNot yet/)
  assert.doesNotMatch(page.textContent, /Waits for you/)
  control(page, 'Open review-r1.md').press()
  assert.deepEqual(calls, [['tracker.openFile', { workspaceId: 'w', name: 'review-r1.md' }]])
  assert.match(fold(page, 'Git details').textContent, /Reviewed SHA[b]{40}Last reviewed \(plan\)[c]{40}/)
  const passed = render(reviewTask({ ...outdated, sha: head, state: 'current' }))
  assert.deepEqual(current(passed), ['ship'])
  assert.match(passed.textContent, /PASS covers aaaaaaa, the current HEAD/)
  for (const commit of [head, head.slice(0, -1) + 'b']) {
    const changes = render(reviewTask({ ...outdated, verdict: 'CHANGES', sha: commit, state: 'unverified' }))
    assert.match(changes.textContent, /Changes requested.*The review of aaaaaaa asks for changes/)
    assert.equal(changes.textContent.includes('HEAD is now'), commit !== head)
  }
  const unreadable = render(reviewTask({ state: 'unverified', reason: 'The review report could not be read.' }))
  assert.match(unreadable.textContent, /The review report could not be read/)
  assert.equal(tags(byClass(unreadable, 'task-review')[0], 'button').length, 0)
  for (const file of ['review.md', 'review-r2.md']) {
    const mismatch = render(reviewTask({ ...outdated, file }))
    assert.match(mismatch.textContent, /PASS covers bbbbbbb/)
    assert.equal(tags(byClass(mismatch, 'task-review')[0], 'button').length, 0)
  }
})

test('T5: agent waits coexist with a next step or a held read-only Owner request', () => {
  const agents = [pane('Builder · live', 'a', 'needs', 'Needs you'), pane('Lead · live', 'b', 'failed', 'Failed')]
  for (const sessions of [[], agents]) {
    const page = render(model({ agents: sessions, next: 'Builder — add tests' }))
    assert.match(page.textContent, /Next stepBuilder — add tests/)
    if (sessions.length) assert.match(page.textContent, /Waiting for you.*Needs you.*Failed.*Next step/)
  }
  const held = render(model({ agents, binding: { state: 'held', reason: 'Plan for another branch' },
    heldNext: 'Owner — approve', next: 'Plan for another branch: Owner — approve' }))
  assert.match(held.textContent, /Waiting for you.*Needs you.*Owner — approve.*read-only.*Plan for another branch/)
  assert.doesNotMatch(held.textContent, /Next step|Open plan.md/)
})

const detail = page => byClass(page, 'task-detail')[0]
const sessions = page => fold(page, 'All sessions')
const cards = node => byClass(node, 'task-agent')
const chat = { title: 'Notes', cli: 'codex', role: 'codex', sessionId: 'chat', state: 'done', label: 'Done' }

test('T3: stage owners, active roles and all sessions keep their own targets', () => {
  const calls = []
  const run = (...args) => calls.push(args)
  const task = model({ agents: [builder, second, chat] }, { files: files('test-report-1.md') })
  const page = render(task, null, run)
  assert.match(detail(page).textContent, /BuilderWorking.*1 more Builder session in All sessions/)
  assert.equal(cards(detail(page)).length, 1)
  const all = sessions(page)
  assert.match(all.textContent, /All sessions \(3\).*3 not open.*Open in Orca.*Builder · spare/)
  const focus = control(detail(page), 'Focus')
  const targets = tags(all, 'button').filter(b => b.textContent === 'Focus')
  assert.equal(targets.length, 2)
  assert.notEqual(focus.dataset.focusKey, targets[0].dataset.focusKey)
  assert.match(targets[1].getAttribute('aria-label'), /Builder · spare/)
  focus.press()
  targets[1].press()
  control(all, 'Open worktree').press()
  const verify = detail(render(task, 'verify', run))
  const tester = cards(verify)[1]
  assert.match(tester.textContent, /QA TesterNot open.*test-report-1.md/)
  control(tester, 'Open').press()
  assert.deepEqual(calls, [
    ['tracker.focus', { terminalId: 'first' }], ['tracker.focus', { terminalId: 'second' }],
    ['tracker.focus', { workspaceId: 'w' }], ['tracker.openFile', { workspaceId: 'w', name: 'test-report-1.md' }]
  ])
  const active = detail(render(model({ stage: 'plan', agents: [builder] })))
  assert.deepEqual(cards(active).map(c => c.dataset.role), ['lead', 'builder'])
  const both = model({ stage: 'verify', agents: [builder, second, pane('Tester · 1', 't1'), pane('Tester · 2', 't2')] })
  assert.match(detail(render(both)).textContent, /1 more Builder session.*1 more QA Tester session/)
})

test('T11: only explicit ASS3M roles use their own Pixel Art portrait, including unopened roles', () => {
  for (const [role, stage] of [['lead', 'plan'], ['builder', 'build'], ['tester', 'verify'], ['reviewer', 'review']]) {
    for (const agents of [[], [pane(role + ' · task', role)]]) {
      const page = render(model({ stage, agents }))
      for (const area of [detail(page), sessions(page)]) {
        const card = cards(area).find(c => c.dataset.role === role)
        const [image] = tags(card, 'img')
        assert.equal(image.src, './assets/sidebar-avatars/' + role + '.svg')
        assert.deepEqual([image.alt, image.width, image.height], ['', 48, 48])
      }
    }
  }
  for (const role of ['codex', null, 'constructor', 'lead']) {
    const page = render(model({ agents: [{ ...chat, role, cli: role || 'other' }] }))
    const card = cards(sessions(page))[0]
    assert.ok(card.textContent.includes(role || 'other'))
    assert.match(card.textContent, /Role unknown/)
    assert.equal(tags(card, 'img').length, 0)
    assert.ok(tags(card, 'svg').length)
  }
})

test('T6: activity groups by session and state, preserves alerts, and leaves history intact', () => {
  const event = (at, text, key) => ({ source: 'Agent', name: 'Builder', at, text, key })
  const events = ['Working', 'Needs you', 'Working', 'Failed', 'Working'].map((text, i) => event(i * 10, text, 'one'))
  const commits = [{ sha, at: 25, subject: 'build commit' }]
  const input = { events, git: { commits }, files: [{ name: 'builder-request.md', at: 15 }] }
  const page = render(model({ agents: [builder] }, input))
  const recent = node => byClass(detail(node), 'task-event').map(e => e.textContent)
  assert.equal(recent(page).length, 5)
  assert.match(recent(page).join(' '), /Builder · Working ×3.*Failed.*build commit.*builder-request.md.*Needs you/)
  assert.doesNotMatch(detail(render(model({}, input), 'plan')).textContent, /build commit|builder-request.md|Builder · Working/)
  events.push(event(50, 'Working', 'two'), event(60, 'Working'), event(70, 'Working'))
  const many = render(model({ agents: [builder, second] }, input))
  const rows = recent(many)
  assert.equal(rows.length, 6)
  assert.equal(rows.filter(r => r.includes('Working')).length, 4)
  assert.match(rows.join(' '), /Working ×3.*Failed.*Needs you/)
  const history = fold(many, 'Activity history')
  assert.equal(byClass(history, 'task-event').length, 10)
  assert.match(history.textContent, /Agent 8.*\.flow 1.*Git 1.*build commit.*builder-request.md/)
  assert.doesNotMatch(history.textContent, /×/)
  assert.ok(control(detail(many), 'Show all in Activity history'))
})

test('T6: recent activity names omitted alerts and counts each event', () => {
  const wait = 'Needs you', failure = 'Failed'
  for (const [newer, older, expected] of [
    [wait, [[failure, 'old']], 'Not shown: 1 failed'],
    [failure, [[wait, 'old']], 'Not shown: 1 needs you'],
    [wait, [[wait, 'old-wait'], [failure, 'old-fail'], [failure, 'old-fail']], 'Not shown: 2 failed · 1 needs you'],
    [failure, [], null],
    [wait, [['Working', 'ordinary']], null]
  ]) {
    const activity = [...older, ...Array.from({ length: 6 }, (_, i) => [newer, 'new-' + i])]
      .map(([text, key], at) => ({ source: 'Agent', name: 'Builder', at, text, key }))
    const page = render(model({}, { events: activity }))
    const link = control(detail(page), 'Show all in Activity history')
    const siblings = link.parentElement.children
    assert.equal(byClass(detail(page), 'task-event').length, 6)
    assert.equal(byClass(fold(page, 'Activity history'), 'task-event').length, activity.length)
    assert.equal(link.dataset.focusKey, 'to-history')
    if (expected) assert.equal(siblings[siblings.indexOf(link) - 1].textContent, expected)
    else assert.doesNotMatch(link.parentElement.textContent, /Not shown/)
  }
})

test('T7: sparse, unavailable and nested tasks do not invent records or live status', () => {
  const empty = render(model({ stage: 'intake' }))
  assert.match(empty.textContent, /HEAD Not recorded.*Next step not recorded.*No review report found.*No plan yet/)
  assert.match(empty.textContent, /No records in .flow for this stage yet.*No activity recorded yet/)
  assert.match(sessions(empty).textContent, /Not open/)
  assert.doesNotMatch(empty.textContent, /undefined|null/)
  for (const lastAgents of [[], [builder, chat]]) {
    const page = render(model({ agents: null, lastAgents }))
    assert.match(sessions(page).textContent, /Agent status unavailable/)
    assert.match(detail(page).textContent, /[Ss]tatus unavailable/)
    assert.doesNotMatch(detail(page).textContent, /BuilderWorking/)
    assert.doesNotMatch(page.textContent, /Not open|Open in Orca|undefined|null/)
    assert.equal(tags(sessions(page), 'button').length, 0)
    assert.equal(control(detail(page), 'Focus'), undefined)
  }
  const nested = render(model({ limited: 'not-root', agents: [builder], stage: null }))
  assert.match(nested.textContent, /Workspace IDw.*inside another checkout.*Builder · main/)
  assert.doesNotMatch(nested.textContent, /HEAD|Next step|Activity history|Git details/)
  assert.equal(steps(nested).length, 0)
  assert.ok(control(sessions(nested), 'Focus').disabled)
})

test('T8: all actions return busy promises for the right workspace and stale pages block them', async () => {
  const task = reviewTask(outdated, { linked: true, plan: true, agents: [pane('Builder · main', 'first', 'needs', 'Needs you'), chat] })
  const calls = []
  const page = render(task, null, async (...args) => { calls.push(args) })
  const keys = tags(page, 'button').map(b => b.dataset.focusKey)
  assert.equal(new Set(keys).size, keys.length)
  const header = tags(page, 'header')[0]
  const waits = byClass(page, 'task-waiting')[0]
  const buttons = [control(header, 'Plan'), control(header, 'Layout'), control(header, 'Open worktree'),
    control(page, 'Open review-r1.md'), control(byClass(page, 'task-record')[0], 'Open'),
    control(cards(detail(page))[0], 'Open'), control(waits, 'Open plan.md'), control(waits, 'Focus'),
    control(detail(page), 'Focus'), control(sessions(page), 'Open worktree')]
  for (const b of buttons) {
    b.press()
    assert.equal(b.getAttribute('aria-busy'), 'true')
    await Promise.resolve()
    assert.equal(b.getAttribute('aria-busy'), null)
  }
  const open = name => ['tracker.openFile', { workspaceId: 'w', name }]
  const focus = ['tracker.focus', { terminalId: 'first' }]
  const workspace = ['tracker.focus', { workspaceId: 'w' }]
  assert.deepEqual(calls, [open('plan.md'), ['tracker.action', { workspaceId: 'w', projectId: 'p', kind: 'layout' }],
    workspace, open('review-r1.md'), open('review-r1.md'), open('review-r1.md'), open('plan.md'), focus, focus, workspace])
  const stale = render({ ...task, stale: true })
  for (const b of tags(stale, 'button')) {
    const navigation = b.dataset.stage || ['Tracker', 'Show all in Activity history'].includes(b.textContent)
    assert.equal(Boolean(b.disabled), !navigation, b.dataset.focusKey)
  }
  assert.equal(tags(stale, 'summary').length, 3)
})

const settle = () => new Promise(resolve => setImmediate(resolve))
async function mount(t, initial, tasks = {}) {
  const controls = new Map()
  const calls = []
  const scrolls = []
  const rows = Object.values(tasks).map(task => ({
    id: task.workspaceId, projectId: 'project', project: 'Tasks', name: task.title, agents: [], stage: task.stage
  }))
  const snapshot = { task: initial, rows, lastSelected: { projectId: 'project' } }
  let changed
  document.querySelector = selector => {
    if (!controls.has(selector)) controls.set(selector, new Element('div'))
    return controls.get(selector)
  }
  document.createDocumentFragment = () => new Element('fragment')
  document.activeElement = null
  globalThis.HTMLInputElement = class {}
  globalThis.window = { scrollTo: (...args) => scrolls.push(args) }
  globalThis.orca = {
    document: { get: async () => ({}) },
    plugin: {
      on(event, listener) { if (event === 'tracker.changed') changed = listener },
      async request(method, input) {
        if (method === 'tracker.get') return snapshot
        if (method === 'tracker.setup') return null
        calls.push([method, input])
        if (method === 'tracker.task') {
          const id = input.workspaceId
          if (id && !tasks[id]) return { ok: false }
          snapshot.task = tasks[id] ?? null
        }
        return { ok: true }
      }
    }
  }
  // A fresh path isolates view state even when the plugin test loader reads imports as filenames.
  const copy = await mkdtemp(join(tmpdir(), 'tracker-view-'))
  t.after(() => rm(copy, { recursive: true, force: true }))
  await cp(new URL('.', import.meta.url), copy, { recursive: true })
  await writeFile(join(copy, 'package.json'), '{"type":"module"}')
  await import(pathToFileURL(join(copy, 'view.js')))
  await settle()
  return { root: controls.get('#tracker'), calls, scrolls, async refresh(task) {
    if (task) snapshot.task = task
    changed()
    await settle()
  } }
}

test('T2: immediate changes retain stage, summary, session focus and history state', async t => {
  const task = model({ agents: [builder, second] }, { files: files('plan.md') })
  const { root, refresh } = await mount(t, task)
  steps(root)[1].click()
  assert.equal(document.activeElement, steps(root)[1])
  sessions(root).children[0].click()
  await refresh({ ...task, title: 'Updated' })
  assert.match(root.textContent, /Updated/)
  assert.deepEqual(pressed(root), ['plan'])
  assert.ok(sessions(root).open)
  assert.equal(document.activeElement, sessions(root).children[0])
  control(sessions(root), 'Focus').focus()
  await refresh()
  assert.equal(document.activeElement, control(sessions(root), 'Focus'))
  sessions(root).children[0].click()
  await refresh()
  assert.ok(!sessions(root).open)
  control(root, 'Show all in Activity history').click()
  const history = fold(root, 'Activity history')
  assert.ok(history.open && history.children[0].scrolled)
  assert.equal(document.activeElement, history.children[0])
  await refresh()
  assert.ok(fold(root, 'Activity history').open)
  await refresh(model({ id: 'other', stage: 'ship' }))
  assert.deepEqual(pressed(root), ['ship'])
  assert.ok(tags(root, 'details').every(d => !d.open))
})

test('T9: list, task and back restore focus across refreshes and task changes', async t => {
  const tasks = { a: model({ id: 'a', title: 'First' }), b: model({ id: 'b', title: 'Second', stage: 'verify' }) }
  const { root, refresh } = await mount(t, null, tasks)
  for (const task of Object.values(tasks)) {
    control(root, task.title).click()
    await settle()
    assert.equal(document.activeElement, control(root, 'Tracker'))
    assert.deepEqual(pressed(root), [task.stage])
    assert.ok(!sessions(root).open)
    sessions(root).children[0].click()
    await refresh()
    assert.ok(sessions(root).open)
    control(root, 'Tracker').click()
    await settle()
    assert.equal(document.activeElement, control(root, task.title))
  }
})

test('T12: repo tabs skip unavailable worktrees, keep failed selections and switch all context', async t => {
  const band = { ticket: 'AND-35', label: 'AND-35 · 3 repos', rows: [
    { id: 'a', repoLabel: 'Web', branch: 'one', waiting: true },
    { id: 'x', repoLabel: 'Tools', unavailable: true },
    { id: 'b', repoLabel: 'API', branch: 'two' }
  ] }
  const a = model({ id: 'a', title: 'Web task', agents: [builder], next: 'A action', review: outdated }, {
    band, git: { head }, files: files('review-r1.md'), events: [{ source: 'Agent', name: 'Builder', text: 'Done' }]
  })
  const b = model({ id: 'b', title: 'API task', stage: 'verify', agents: [pane('Tester · API', 'api')], next: 'B action' },
    { band, git: { head: sha }, files: files('test-report-2.md') })
  const tasks = { a }
  const { root, calls, scrolls, refresh } = await mount(t, a, tasks)
  const tabs = () => tags(root, 'button').filter(node => node.attrs.role === 'tab')
  const selected = () => tabs().find(node => node.attrs['aria-selected'] === 'true')
  assert.deepEqual(tabs().map(tab => tab.textContent), ['Web⚑needs you', 'Tools (Not available)', 'API'])
  assert.equal(tabs()[1].attrs['aria-disabled'], 'true')
  tabs()[1].click()
  assert.equal(calls.length, 0)
  steps(root)[1].click()
  for (const summary of tags(root, 'summary')) summary.click()
  tabs()[2].click()
  await settle()
  assert.equal(document.activeElement, selected())
  await refresh()
  assert.deepEqual(pressed(root), ['plan'])
  assert.ok(tags(root, 'details').every(d => d.open))
  assert.equal(scrolls.length, 0)
  tasks.b = b
  for (const [key, id] of [['click', 'b'], ['ArrowLeft', 'a'], ['ArrowRight', 'b'], ['Home', 'a'], ['End', 'b']]) {
    if (key === 'click') tabs()[2].click()
    else selected().handlers.keydown({ key, preventDefault() {} })
    await settle()
    assert.deepEqual(calls.at(-1), ['tracker.task', { workspaceId: id }])
    assert.equal(document.activeElement, selected())
    assert.deepEqual(pressed(root), [tasks[id].stage])
    assert.ok(tags(root, 'details').every(d => !d.open))
    assert.deepEqual(scrolls.at(-1), [0, 0])
    const panel = descendants(root).find(n => n.attrs.role === 'tabpanel')
    assert.equal(panel.attrs['aria-labelledby'], selected().id)
    if (id === 'b') {
      assert.match(panel.textContent, /API task.*HEAD bbbbbbb.*B action.*Unverified.*test-report-2.md.*Tester · API/)
      assert.doesNotMatch(panel.textContent, /Web task|aaaaaaa|A action|PASS out of date|review-r1|Builder · main|Builder · Done/)
    } else assert.doesNotMatch(panel.textContent, /API task|B action|test-report-2|Tester · API/)
    for (const summary of tags(root, 'summary')) summary.click()
  }
  control(detail(root), 'Focus').click()
  await settle()
  assert.deepEqual(calls.at(-1), ['tracker.focus', { terminalId: 'api' }])
  control(byClass(root, 'task-record')[0], 'Open').click()
  await settle()
  assert.deepEqual(calls.at(-1), ['tracker.openFile', { workspaceId: 'b', name: 'test-report-2.md' }])
  await refresh({ ...b, stale: true })
  tabs()[0].click()
  await settle()
  assert.deepEqual(pressed(root), ['build'])
})
