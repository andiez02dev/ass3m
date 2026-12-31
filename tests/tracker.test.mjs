import { execFileSync } from 'node:child_process'
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs, { link, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureTabFile, runOrca, tabFolder } from '../plugins/ass3m-tracker/tab.mjs'
import activateWorker, { deactivate } from '../plugins/ass3m-tracker/worker.mjs'
import { registerActions as registerWorkerActions } from '../plugins/ass3m-tracker/actions.mjs'
import { latestReview, planFacts } from '../plugins/ass3m-tracker/flow.mjs'
import { reviewReport, stageFor, trackerModel } from '../plugins/ass3m-tracker/stages.mjs'
import { taskModel } from '../plugins/ass3m-tracker/task.mjs'

function jsonValue(value, path, ancestors = new Set()) {
  if (value === null || ['boolean', 'string'].includes(typeof value) || Number.isFinite(value)) return value
  const plain = value && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value))
  assert.ok((plain || Array.isArray(value)) && !ancestors.has(value), path + ' is a non-JSON value')
  ancestors.add(value)
  const keys = Array.isArray(value) ? Array.from(value.keys()) : Reflect.ownKeys(value)
  for (const key of keys) {
    assert.notEqual(typeof key, 'symbol', path + ' has a non-JSON key')
    jsonValue(value[key], path + '.' + key, ancestors)
  }
  ancestors.delete(value)
  return value
}

function strictHost(orca) {
  return {
    ...orca,
    host: { call(method, input) {
      if (method === 'storage.set') jsonValue(input.value, method)
      return orca.host.call(method, input)
    } },
    panels: { ...orca.panels, handle(name, handler) {
      return orca.panels.handle(name, (...args) => {
        const answer = handler(...args)
        return answer instanceof Promise ? answer.then(value => jsonValue(value, name)) : jsonValue(answer, name)
      })
    } }
  }
}

function cliStub({ repos = [], fail, defer, fallback } = {}) {
  const calls = []
  const run = async args => {
    calls.push(args)
    if (args[0] !== 'repo') return fallback(args)
    if (fail) throw fail
    if (defer) return defer()
    return { stdout: JSON.stringify({ ok: true, result: { repos } }), stderr: '' }
  }
  return Object.assign(run, { calls })
}

const activate = (orca, fallback, launcher) =>
  activateWorker(strictHost(orca), fallback?.calls ? fallback : cliStub({ fallback }), launcher)
const registerActions = (orca, ...args) => registerWorkerActions(strictHost(orca), ...args)

test('worker fixture rejects non-JSON answers and storage writes', async () => {
  const writes = []
  const handlers = new Map()
  const fixture = strictHost({ host: { call: (...args) => writes.push(args) },
    panels: { handle: (name, handler) => handlers.set(name, handler) } })
  for (const value of [undefined, () => {}, NaN, Infinity, 1n, new Map()]) {
    fixture.panels.handle('test', async () => ({ nested: value }))
    await assert.rejects(handlers.get('test')(), /non-JSON value/)
    assert.throws(() => fixture.host.call('storage.set', { key: 'test', value: [value] }), /non-JSON value/)
  }
  assert.equal(writes.length, 0)
})

const fixtureHome = await mkdtemp(join(tmpdir(), 'ass3m-fixture-home-'))
after(() => rm(fixtureHome, { recursive: true, force: true }))
Object.assign(process.env, {
  HOME: fixtureHome,
  XDG_STATE_HOME: join(fixtureHome, '.local/state'),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'core.hooksPath',
  GIT_CONFIG_VALUE_0: '/dev/null'
})

test('fixture Git uses a disposable HOME and disables hooks', () => {
  const hooksPath = execFileSync('git', ['config', '--get', 'core.hooksPath'], {
    cwd: fixtureHome,
    encoding: 'utf8'
  }).trim()
  assert.deepEqual([process.env.HOME, hooksPath], [fixtureHome, '/dev/null'])
})

test('plan facts read header fields and require the exact Owner role', () => {
  assert.deepEqual(planFacts('# Export reports\n\nNext: Owner — approve review\nTicket: AND-22\n' +
    'Base branch: main\nBase SHA: abc\nRound: 3\nDispatch: active\nLast reviewed SHA: old\n'), {
    title: 'Export reports', next: 'Owner — approve review', owner: true,
    ticket: 'AND-22', baseBranch: 'main', baseSha: 'abc',
    round: '3', dispatch: 'active', lastReviewedSha: 'old'
  })
  assert.equal(planFacts('Next: Owner').owner, true)
  for (const text of ['Next: Owners — wait', 'Next: Tech Lead — ask Owner', '']) {
    assert.equal(planFacts(text).owner, false)
    assert.equal(planFacts(text).ticket, null)
  }
})

for (const [header, ticket] of [
  ['', null], ['Ticket:', null], ['Ticket:   ', null],
  ['Ticket: none', null], ['Ticket: NONE', null], ['Ticket:  nOnE ', null],
  ['Ticket: <uppercase key or none>', null], ['Ticket:  <uppercase key or none> ', null],
  ['Ticket:  AND-25 ', 'AND-25'], ['Ticket: NONE-7', 'NONE-7']
]) {
  test(`Task badge and Intake ticket for ${JSON.stringify(header)}`, () => {
    const plan = '# T\n' + header + '\n'
    const task = taskModel({ stage: 'intake', name: 'wt' }, { plan, files: [{ name: 'plan.md', at: 1 }] })
    const intake = task.stages.intake
    assert.deepEqual(
      [planFacts(plan).ticket, task.ticket, new Map(intake.facts).get('Ticket'), intake.summary],
      [ticket, ticket, ticket, ticket ? 'Ticket ' + ticket + ' · Plan present' : 'Plan present']
    )
  })
}

test('the shared editor link is created once, ignored by Git, and opened by exact argv', async t => {
  const { ensureTabFile, openTab, pluginKey } = await import('../plugins/ass3m-tracker/tab.mjs')
  const hash = 'a'.repeat(64)
  assert.equal(pluginKey(new URL('file:///Users/dev/ass3m/plugins/ass3m-tracker/tab.mjs').href), 'local.ass3m')
  assert.equal(pluginKey(new URL(`file:///Users/dev/Library/Application%20Support/orca/plugins/local.ass3m/${hash}/plugins/ass3m-tracker/tab.mjs`).href), 'local.ass3m')
  assert.equal(pluginKey(new URL(`file:///Users/dev/Library/Application%20Support/orca/plugins/andiez02dev.ass3m/${hash}/plugins/ass3m-tracker/tab.mjs`).href), 'andiez02dev.ass3m')
  assert.equal(pluginKey(new URL('file:///Users/dev/Library/Application%20Support/orca/plugins/andiez02dev.ass3m/not-a-hash/plugins/ass3m-tracker/tab.mjs').href), 'local.ass3m')
  const repo = await realpath(await mkdtemp(join(tmpdir(), 'ass3m tab ')))
  t.after(() => rm(repo, { recursive: true, force: true }))
  const home = join(repo, 'test home')
  await mkdir(home)
  const env = { HOME: home, XDG_STATE_HOME: 'relative' }
  execFileSync('git', ['init', '-q', repo])
  const file = join(home, '.local/state/ass3m/ASS3M/ASS3M Tracker')
  const ignore = join(file, '../.gitignore')
  const calls = []
  const stub = async args => { calls.push(args) }
  await Promise.all([openTab(stub, env), openTab(stub, env, 'andiez02dev.ass3m')])
  assert.deepEqual(calls, [
    ['plugin', 'open', 'local.ass3m', '--editor', file, '--environment', 'local', '--json'],
    ['plugin', 'open', 'andiez02dev.ass3m', '--editor', file, '--environment', 'local', '--json']
  ])
  assert.equal(await ensureTabFile(env), file)
  assert.equal(await readFile(file, 'utf8'), '')
  assert.equal(await readFile(ignore, 'utf8'), '*\n')
  assert.equal(execFileSync('git', ['-C', repo, 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' }), '')
  await assert.rejects(openTab(async () => {
    throw Object.assign(new Error('CLI failed'), {
      stdout: JSON.stringify({ ok: false, error: { message: 'No desktop window is open.' } })
    })
  }, env), /No desktop window is open/)
  await rm(file)
  await writeFile(ignore, 'different\n')
  await assert.rejects(async () => ensureTabFile(env), /\.gitignore/)
  assert.equal(await readFile(ignore, 'utf8'), 'different\n')
  await assert.rejects(readFile(file), { code: 'ENOENT' })
  await writeFile(ignore, '*\n')
  const other = join(repo, 'outside')
  await writeFile(other, '')
  await link(other, file)
  await assert.rejects(async () => ensureTabFile(env), /ASS3M Tracker/)
  await rm(file)
  await mkdir(file)
  await assert.rejects(async () => ensureTabFile(env), /ASS3M Tracker/)
  const state = join(home, 'state')
  await mkdir(state)
  const outside = join(home, 'outside')
  await mkdir(outside)
  await symlink(outside, join(state, 'ass3m'))
  await assert.rejects(async () => ensureTabFile({ HOME: home, XDG_STATE_HOME: state }), /ass3m/)
  await assert.rejects(readFile(join(outside, 'ASS3M/.gitignore')), { code: 'ENOENT' })
  await rm(join(state, 'ass3m'))
  await mkdir(join(state, 'ass3m'))
  await symlink(outside, join(state, 'ass3m/ASS3M'))
  await assert.rejects(async () => ensureTabFile({ HOME: home, XDG_STATE_HOME: state }), /ASS3M/)
  await assert.rejects(readFile(join(outside, '.gitignore')), { code: 'ENOENT' })
})

test('Full view resolves the state root and never creates from partial or conflicting registrations', async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'tracker state ')))
  t.after(() => rm(home, { recursive: true, force: true }))
  const root = join(home, 'actual')
  await mkdir(root)
  await symlink(root, join(home, '.local'))
  const env = { HOME: home }
  const partial = { workspaces: [], truncated: true }
  assert.throws(() => ensureTabFile(env, partial), /full workspace list/)
  assert.throws(() => ensureTabFile(env, { workspaces: [] }), /full workspace list/)
  assert.deepEqual(await fs.readdir(root), [])
  const folder = join(root, 'state/ass3m/ASS3M')
  const file = join(folder, 'ASS3M Tracker')
  assert.equal(ensureTabFile(env), file)
  env.XDG_STATE_HOME = join(home, 'link')
  await symlink(join(root, 'state'), env.XDG_STATE_HOME)
  const ws = { id: 'existing', kind: 'folder', hostId: null, path: folder }
  partial.workspaces.push(ws)
  assert.equal(ensureTabFile(env, partial), file)
  partial.workspaces.push({ ...ws, id: 'duplicate', path: tabFolder(env) })
  assert.throws(() => ensureTabFile(env, partial), /conflicting/)
  partial.workspaces.shift()
  await rm(file)
  assert.throws(() => ensureTabFile(env, partial), /full workspace list/)
  await assert.rejects(readFile(file), { code: 'ENOENT' })
  assert.equal(ensureTabFile(env, { ...partial, truncated: false }), file)
  assert.equal(await readFile(file, 'utf8'), '')
})

test('the status bar and sole Tracker palette command share the isolated editor opener', async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'tracker opener ')))
  const previous = { HOME: process.env.HOME, XDG_STATE_HOME: process.env.XDG_STATE_HOME }
  process.env.HOME = home
  delete process.env.XDG_STATE_HOME
  t.after(async () => {
    deactivate()
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(home, { recursive: true, force: true })
  })
  const workspaces = []
  const requests = new Map(), commands = new Map(), calls = []
  let fail = false
  await activate({
    host: { call: async method => method === 'workspace.list' ? { workspaces, truncated: false } : null },
    commands: { register: (name, fn) => commands.set(name, fn) },
    panels: { handle: (name, fn) => requests.set(name, fn), post() {} },
    events: { on() {} }, log() {}
  }, async args => {
    calls.push(args)
    if (fail) throw new Error('Editor unavailable')
  })
  const { contributes, capabilities } = JSON.parse(await readFile(new URL('../orca-plugin.json', import.meta.url), 'utf8'))
  const opener = contributes.statusBarItems.find(item => item.id === 'phase').command
  assert.equal(opener, 'tracker.open')
  assert.deepEqual(contributes.commands, [
    { id: opener, title: 'Open ASS3M Tracker' },
    { id: 'tracker.next', title: 'ASS3M: Jump to next agent that needs you' }
  ])
  assert.deepEqual(contributes.statusBarItems, [
    { id: 'phase', text: 'ASS3M', icon: 'hammer', tooltip: 'ASS3M', command: opener }
  ])
  assert.deepEqual(contributes.customEditors, [{
    id: 'view', title: 'ASS3M', filenames: ['ASS3M Tracker'], entry: 'plugins/ass3m-tracker/view.html',
    priority: 'default', frame: 'isolated'
  }])
  assert.deepEqual(capabilities.map(({ kind }) => kind), ['workspace:read', 'workspace:write', 'storage:own', 'agent:read'])
  assert.deepEqual(contributes.panels, [{
    id: 'sidebar', title: 'ASS3M', icon: 'hammer', entry: 'plugins/ass3m-tracker/sidebar.html', ui: 'html'
  }])
  assert.deepEqual([...requests.keys()].sort(), [
    'tracker.action', 'tracker.focus', 'tracker.get', 'tracker.next', 'tracker.openFile', 'tracker.openTab',
    'tracker.projects', 'tracker.setup', 'tracker.sidebar', 'tracker.task'
  ])
  assert.equal(await commands.get(opener)(), undefined)
  assert.deepEqual(calls, [[
    'plugin', 'open', 'local.ass3m', '--editor', join(home, '.local/state/ass3m/ASS3M/ASS3M Tracker'),
    '--environment', 'local', '--json'
  ]])
  assert.deepEqual(await requests.get('tracker.openTab')({ workspaceId: 'other', terminalId: 'elsewhere', path: '/other' }),
    { ok: true })
  assert.deepEqual(calls[1], calls[0])
  const legacy = join(home, '.local/state/mergecraft/ASS3M')
  await rename(join(home, '.local/state/ass3m'), join(home, '.local/state/mergecraft'))
  workspaces.push({ id: 'prior', hostId: 'local', kind: 'folder', path: legacy })
  assert.deepEqual(await requests.get('tracker.openTab')(), { ok: true })
  assert.equal(calls.at(-1)[4], join(legacy, 'ASS3M Tracker'))
  await assert.rejects(realpath(join(home, '.local/state/ass3m')), { code: 'ENOENT' })
  workspaces.push({ id: 'second', hostId: 'local', kind: 'folder', path: tabFolder() })
  assert.equal((await requests.get('tracker.openTab')()).ok, false)
  assert.equal(calls.length, 3)
  workspaces.pop()
  fail = true
  assert.equal(await commands.get(opener)(), 'Editor unavailable')
  assert.deepEqual(await requests.get('tracker.openTab')(), { ok: false, message: 'Editor unavailable' })
})

test('one phase per local worktree, including selection from a second layout', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ass3m-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const rows = []
  const git = (...args) => execFileSync('git', args, { stdio: 'pipe' })
  for (const [projectId, tasks] of [['r1', ['a', 'c']], ['r2', ['b']], ['r3', []]]) {
    const main = join(root, projectId)
    git('init', '-q', '-b', 'main', main)
    git('-C', main, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init', '--allow-empty')
    for (const id of [projectId, ...tasks]) {
      const path = join(root, id)
      if (id !== projectId) git('-C', main, 'worktree', 'add', '-q', '--detach', path)
      await mkdir(join(path, '.flow'))
      if (id !== projectId) {
        const phase = { a: 'planned', b: 'built', c: 'changes' }[id]
        await writeFile(join(path, '.flow/plan.md'), 'Status: ' + phase + '\n## Log\nStatus: changes')
      }
      rows.push({ id, kind: 'worktree', hostId: 'local', projectId, project: 'same repo name', branch: 'main', name: id, path })
    }
  }
  const a = rows.find(row => row.id === 'a')
  rows.push({ ...a, id: 'a2' }, { ...a, id: 'remote', hostId: 'ssh:host' },
    { ...a, id: 'ambiguous', kind: 'folder', projectId: null })
  const aliased = join(root, 'aliased')
  git('-C', join(root, 'r1'), 'worktree', 'add', '-q', '--detach', aliased)
  await symlink(join(root, 'a/.flow'), join(aliased, '.flow'))
  rows.push({ ...a, id: 'alias', path: aliased })
  let tick
  t.mock.method(globalThis, 'setInterval', (fn, ms) => {
    assert.equal(ms, 15000)
    tick = fn
    return { unref() {} }
  })
  let openTracker
  let selected = 'a'
  let status
  let statusFails = false
  let posts = 0
  let refresh
  let snapshot
  const host = { call: async (method, params) => {
    if (method === 'workspace.list') return { workspaces: rows }
    if (method === 'workspace.readContext') return selected ? { workspaceId: selected } : null
    if (method === 'agents.list') return { agents: [] }
    assert.equal(method, 'statusBar.update')
    if (statusFails) throw new Error('status unavailable')
    status = params.text
  } }
  t.after(deactivate)
  await activate({
    host, log() {}, commands: { register(name, fn) { if (name === 'tracker.open') openTracker = fn } },
    events: { on(name, fn) { if (name === 'workspace.changed') refresh = fn } },
    panels: { handle(name, fn) { if (name === 'tracker.get') snapshot = fn },
      post(name) { if (name === 'tracker.changed') posts++ } }
  }, runOrca)
  assert.equal(status, 'ASS3M · Planned')
  assert.deepEqual(snapshot().rows.map(row => row.name), ['a', 'b', 'c'])
  assert.deepEqual(snapshot().lastSelected, {
    workspaceId: 'a', projectId: 'r1', project: 'same repo name'
  })
  const names = () => snapshot().rows.map(row => row.name)
  const current = () => snapshot().rows.find(row => row.selected)
  const visible = scope => trackerModel(snapshot(), scope).groups.map(group =>
    [group.id, group.rows.map(row => row.id)])
  const allGroups = [['r1', ['a', 'c']], ['r2', ['b']]]
  assert.deepEqual(visible(null), [['r1', ['a', 'c']]])
  assert.deepEqual(visible('all'), allGroups)
  const order = ['a', 'b', 'c']
  async function select(id, projectId, currentName) {
    selected = id
    await refresh({ context: id ? { workspaceId: id } : null })
    const state = snapshot()
    assert.equal(state.lastSelected.projectId, projectId)
    assert.equal(current()?.name, currentName)
    assert.equal(state.rows.filter(row => row.selected).length, currentName ? 1 : 0)
  }
  await select('c', 'r1', 'c')
  assert.deepEqual(names(), order)
  assert.equal(status, 'ASS3M · Changes requested')
  assert.equal(current()?.label, 'Changes requested')
  assert.equal(current()?.project, 'same repo name')
  await select('a2', 'r1', 'a')
  assert.deepEqual(names(), order)
  await select('r1', 'r1')
  assert.deepEqual(names(), order)
  assert.equal(status, 'ASS3M')
  const primary = join(root, 'r1')
  git('-C', primary, 'switch', '-qc', 'feature/test')
  await writeFile(join(primary, '.flow/plan.md'), 'Status: building\n## Log\nStatus: changes')
  await tick()
  assert.equal(status, 'ASS3M · Building')
  assert.equal(current()?.name, 'feature/test')
  assert.deepEqual(names(), [...order, 'feature/test'])
  const marked = () => snapshot().rows.filter(row => row.base).map(row => row.id)
  const plan = join(root, 'a/.flow/plan.md')
  const setBase = async base => {
    await writeFile(plan, 'Status: planned\n' + base + '\n## Log\nBase branch: feature/test\n')
    await tick()
  }
  git('-C', join(root, 'b'), 'switch', '-qc', 'feature/test')
  await select('a', 'r1', 'a')
  assert.deepEqual(marked(), [])
  await setBase('Base branch: feature/test')
  assert.deepEqual(marked(), ['r1'])
  await setBase('Base branch: feature/test\nBase branch: absent')
  assert.deepEqual(marked(), [], 'a conflicting header cannot mark a base')
  const prefix = 'Status: planned\n'
  const baseLine = 'Base branch: feature/test'
  await writeFile(plan, prefix + 'x'.repeat(16384 - prefix.length - baseLine.length - 1) + '\n' + baseLine + '-longer\n')
  await tick()
  assert.deepEqual(marked(), [], 'a truncated branch name cannot mark its prefix')
  await setBase('Base branch: feature/test')
  await select('c', 'r1', 'c')
  assert.deepEqual(marked(), [])
  await select('a', 'r1', 'a')
  git('-C', join(root, 'c'), 'switch', '-qc', 'linked-base')
  await setBase('Base branch: refs/heads/linked-base')
  assert.deepEqual(marked(), ['c'])
  git('-C', join(root, 'c'), 'switch', '--ignore-other-worktrees', '-q', 'feature/test')
  await setBase('Base branch: feature/test')
  assert.deepEqual(marked(), [], 'ambiguous local matches')
  await setBase('Base branch: absent')
  assert.deepEqual(marked(), [])
  git('-C', join(root, 'a'), 'switch', '-qc', 'self')
  await setBase('Base branch: self')
  assert.deepEqual(marked(), [])
  await setBase('')
  assert.deepEqual(marked(), [], 'the build log cannot supply a missing base')
  await select('r1', 'r1', 'feature/test')
  await rename(join(primary, '.flow'), join(primary, 'saved-flow'))
  await tick()
  assert.equal(status, 'ASS3M')
  await rename(join(primary, 'saved-flow'), join(primary, '.flow'))
  git('-C', primary, 'switch', '-q', 'main')
  await tick()
  assert.equal(status, 'ASS3M · Building')
  assert.deepEqual([current().id, current().name, current().linked], ['r1', 'main', false])
  git('-C', primary, 'switch', '-q', '--detach', 'feature/test')
  await tick()
  assert.equal(status, 'ASS3M')
  await select('r2', 'r2')
  assert.deepEqual(visible(null), [['r2', ['b']]])
  assert.deepEqual(visible('all'), allGroups, 'same-name repositories and worktree order stay stable after selection')
  await select('r3', 'r3')
  assert.equal(snapshot().lastSelected.projectId, 'r3', 'a repo without tasks remains the default scope')
  assert.deepEqual(visible(null), [])
  assert.deepEqual(visible('all'), allGroups)
  await select(null, null)
  await select('ambiguous', null)
  assert.equal(snapshot().lastSelected.projectId, null)
  await select('remote', null)
  assert.equal(snapshot().lastSelected.projectId, null)
  assert.deepEqual(visible(null), allGroups, 'a remote selection falls back to All worktrees')
  const tabPath = join(fixtureHome, '.local/state/ass3m/ASS3M')
  const oldState = process.env.XDG_STATE_HOME
  delete process.env.XDG_STATE_HOME
  t.after(() => {
    if (oldState === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = oldState
  })
  ensureTabFile()
  rows.push({ id: 'tab', kind: 'folder', hostId: null, path: tabPath })
  selected = 'tab'
  await Promise.all([refresh({ context: { workspaceId: 'b' } }), refresh({ context: { workspaceId: 'tab' } })])
  assert.equal(current(), undefined)
  assert.deepEqual(snapshot().lastSelected, { workspaceId: 'b', projectId: 'r2', project: 'same repo name' })
  const priorPosts = posts
  statusFails = true
  await select('a', 'r1', 'a')
  assert.ok(posts > priorPosts, 'status update failure does not suppress the snapshot')
  statusFails = false
  await select('b', 'r2', 'b')
  assert.equal(status, 'ASS3M · Built')
  await writeFile(join(root, 'b/.flow/new'), 'Status: review-pass\n')
  await rename(join(root, 'b/.flow/new'), join(root, 'b/.flow/plan.md'))
  await tick()
  assert.equal(status, 'ASS3M · Review unverified')
  selected = 'missing'
  await refresh({ context: { workspaceId: selected } })
  assert.equal(status, 'ASS3M')

  const b = rows.find(row => row.id === 'b')
  const c = rows.find(row => row.id === 'c')
  a.name = 'APP-10-x'
  b.name = 'app-2-y'
  c.name = 'APP-2-y'
  rows.push(...rows.splice(rows.indexOf(b), 1))
  await tick()
  assert.deepEqual(snapshot().rows.map(row => row.id), ['b', 'c', 'a'])
  a.name = 'a'
  b.name = 'b'
  c.name = 'c'

  const trace = join(root, 'git-trace')
  const oldTrace = process.env.GIT_TRACE
  process.env.GIT_TRACE = trace
  t.after(() => {
    if (oldTrace === undefined) delete process.env.GIT_TRACE
    else process.env.GIT_TRACE = oldTrace
  })
  await writeFile(trace, '')
  await tick()
  await select('b', 'r2', 'b')
  assert.equal(await readFile(trace, 'utf8'), '', 'stable idle and selection should reuse Git classifications')

  const fresh = join(root, 'new-task')
  git('-C', join(root, 'r2'), 'worktree', 'add', '-q', '--detach', fresh)
  await mkdir(join(fresh, '.flow'))
  const newRow = { ...a, id: 'new', name: 'New task', path: fresh, projectId: 'r2' }
  rows.push(newRow)
  await tick()
  assert.equal(snapshot().rows.find(row => row.id === 'new')?.phase, 'no plan')
  newRow.name = 'Renamed task'
  await refresh({ context: { workspaceId: 'b', terminals: [] } })
  assert.equal(snapshot().rows.find(row => row.id === 'new')?.name, 'Renamed task')

  const index = rows.findIndex(row => row.id === 'b')
  const [removed] = rows.splice(index, 1)
  await tick()
  assert.ok(!snapshot().rows.some(row => row.id === 'b'))
  assert.equal(status, 'ASS3M')
  await writeFile(trace, '')
  rows.push(removed)
  await tick()
  assert.match(await readFile(trace, 'utf8'), /rev-parse/)
  assert.equal(status, 'ASS3M · Review unverified')

  const marker = join(removed.path, '.git')
  await rename(marker, marker + '.saved')
  git('init', '-q', removed.path)
  await tick()
  assert.equal(snapshot().rows.find(row => row.id === 'b')?.linked, false, 'same path became a primary checkout')
  await rename(marker, marker + '.primary')
  await rename(marker + '.saved', marker)
  const gitdir = (await readFile(marker, 'utf8')).trim().slice('gitdir: '.length)
  await tick()
  assert.equal(status, 'ASS3M · Review unverified')
  await rename(gitdir, gitdir + '.offline')
  await tick()
  assert.ok(!snapshot().rows.some(row => row.id === 'b'))
  await rename(gitdir + '.offline', gitdir)
  await tick()
  assert.equal(status, 'ASS3M · Review unverified', 'transient Git failure must be retried')

  const cli = join(root, 'test-orca')
  const original = process.env.ORCA_CLI_COMMAND
  try {
    await writeFile(cli, '#!/bin/sh\nprintf "%s\\n" "$@" > "$0.args"\n', { mode: 0o700 })
    process.env.ORCA_CLI_COMMAND = cli
    await openTracker()
    assert.deepEqual((await readFile(cli + '.args', 'utf8')).trim().split('\n'),
      ['plugin', 'open', 'local.ass3m', '--editor', join(await realpath(tabPath), 'ASS3M Tracker'), '--environment', 'local', '--json'])
  } finally {
    if (original === undefined) delete process.env.ORCA_CLI_COMMAND
    else process.env.ORCA_CLI_COMMAND = original
  }
})

test('live agent status and focus span tracked worktrees in different repositories', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ass3m-agents-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { stdio: 'pipe' })
  const workspaces = []
  for (const id of ['one', 'two']) {
    const repo = join(root, id)
    const task = join(root, id + '-task')
    git('init', '-q', '-b', 'main', repo)
    git('-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init', '--allow-empty')
    git('-C', repo, 'worktree', 'add', '-q', '--detach', task)
    await mkdir(join(task, '.flow'))
    await writeFile(join(task, '.flow/plan.md'), 'Status: built\n')
    workspaces.push({ id, name: id, path: task, projectId: id, kind: 'worktree', hostId: 'local' })
  }
  const agent = (terminalId, title, state, stateStartedAt) => ({ terminalId, title, state, stateStartedAt })
  const waiting = agent('wait', 'Builder · First', 'waiting', 20)
  const failed = agent('failed', 'Reviewer · First', 'done', 5)
  const blocked = agent('block', 'Lead · Second', 'blocked', 10)
  const noTerminal = agent(null, 'Tester · Second', 'done', 30)
  const lists = { one: [waiting, failed], two: [blocked, noTerminal] }
  const focusCalls = []
  const opened = []
  const logs = []
  const agentRequests = []
  let activeLists = 0
  let peakLists = 0
  const events = new Map()
  const panels = new Map()
  const commands = new Map()
  let tick, status, unavailable, failFocus
  let focused = true
  t.mock.method(globalThis, 'setInterval', fn => {
    tick = fn
    return { unref() {} }
  })
  t.after(deactivate)
  await activate({
    host: { call: async (method, params) => {
      switch (method) {
        case 'workspace.list': return { workspaces }
        case 'workspace.readContext': return { workspaceId: 'one' }
        case 'agents.list':
          assert.ok(Object.hasOwn(lists, params.workspaceId))
          agentRequests.push(params.workspaceId)
          peakLists = Math.max(peakLists, ++activeLists)
          await Promise.resolve()
          if (params.workspaceId === 'one') await Promise.resolve()
          activeLists--
          if (unavailable === params.workspaceId) throw new Error('rate_limited')
          return { agents: lists[params.workspaceId] }
        case 'statusBar.update': status = params; return
        case 'terminal.focus':
          focusCalls.push(params.terminalId)
          if (failFocus) throw new Error('focus unavailable')
          return { focused }
        case 'workspace.open': opened.push(params.workspaceId); return { opened: true }
        default: assert.fail(method)
      }
    } },
    log: message => logs.push(message),
    events: { on: (name, fn) => events.set(name, fn) },
    commands: { register: (name, fn) => commands.set(name, fn) },
    panels: { handle: (name, fn) => panels.set(name, fn), post() {} }
  })
  const snapshot = panels.get('tracker.get')
  const focus = panels.get('tracker.focus')
  const next = panels.get('tracker.next')
  const jumpCommand = commands.get('tracker.next')
  assert.equal(peakLists, 2, 'agent lists for separate worktrees overlap')
  assert.deepEqual(snapshot().rows.map(row => row.id), ['one', 'two'])
  assert.equal(status.text, 'ASS3M · Built · 2 need you')
  assert.equal(status.tone, 'warning')
  const statusChanged = events.get('agent.status.changed')
  const event = { terminalId: 'failed', state: 'working', receivedAt: 6, sessionId: 'session-1',
    mainAgent: { state: 'done', outcome: 'failure', stateStartedAt: 5 } }
  agentRequests.length = 0
  await Promise.all([
    statusChanged(event),
    statusChanged({ ...event, receivedAt: 7 }),
    statusChanged({ terminalId: 'block', state: 'blocked', receivedAt: 10 })
  ])
  await statusChanged({ ...event, receivedAt: 8 })
  assert.deepEqual(agentRequests, ['one', 'two'], 'one scan covers the burst and later duplicate deliveries')
  const paneChanged = { ...event, state: 'done' }
  await statusChanged(paneChanged)
  assert.deepEqual(agentRequests, ['one', 'two', 'one', 'two'], 'a pane state change refreshes with the same main agent')
  await statusChanged({ ...paneChanged })
  assert.deepEqual(agentRequests, ['one', 'two', 'one', 'two'], 'an identical pane event does not refresh again')
  await statusChanged({ ...paneChanged, receivedAt: 15, mainAgent: { ...event.mainAgent, stateStartedAt: 15 } })
  assert.deepEqual(agentRequests, ['one', 'two', 'one', 'two', 'one', 'two'], 'a new transition still refreshes')
  assert.deepEqual(snapshot().rows[0].agents.map(a => a.label), ['Needs you', 'Failed'])
  assert.deepEqual(snapshot().agents.counts, { needs: 2, failed: 1, working: 0, done: 1, stopped: 0 })
  assert.deepEqual(status, { id: 'phase', text: 'ASS3M · Built · 2 need you', tone: 'danger',
    tooltip: 'ASS3M — 2 tasks need you · Agents: 2 need you · 1 failed · 1 done' })

  for (const input of [null, [], {}, { terminalId: 'unknown' }, { terminalId: 1 },
    { terminalId: 'wait', extra: true }, { workspaceId: 'unknown' }, { workspaceId: 'one', extra: true }]) {
    assert.equal((await focus(input)).ok, false)
  }
  assert.deepEqual(await focus({ workspaceId: 'unknown' }), {
    ok: false, tone: 'neutral', message: 'That worktree is no longer available.'
  })
  assert.deepEqual(await focus({ terminalId: 'unknown' }), {
    ok: false, tone: 'neutral', message: 'That agent is no longer available.'
  })
  assert.deepEqual(focusCalls, [])
  assert.deepEqual(opened, [])
  assert.deepEqual(await focus({ workspaceId: 'two' }), { ok: true })
  assert.deepEqual(await focus({ workspaceId: 'one' }), { ok: true })
  assert.deepEqual(opened, ['two', 'one'])
  assert.deepEqual(await focus({ terminalId: 'wait' }), { ok: true })
  assert.deepEqual(focusCalls.splice(0), ['wait'])
  focused = false
  assert.deepEqual(await focus({ terminalId: 'wait' }), {
    ok: false, tone: 'neutral', message: 'Orca did not move to that pane. Try again.'
  })
  focused = true
  failFocus = true
  assert.deepEqual(await focus({ terminalId: 'wait' }), { ok: false, message: 'Orca could not focus that pane.' })
  failFocus = false
  focusCalls.length = 0

  for (const [jump, from, to] of [
    [next, 'block', 'wait'], [jumpCommand, 'wait', 'failed'],
    [next, 'failed', 'block'], [next, 'block', 'wait']
  ]) {
    assert.equal(snapshot().agents.next.terminalId, from)
    assert.deepEqual(await jump(), jump === jumpCommand ? undefined : { ok: true })
    assert.equal(snapshot().agents.next.terminalId, to)
    assert.equal(focusCalls.at(-1), from)
  }
  assert.deepEqual(logs, [])
  focused = false
  assert.equal(await jumpCommand(), 'Orca did not move to that pane. Try again.')
  focused = true
  lists.two = [noTerminal]
  await tick()
  assert.deepEqual(await next(), { ok: true })
  assert.equal(focusCalls.at(-1), 'wait', 'a new queue head restarts the cursor')
  unavailable = 'one'
  await tick()
  assert.deepEqual(snapshot().rows.map(row => row.label), ['Built', 'Built'])
  assert.equal(snapshot().rows[0].agents, null)
  assert.equal(snapshot().rows[1].agents[0].label, 'Done')
  assert.equal(snapshot().agents.unavailable, true)
  const byTask = new Map(trackerModel(snapshot(), 'all').groups.flatMap(group => group.rows).map(row => [row.id, row]))
  assert.deepEqual(byTask.get('one').roles.map(role => [role.label, role.focus]), [
    ['Needs you', { terminalId: 'wait' }], ['Failed', { terminalId: 'failed' }]
  ], 'partial agent status keeps last known badges')
  assert.deepEqual(await focus(byTask.get('one').roles[0].focus), {
    ok: false, tone: 'neutral', message: 'That agent is no longer available.'
  })
  assert.deepEqual(byTask.get('two').roles[0].focus, { workspaceId: 'two' })
  assert.deepEqual(await focus(byTask.get('two').roles[0].focus), { ok: true })
  unavailable = null
  await tick()
  assert.equal(snapshot().rows[0].agents[1].label, 'Failed', 'a failed list does not erase a known outcome')
  lists.one = []
  await tick()
  assert.deepEqual(snapshot().rows[0].agents, [])
  assert.equal(snapshot().agents.unavailable, false)
  assert.deepEqual(await next(), { ok: false, tone: 'neutral', message: 'No agent needs you.' })
  assert.equal(await jumpCommand(), 'No agent needs you.')
  assert.deepEqual(logs, [
    'tracker.next: Orca did not move to that pane. Try again.',
    'tracker.next: No agent needs you.'
  ])
  assert.deepEqual(status, { id: 'phase', text: 'ASS3M · Built', tone: 'neutral', tooltip: 'ASS3M — Agents: 1 done' })
  lists.one = [failed]
  await tick()
  assert.equal(snapshot().rows[0].agents[0].label, 'Done', 'a removed pane does not retain its outcome')
})

test('Tracker actions validate named local targets and stop unsafe or duplicate launches', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ass3m-actions-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const repo = join(root, 'repo')
  const task = join(root, 'task')
  const git = (...args) => execFileSync('git', args, { stdio: 'pipe' })
  git('init', '-q', '-b', 'main', repo)
  git('-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init', '--allow-empty')
  git('-C', repo, 'worktree', 'add', '-qb', 'task', task)
  await mkdir(join(task, '.flow'))
  const plan = join(task, '.flow/plan.md')
  const rows = [
    { id: 'repo', kind: 'worktree', hostId: 'local', projectId: 'project', path: repo, name: 'Repo' },
    { id: 'task', kind: 'worktree', hostId: 'local', projectId: 'project', path: task, name: 'task' }
  ]
  let selected = 'folder'
  let projectPath = repo
  let projectKind = 'git'
  let terminals = []
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  let editorAvailable = true
  let afterReservation
  let afterOpen
  let canOpen = true
  let listError = false
  let listTruncated = false
  const workspaceOpens = []
  let finish, started
  const calls = []
  const opened = []
  const storage = new Map()
  const handlers = {}
  const host = { call: async (method, params) => {
    switch (method) {
      case 'workspace.list':
        if (listError) throw new Error('list unavailable')
        return { workspaces: rows, truncated: listTruncated }
      case 'workspace.readContext': return { workspaceId: selected }
      case 'project.list': return { projects: [
        { id: 'project', kind: projectKind, hostId: 'local', path: projectPath, name: 'Repo' },
        { id: 'folder', kind: 'folder', hostId: 'local', name: 'Folder' },
        { id: 'remote', kind: 'git', hostId: 'ssh:test', name: 'Remote' }
      ] }
      case 'workspace.open':
        workspaceOpens.push([selected, params])
        await afterOpen?.()
        return { opened: canOpen }
      case 'terminal.list': return { terminals, truncated: false }
      case 'editor.open':
        opened.push(params)
        return { opened: editorAvailable }
      case 'storage.get': return { value: storage.get(params.key) ?? null }
      case 'storage.set':
        storage.set(params.key, params.value)
        afterReservation?.()
        return { ok: true }
      case 'storage.delete': storage.delete(params.key); return { ok: true }
      default: assert.fail(method)
    }
  } }
  const orca = { host, panels: { handle: (name, fn) => { handlers[name] = fn } } }
  const runAss3m = (args, cwd) => new Promise(resolve => {
    calls.push({ args, cwd })
    finish = resolve
    started?.()
  })
  let available = false
  registerActions(orca, runAss3m, () => available)
  const request = (kind, fields, context) => handlers['tracker.action'](
    { kind, ...(kind === 'new' ? {} : { workspaceId: 'task' }), projectId: 'project', ...fields }, context)
  assert.deepEqual(await handlers['tracker.projects'](), [{ id: 'project', name: 'Repo' }])

  for (const kind of ['plan', 'layout']) assert.equal((await request(kind)).message, 'That worktree is no longer available.')
  assert.deepEqual(calls, [])
  available = true
  assert.match((await request('plan')).message, /plan.*unavailable/i)
  await symlink(join(repo, '.git/config'), plan)
  assert.equal((await request('plan')).ok, false)
  await rm(plan)
  await writeFile(plan, 'Status: built\n')
  assert.deepEqual(await request('plan'), { ok: true })
  assert.deepEqual(opened, [{ workspaceId: 'task', path: '.flow/plan.md' }])
  assert.deepEqual(workspaceOpens, [['folder', { workspaceId: 'task' }]])
  editorAvailable = false
  assert.match((await request('plan')).message, /could not open/)
  const editorCalls = opened.length
  canOpen = false
  assert.equal((await request('plan')).ok, false)
  canOpen = true
  afterOpen = () => rm(plan)
  assert.equal((await request('plan')).ok, false)
  await writeFile(plan, 'Status: built\n')
  afterOpen = () => { rows[1].id = 'removed' }
  assert.equal((await request('plan')).ok, false)
  assert.equal(opened.length, editorCalls)
  rows[1].id = 'task'
  afterOpen = undefined
  assert.equal((await request('plan', { projectId: 'other' })).ok, false)
  assert.equal((await request('layout', { workspaceId: 'unknown' })).ok, false)

  const primaryPlan = join(repo, '.flow/plan.md')
  const openPrimary = () => request('plan', { workspaceId: 'repo' })
  await mkdir(join(repo, '.flow'))
  assert.equal((await openPrimary()).ok, false)
  await writeFile(primaryPlan, 'Status: planned\n')
  editorAvailable = true
  assert.deepEqual(await openPrimary(), { ok: true })
  assert.deepEqual(opened.at(-1), { workspaceId: 'repo', path: '.flow/plan.md' })
  assert.deepEqual(await request('layout', { workspaceId: 'repo' }), {
    ok: false, message: 'Layout requires a linked worktree.', tone: 'danger'
  })
  afterOpen = () => rm(primaryPlan)
  assert.equal((await openPrimary()).ok, false)
  afterOpen = undefined
  await symlink(plan, primaryPlan)
  assert.equal((await openPrimary()).ok, false)
  await rm(primaryPlan)
  await writeFile(primaryPlan, 'Status: planned\n')
  afterOpen = () => git('-C', repo, 'switch', '-q', '--detach')
  assert.equal((await openPrimary()).ok, false)
  afterOpen = undefined
  assert.equal((await openPrimary()).ok, false)
  assert.equal(opened.length, editorCalls + 1)
  git('-C', repo, 'switch', '-q', 'main')

  projectPath = task
  assert.equal((await request('new', { name: 'FNX-27-fix-panel' })).ok, false)
  projectPath = join(repo, '.git')
  assert.equal((await request('new', { name: 'FNX-27-fix-panel' })).ok, false)
  projectPath = repo
  projectKind = 'folder'
  assert.equal((await request('new', { name: 'FNX-27-fix-panel' })).ok, false)
  projectKind = 'git'
  listTruncated = true
  assert.match((await request('new', { name: 'FNX-27-fix-panel' })).message, /partial worktree list/)
  listTruncated = false
  rows[1].hostId = 'ssh:host'
  assert.equal((await request('layout')).ok, false)
  rows[1].hostId = 'local'
  for (const fields of [
    { name: '--base' }, { name: 'task' }, { name: 'test-name', base: '--help' },
    { name: 'test-name', base: 'missing' }, { name: 'test-name', path: '/tmp' }
  ]) assert.equal((await request('new', fields)).ok, false)
  assert.deepEqual(calls, [])

  for (const title of ['lead · task', 'builder · task']) {
    terminals = [{ title }]
    assert.deepEqual(await request('layout'), {
      ok: false, tone: 'neutral', message: 'An ASS3M layout is already open or starting.'
    })
  }
  terminals = []
  const abort = new AbortController()
  for (const change of [
    () => { rows[1].path = repo },
    () => { rows[1].projectId = 'other' },
    () => { listError = true },
    () => abort.abort()
  ]) {
    afterReservation = change
    assert.equal((await request('layout', {}, { signal: abort.signal })).ok, false)
    assert.equal(calls.length, 0)
    assert.equal(storage.size, 0)
    rows[1].path = task
    rows[1].projectId = 'project'
    listError = false
  }
  afterReservation = () => { selected = 'repo' }
  let waiting = new Promise(resolve => { started = resolve })
  const layout = request('layout')
  await waiting
  assert.deepEqual(calls[0], { args: ['open', task], cwd: task })
  assert.match((await request('layout')).message, /in progress/i)
  finish({ stdout: 'lead=term_1 builder=term_2 tracker=plugin\n' })
  assert.equal((await layout).ok, true)
  afterReservation = undefined
  selected = 'folder'
  assert.match((await request('layout')).message, /already open or starting/)
  terminals = [{ id: 'term_2', title: 'Renamed pane' }]
  now += 600_000
  registerActions(orca, runAss3m)
  assert.match((await request('layout')).message, /already open/)
  terminals = []

  waiting = new Promise(resolve => { started = resolve })
  registerActions(orca, runAss3m, () => false)
  const creation = request('new', { name: 'FNX-27-fix-panel', base: 'main' })
  await waiting
  assert.deepEqual(calls[1], {
    args: ['new', 'FNX-27-fix-panel', '-r', repo, '-b', 'main'], cwd: repo
  })
  const newTask = join(root, 'new-task')
  git('-C', repo, 'worktree', 'add', '-qb', 'new-task', newTask)
  finish(Promise.reject(Object.assign(new Error('layout failed'), { stdout: 'worktree: ' + newTask + '\n' })))
  const partial = await creation
  assert.match(partial.message, /worktree was created/i)
  assert.equal(partial.tone, 'warning')
  registerActions(orca, runAss3m)
  assert.match((await request('new', { name: 'FNX-27-fix-panel' })).message, /previous attempt/i)
  rows.push({ ...rows[1], id: 'partial', name: 'new-task', path: newTask })
  selected = 'partial'
  assert.match((await request('layout', { workspaceId: 'partial' })).message, /previous attempt/i)
  assert.equal(calls.length, 2)

  selected = 'task'
  let attempts = 0
  let fail = true
  const retryLayout = async () => {
    attempts++
    if (fail) throw new Error('layout failed')
    return { stdout: 'lead=term_3 builder=term_4 tracker=plugin\n' }
  }
  registerActions(orca, retryLayout)
  assert.match((await request('layout')).message, /could not confirm/i)
  assert.match((await request('layout')).message, /previous attempt/i)
  now += 299_999
  assert.match((await request('layout')).message, /previous attempt/i)
  assert.equal(attempts, 1)
  now++
  assert.match((await request('layout')).message, /could not confirm/i)
  registerActions(orca, retryLayout)
  assert.match((await request('layout')).message, /previous attempt/i)
  now += 300_000
  fail = false
  assert.equal((await request('layout')).ok, true)
  assert.equal(attempts, 3)

  const legacyHost = { call: (method, params) => method === 'storage.get'
    ? { value: true } : host.call(method, params) }
  registerActions({ ...orca, host: legacyHost }, retryLayout)
  assert.equal((await request('layout')).ok, true)
  assert.equal(attempts, 4)
})

test('Tracker switches from ASS3M after opening New and Layout locally', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tracker-switch-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const repo = join(root, 'repo')
  const task = join(root, 'task')
  const git = (...args) => execFileSync('git', args, { stdio: 'pipe' })
  git('init', '-q', '-b', 'main', repo)
  git('-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init', '--allow-empty')
  git('-C', repo, 'worktree', 'add', '-qb', 'task', task)
  const row = (id, path, projectId = 'project') => ({ id, path, projectId, kind: 'worktree', hostId: 'local' })
  for (const kind of ['layout', 'new']) {
    await t.test(kind + ' selects the worktree after launch', async () => {
      const storage = new Map()
      const calls = []
      const rows = [row('task', task)]
      let active = 'ass3m'
      let launches = 0
      let opens = true
      let listNew = true
      let action
      const host = { call: async (method, params) => {
        switch (method) {
          case 'workspace.list': return { workspaces: rows }
          case 'project.list': return { projects: [{ id: 'project', kind: 'git', hostId: 'local', path: repo }] }
          case 'workspace.readContext': return { workspaceId: active }
          case 'workspace.open':
            calls.push(params.workspaceId)
            if (opens) active = params.workspaceId
            return { opened: opens }
          case 'terminal.list': return { terminals: [], truncated: false }
          case 'storage.get': return { value: storage.get(params.key) ?? null }
          case 'storage.set': storage.set(params.key, params.value); return { ok: true }
          case 'storage.delete': storage.delete(params.key); return { ok: true }
          default: assert.fail(method)
        }
      } }
      const register = () => registerActions({ host, panels: { handle(name, fn) { if (name === 'tracker.action') action = fn } } },
        async args => {
          launches++
          if (args[0] === 'open') return { stdout: 'lead=lead builder=builder tracker=plugin\n' }
          const created = join(root, 'created-' + launches)
          git('-C', repo, 'worktree', 'add', '-qb', 'created-' + launches, created)
          rows.push({ ...row('wrong-project', created, 'other'), name: args[1] })
          rows.push({ ...row('remote', created), hostId: 'ssh:remote', name: args[1] })
          if (listNew) rows.push({ ...row('created', created), name: 'Different display name' })
          return { stdout: 'worktree: ' + created + '\nlead=lead builder=builder tracker=plugin\n' }
        })
      const request = (name = 'fresh') => action({ kind, projectId: 'project', ...(
        kind === 'new' ? { name } : { workspaceId: 'task' }
      ) })
      register()
      assert.equal((await request()).ok, true)
      assert.equal(active, kind === 'new' ? 'created' : 'task')
      assert.deepEqual(calls, [active])
      assert.equal(launches, 1)
      if (kind === 'layout') {
        active = 'ass3m'
        assert.equal((await request()).ok, false)
        assert.equal(active, 'ass3m')
        assert.deepEqual(calls, ['task'])
      }

      storage.clear()
      register()
      active = 'ass3m'
      opens = false
      listNew = false
      calls.length = 0
      const result = await request('another')
      assert.equal(result.ok, true)
      assert.equal(result.tone, 'warning')
      assert.match(result.message, /layout opened.*could not switch/i)
      assert.equal(active, 'ass3m')
      assert.deepEqual(calls, kind === 'new' ? [] : ['task'])
      assert.equal(storage.size, kind === 'new' ? 2 : 1)
      assert.equal((await request('another')).ok, false)
      assert.equal(launches, 2)

      if (kind === 'layout') {
        storage.clear()
        register()
        calls.length = 0
        active = 'task'
        assert.deepEqual(await request(), { ok: true, message: 'Layout opened.' })
        assert.deepEqual(calls, [], 'the selected task stays selected')
      }
    })
  }
})

test('Review passed requires this checkout’s exact reviewed HEAD, including a warm Current/Base pair', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ass3m-review-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const repo = join(root, 'base')
  const task = join(root, 'current')
  const baseBranch = 'feature/base'
  const git = (...args) => execFileSync('git', args, { stdio: 'pipe' }).toString().trim()
  const commit = (cwd, ...args) => git('-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', ...args)
  const head = cwd => git('-C', cwd, 'rev-parse', 'HEAD')
  git('init', '-q', '-b', baseBranch, repo)
  commit(repo, '--allow-empty', '-m', 'old Base review')
  const oldBase = head(repo)
  commit(repo, '--allow-empty', '-m', 'new Base commit')
  git('-C', repo, 'worktree', 'add', '-qb', 'feature/current', task)
  for (const path of [repo, task]) await mkdir(join(path, '.flow'))
  const basePlan = join(repo, '.flow/plan.md')
  let review = join(task, '.flow/review.md')
  await writeFile(basePlan, 'Status: review-pass\n')
  await writeFile(join(task, '.flow/plan.md'), 'Status: review-pass\nBase branch: ' + baseBranch + '\n')
  const evidence = (sha, verdict = 'PASS') =>
    '# Review — task — round 1\n\nReview type: Lead\nReviewed SHA: ' + sha + '\nDiff base: none\nVerdict: ' + verdict + '\n\nBlocking findings:\n- None\n'
  await writeFile(join(repo, '.flow/review.md'), evidence(oldBase))
  await writeFile(review, evidence(head(task)))
  const ws = (id, path) => ({ id, path, name: id === 'current' ? 'task' : id, projectId: 'project', project: 'Repo', hostId: 'local', kind: 'worktree' })
  let tick, snapshot, status
  t.mock.method(globalThis, 'setInterval', fn => {
    tick = fn
    return { unref() {} }
  })
  t.after(deactivate)
  await activate({
    host: { call: async (method, params) => {
      if (method === 'workspace.list') return { workspaces: [ws('base', repo), ws('current', task)] }
      if (method === 'workspace.readContext') return { workspaceId: 'current' }
      if (method === 'agents.list') return { agents: [] }
      assert.equal(method, 'statusBar.update')
      status = params.text
    } },
    events: { on() {} }, commands: { register() {} }, log() {},
    panels: { handle(name, fn) { if (name === 'tracker.get') snapshot = fn }, post() {} }
  })

  const row = id => snapshot().rows.find(row => row.id === id)
  assert.deepEqual(snapshot().rows.map(({ id, selected, base, label }) => [id, selected, Boolean(base), label]), [
    ['base', false, true, 'Review outdated'], ['current', true, false, 'Review passed']
  ])
  assert.equal(status, 'ASS3M · Review passed')

  const firstRound = join(task, '.flow/review-r1.md')
  const misnamed = join(task, '.flow/review-2.md')
  await writeFile(firstRound, evidence(head(task), 'CHANGES'))
  await tick()
  assert.equal(row('current').label, 'Review unverified')
  await writeFile(misnamed, evidence(head(task)))
  await tick()
  assert.equal(row('current').label, 'Review unverified')
  await rm(misnamed)
  await rm(firstRound)

  await writeFile(join(task, '.flow/review-r9.md'), evidence(head(task)))
  review = join(task, '.flow/review-r10.md')
  await writeFile(review, evidence(head(task), 'CHANGES'))
  await tick()
  assert.equal(row('current').label, 'Review unverified')
  await writeFile(review, evidence(head(task)))
  await writeFile(join(task, '.flow/review-r011.md'), '')

  // A symbolic HEAD stays unchanged when a commit is made or amended on its branch.
  for (const change of [['--allow-empty', '-m', 'warm HEAD advanced'], ['--amend', '--allow-empty', '-m', 'warm HEAD amended']]) {
    const previous = head(task)
    commit(task, ...change)
    assert.notEqual(head(task), previous)
    await tick()
    assert.equal(row('current').label, 'Review outdated')
    assert.equal(status, 'ASS3M · Review outdated')
    await writeFile(review, evidence(head(task)))
    await tick()
    assert.equal(row('current').label, 'Review passed')
  }

  const sha = head(task)
  for (const content of [
    '',
    evidence(sha, 'CHANGES'),
    evidence(sha + ' + working tree (uncommitted files)'),
    evidence(sha.slice(0, 9)),
    evidence('1'.repeat(sha.length)),
    evidence(sha).replace('Verdict: PASS', 'Verdict: PASS\nVerdict: CHANGES'),
    '  ##\tChecks\n' + evidence(sha),
    'Blocking findings:\nReviewed SHA: ' + sha + '\nVerdict: PASS\n'
  ]) {
    await writeFile(review, content)
    await tick()
    assert.equal(row('current').label, 'Review unverified')
    assert.equal(status, 'ASS3M · Review unverified')
  }
  await rm(review)
  await symlink('absent', review)
  await tick()
  assert.equal(row('current').label, 'Review unverified')
  await rm(review)
  await symlink(join(repo, '.flow/review.md'), review)
  await tick()
  assert.equal(row('current').label, 'Review unverified')
  await rm(review)

  const trace = join(root, 'git-trace')
  const oldTrace = process.env.GIT_TRACE
  t.after(() => {
    if (oldTrace === undefined) delete process.env.GIT_TRACE
    else process.env.GIT_TRACE = oldTrace
  })
  await writeFile(review, evidence(sha))
  await writeFile(trace, '')
  process.env.GIT_TRACE = trace
  await tick()
  const reviewCommands = (await readFile(trace, 'utf8')).split('\n').filter(line => line.includes('rev-parse'))
  assert.equal(reviewCommands.length, 2, 'one Git lookup per warm checkout with usable PASS evidence')
  assert.ok(reviewCommands.every(line => line.includes('HEAD^{commit}')))

  await writeFile(basePlan, 'Status: built\n')
  await writeFile(review, evidence(sha, 'CHANGES'))
  await writeFile(trace, '')
  await tick()
  assert.equal(row('base').label, 'Built')
  assert.equal(row('base').review.state, 'outdated')
  assert.equal(reviewReport(row('base').review), 'Outdated')
  const builtReviewCommands = (await readFile(trace, 'utf8')).split('\n').filter(line => line.includes('rev-parse'))
  assert.equal(builtReviewCommands.length, 1, 'verify the built Base PASS once and skip the CHANGES row')
  assert.ok(builtReviewCommands[0].includes('HEAD^{commit}') && builtReviewCommands[0].includes(oldBase))

  const baseHead = head(repo)
  await writeFile(basePlan, 'Status: building\n')
  await writeFile(join(repo, '.flow/review.md'), evidence(baseHead))
  await writeFile(trace, '')
  await tick()
  assert.equal(row('base').label, 'Building')
  assert.equal(row('base').stage, 'build')
  assert.equal(reviewReport(row('base').review), 'Passed')
  const buildingReviewCommands = (await readFile(trace, 'utf8')).split('\n').filter(line => line.includes('rev-parse'))
  assert.equal(buildingReviewCommands.length, 1, 'verify the building Base PASS once and skip the CHANGES row')
  assert.ok(buildingReviewCommands[0].includes('HEAD^{commit}') && buildingReviewCommands[0].includes(baseHead))

  await rm(join(task, '.flow/plan.md'))
  const tester = () => snapshot().rows.find(row => row.id === 'current').tester
  const older = join(task, '.flow/test-report-9.md')
  const latest = join(task, '.flow/test-report-10.md')
  const report = result => `Tested SHA: ${sha}\nResult: ${result}\n## Cases\n`
  await writeFile(older, report('PASS'))
  await writeFile(join(task, '.flow/test-report-011.md'), '')
  for (const result of ['FAIL', 'BLOCKED', 'PASS']) {
    await writeFile(latest, report(result) + `A rerun: PASS\nB untouched: ${result} at ${oldBase}\n`)
    await tick()
    assert.equal(row('current').label, 'No plan')
    assert.ok(!Object.hasOwn(row('base'), 'tester'))
    assert.equal(tester(), result)
  }
  commit(task, '--amend', '--allow-empty', '-m', 'Tester evidence becomes outdated')
  await tick()
  assert.equal(tester(), 'PASS (outdated)')
  for (const body of ['Overall result: PASS', report('invalid'), '  ## Checks\n' + report('FAIL'),
    report('PASS').replace('Result:', 'Result: FAIL\nResult:'), report('PASS').replace(sha, '1'.repeat(40)),
    report('PASS').replace(sha, sha.slice(0, 9)), report('PASS').replace('## Cases', 'x'.repeat(17000))]) {
    await writeFile(latest, body)
    await tick()
    assert.equal(tester(), 'unverified')
  }
  await rm(latest)
  await symlink(older, latest)
  await tick()
  assert.equal(tester(), 'unverified')
  await rm(latest)
  await rm(older)
  await tick()
  assert.equal(tester(), undefined)
})

test('built rows never show Passed or Ship for a malformed review', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ass3m-built-review-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, '.flow'))
  const file = join(root, '.flow', 'review.md')
  const sha = '1'.repeat(40)
  const trace = join(root, 'trace')
  const oldTrace = process.env.GIT_TRACE
  process.env.GIT_TRACE = trace
  t.after(() => {
    if (oldTrace === undefined) delete process.env.GIT_TRACE
    else process.env.GIT_TRACE = oldTrace
  })
  for (const content of [
    'Verdict: PASS\nReviewed SHA: ' + sha.slice(0, 9),
    'Verdict: PASS\nVerdict: CHANGES\nReviewed SHA: ' + sha,
    'Verdict: CHANGES\nReviewed SHA: ' + sha
  ]) {
    await writeFile(file, content)
    const review = await latestReview(root)
    assert.notEqual(reviewReport(review), 'Passed')
    assert.equal(stageFor({ phase: 'built', review, tester: 'PASS' }), 'review')
  }
  await assert.rejects(readFile(trace), { code: 'ENOENT' })
})

test('unverified review evidence explains the reason without changing its phase', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ass3m-review-reasons-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const { reviewPhase } = await import('../plugins/ass3m-tracker/flow.mjs')
  const sha = '1'.repeat(40)
  const file = join(root, '.flow', 'review.md')
  await mkdir(join(root, '.flow'))
  execFileSync('git', ['-C', root, 'init', '-q'])
  execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'initial', '--allow-empty'])
  for (const [body, reason] of [
    [null, 'No review report found.'],
    ['Verdict: PASS\nVerdict: CHANGES\nReviewed SHA: ' + sha, 'The report needs exactly one Verdict: PASS.'],
    ['Verdict: PASS\n', 'The report needs exactly one Reviewed SHA.'],
    ['Verdict: PASS\nReviewed SHA: ' + sha + '\nReviewed SHA: ' + sha, 'The report needs exactly one Reviewed SHA.'],
    ['Verdict: PASS\nReviewed SHA: 1234567 + working tree', 'The Reviewed SHA is not a full commit SHA.'],
    ['Verdict: PASS\nReviewed SHA: ' + sha, 'The reviewed commit could not be found in this checkout.']
  ]) {
    if (body !== null) await writeFile(file, body)
    const review = await latestReview(root)
    assert.equal(review?.reason, reason)
    assert.equal(review.file, body === null ? null : 'review.md')
    assert.equal(await reviewPhase(root, review), 'review-unverified')
  }
})

test('Task review type comes from a single supported header without changing review evidence', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ass3m-review-type-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim()
  git('init', '-q')
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'initial', '--allow-empty')
  const sha = git('rev-parse', 'HEAD')
  await mkdir(join(root, '.flow'))
  const name = 'review-r2.md'
  for (const [header, type] of [
    ['Review type: Lead\n', 'Lead'], ['Review type: Reviewer\r\n', 'Reviewer'],
    ['', null], ['Review type: Lead\nReview type: Lead\n', null],
    ['Review type: Lead\nReview type: Reviewer\n', null], ['Review type: Code review\n', null]
  ]) {
    await writeFile(join(root, '.flow', name), header + 'Verdict: PASS\nReviewed SHA: ' + sha +
      '\n\nBlocking findings:\n- None\n\nReview type: Lead\n')
    const review = await latestReview(root)
    assert.deepEqual(review, { type, verdict: 'PASS', sha, state: 'current', reason: null, file: name })
    const task = taskModel({ stage: 'ship', review }, { files: [{ name, at: 1 }] })
    assert.equal(new Map(task.stages.review.facts).get('Review type'), type)
    assert.equal(task.review.result, 'Passed')
  }
})

test('Tracker launches locally and verifies live tab titles through the installed CLI boundary', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tracker-launcher-')))
  const env = { ...process.env }
  t.after(async () => {
    for (const key of keys) {
      if (env[key] === undefined) delete process.env[key]
      else process.env[key] = env[key]
    }
    await rm(root, { recursive: true, force: true })
  })
  const selectors = ['ORCA_ENVIRONMENT', 'ORCA_PAIRING_CODE', 'ORCA_REMOTE_PAIRING']
  const keys = ['HOME', 'USERPROFILE', 'ORCA_USER_DATA_PATH', 'ORCA_CLI_COMMAND', ...selectors]
  const home = join(root, 'home')
  const profile = join(root, 'profile')
  const tools = join(root, 'tools')
  const bin = join(home, '.local/bin')
  const cli = join(tools, 'orca')
  const repo = join(root, 'repo')
  const task = join(root, 'task')
  const fresh = join(root, 'fresh')
  const git = (...args) => execFileSync('git', args, { env: {
    ...env, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(root, 'gitconfig')
  } })
  for (const dir of [bin, tools, profile, fresh]) await mkdir(dir, { recursive: true })
  git('init', '-q', '-b', 'main', repo)
  git('-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init', '--allow-empty')
  git('-C', repo, 'worktree', 'add', '-qb', 'task', task)
  const capture = join(root, 'capture')
  const response = join(root, 'response')
  const launcher = join(bin, 'ass3m')
  const mode = join(root, 'mode')
  await writeFile(launcher, '#!/bin/sh\nexec orca "$@"\n', { mode: 0o755 })
  await writeFile(cli, `#!/bin/sh
exec "${process.execPath}" "${join(tools, 'fixture.cjs')}" "$@"
`, { mode: 0o755 })
  await writeFile(join(tools, 'fixture.cjs'), `
const fs = require('node:fs')
const argv = process.argv.slice(2)
const selectors = ${JSON.stringify(selectors)}.filter(key => key in process.env)
fs.appendFileSync(${JSON.stringify(capture)}, JSON.stringify({ argv, cwd: process.cwd(),
  home: process.env.HOME, profile: process.env.ORCA_USER_DATA_PATH, selectors }) + '\\n')
if (selectors.length) { console.error('Unknown environment: ' + process.env.ORCA_ENVIRONMENT); process.exit(1) }
if (argv[0] === 'terminal') { process.stdout.write(fs.readFileSync(${JSON.stringify(response)})); process.exit() }
const receipt = 'worktree: ' + ${JSON.stringify(fresh)} + '\\n'
const mode = fs.readFileSync(${JSON.stringify(mode)}, 'utf8')
if (argv[0] === 'new') process.stdout.write(receipt)
if (mode === 'partial') process.exit(1)
console.log('lead=term_1 builder=term_2 tracker=plugin')
`)
  await writeFile(mode, 'ok')
  Object.assign(process.env, { HOME: home, USERPROFILE: home, ORCA_USER_DATA_PATH: profile,
    ORCA_CLI_COMMAND: cli, ...Object.fromEntries(selectors.map(key => [key, 'fixture-only'])) })
  const readCalls = async () => (await readFile(capture, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse)
  const storage = new Map()
  let writes = 0
  const identityId = 'identity:wt2:local:5a6370ba-5f06-4de8-955b-a8143848c0bb'
  const physicalId = 'afb4147b-dad3-4487-8037-cae890c3989a::' + task
  let workspaceId = physicalId
  let terminals = []
  let truncated = false
  let removeAfterMetadata = false
  let action
  const host = { call: async (method, params) => {
    switch (method) {
      case 'workspace.list':
        const calls = await readCalls()
        if (removeAfterMetadata && calls.some(call => call.argv[0] === 'terminal')) return { workspaces: [] }
        return { workspaces: [
          { id: workspaceId, kind: 'worktree', hostId: 'local', projectId: 'project', path: task },
          ...(calls.some(call => call.argv[0] === 'new') ? [
            { id: 'fresh', kind: 'worktree', hostId: 'local', projectId: 'project', path: fresh }
          ] : [])
        ] }
      case 'project.list': return { projects: [{ id: 'project', kind: 'git', hostId: 'local', path: repo }] }
      case 'workspace.readContext': return { workspaceId }
      case 'workspace.open': return { opened: params.workspaceId === 'fresh' }
      case 'terminal.list':
        assert.deepEqual(params, { workspaceId })
        return { terminals, truncated }
      case 'storage.get': return { value: storage.get(params.key) ?? null }
      case 'storage.set': writes++; storage.set(params.key, params.value); return { ok: true }
      case 'storage.delete': writes++; storage.delete(params.key); return { ok: true }
      default: assert.fail(method)
    }
  } }
  const register = () => registerActions({ host, panels: { handle: (_, fn) => { action = fn } } })
  const request = (kind, fields) => action({ kind, ...(kind === 'new' ? {} : { workspaceId }), projectId: 'project', ...fields })
  const reset = async () => {
    storage.clear()
    writes = 0
    register()
    await writeFile(capture, '')
  }
  const scoped = ['terminal', 'list', '--worktree', 'path:' + task, '--limit', '50', '--json', '--environment', 'local']
  const identityScoped = [...scoped.slice(0, 3), identityId, ...scoped.slice(4)]
  const row = { handle: 'term_1', worktreeId: physicalId, worktreePath: task, executionHostId: 'local', title: 'Neutral tab' }
  const metadata = (rows, partial = false) => writeFile(response, JSON.stringify({
    ok: true, result: { terminals: rows, truncated: partial }
  }))
  const assertCalls = async (...expected) => {
    assert.deepEqual(await readCalls(), expected.map(([argv, cwd]) => ({ argv, cwd, home, profile, selectors: [] })))
  }
  await t.test('New and no-pane Layout keep launcher receipts and scrub only the child', async () => {
    await reset()
    assert.equal((await request('new', { name: 'fresh', base: 'main' })).ok, true)
    assert.deepEqual([...storage.values()], [['term_1', 'term_2']])
    assert.equal((await request('layout')).ok, true)
    assert.deepEqual([...storage.values()], [['term_1', 'term_2'], ['term_1', 'term_2']])
    await assertCalls([['new', 'fresh', '-r', repo, '-b', 'main'], repo], [['open', task], task])
    for (const key of selectors) assert.equal(process.env[key], 'fixture-only')
    await reset()
    await writeFile(mode, 'partial')
    assert.equal((await request('new', { name: 'fresh' })).tone, 'warning')
    assert.equal(storage.size, 2)
    register()
    assert.match((await request('new', { name: 'fresh' })).message, /previous attempt/)
    await assertCalls([['new', 'fresh', '-r', repo], repo])
    await writeFile(mode, 'ok')
  })

  workspaceId = identityId
  for (const [brand, paneCount] of [['Mergecraft', 1], ['ASS3M', 2]]) {
    await t.test(brand + ' tab under neutral pane titles refuses without reservation writes', async () => {
      await reset()
      terminals = Array.from({ length: paneCount }, (_, i) => ({ id: 'term_' + (i + 1), title: 'Inert pane' }))
      await metadata(terminals.map(({ id }) => ({ ...row, handle: id, title: brand + ' · task' })))
      assert.match((await request('layout')).message, /already open/)
      assert.equal(writes, 0)
      await assertCalls([identityScoped, task])
    })
  }

  await t.test('an unrelated tab in the identity-scoped view allows Layout and settles its handles', async () => {
    await reset()
    terminals = [{ id: row.handle, title: 'Inert pane' }]
    await metadata([{ ...row, title: 'ASS3M · different' },
      { ...row, handle: 'other', title: 'ASS3M · task' }])
    assert.equal((await request('layout')).ok, true)
    assert.deepEqual([...storage.values()], [['term_1', 'term_2']])
    register()
    assert.match((await request('layout')).message, /already open/)
    await assertCalls([identityScoped, task], [['open', task], task])
  })

  await t.test('identity-scoped metadata fails closed without retry or mutation', async () => {
    terminals = [{ id: row.handle, title: 'Inert pane' }]
    for (const list of [[], [{ ...row, handle: 'other', title: 'ASS3M · task' }],
      [{ ...row, worktreeId: ' ' }], [{ ...row, worktreeId: null }], [{ ...row, worktreePath: task + '-other' }],
      [{ ...row, executionHostId: 'remote' }], [{ ...row, title: null }], [row, row], Array(51).fill(row)]) {
      await reset()
      await metadata(list)
      assert.match((await request('layout')).message, /inspect/i)
      assert.equal(writes, 0)
      await assertCalls([identityScoped, task])
    }

    for (const content of ['invalid JSON', JSON.stringify({ ok: true, result: { terminals: [row], truncated: true } }),
      JSON.stringify({ ok: false, error: { code: 'selector_not_found' } })]) {
      await reset()
      await writeFile(response, content)
      assert.equal((await request('layout')).tone, 'neutral')
      assert.equal(writes, 0)
      await assertCalls([identityScoped, task])
    }

    await reset()
    await metadata([row])
    removeAfterMetadata = true
    assert.match((await request('layout')).message, /target.*changed/i)
    removeAfterMetadata = false
    assert.equal(writes, 0)
    await assertCalls([identityScoped, task])

    await reset()
    terminals = [terminals[0], terminals[0]]
    assert.match((await request('layout')).message, /inspect/i)
    assert.equal(writes, 0)
    await assertCalls()

    workspaceId = physicalId
    await reset()
    terminals = [{ id: row.handle, title: 'Inert pane' }]
    await metadata([{ ...row, worktreeId: 'other::' + task }])
    assert.match((await request('layout')).message, /inspect/i)
    assert.equal(writes, 0)
    await assertCalls([scoped, task])

    await reset()
    terminals = [{ id: row.handle, title: 'lead · task' }]
    assert.match((await request('layout')).message, /already open/)
    assert.equal(writes, 0)
    await assertCalls()
    truncated = true
    assert.match((await request('layout')).message, /partial terminal list/)
    assert.equal(writes, 0)
    await assertCalls()
  })
})

test('Task readers cap plan reads and report live Git and file metadata', async t => {
  const { flowFiles, gitFacts, planBody } = await import('../plugins/ass3m-tracker/flow.mjs')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ass3m-task-readers-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim()
  const commit = (...args) => git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', ...args)
  const flow = join(root, '.flow')
  await mkdir(flow)
  const file = join(flow, 'plan.md')
  await writeFile(file, '# Task\n' + 'x'.repeat(512 * 1024) + 'past the cap')
  await writeFile(join(flow, 'notes.md'), 'notes')
  await symlink('plan.md', join(flow, 'alias.md'))
  assert.equal((await planBody(root)).length, 512 * 1024)
  assert.deepEqual((await flowFiles(root)).map(file => file.name).sort(), ['notes.md', 'plan.md'])

  git('init', '-qb', 'main')
  await writeFile(join(root, 'tracked'), 'initial')
  git('add', 'tracked')
  commit('base')
  const base = git('rev-parse', 'HEAD')
  commit('work', '--allow-empty')
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  git('config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*')
  git('config', 'branch.main.remote', 'origin')
  git('config', 'branch.main.merge', 'refs/heads/main')
  const head = git('rev-parse', 'HEAD')
  const facts = await gitFacts(root, base)
  assert.deepEqual([facts.head, facts.dirty, facts.commitCount, facts.upstream], [head, false, 1, head])
  assert.deepEqual(facts.commits.map(({ sha, subject }) => [sha, subject]), [[head, 'work']])
  await writeFile(join(root, 'tracked'), 'changed')
  const dirty = await gitFacts(root, '--all')
  assert.equal(dirty.dirty, true)
  assert.equal(dirty.commitCount, null)
  assert.deepEqual(dirty.commits, [])
})

test('sparse Task models keep missing values JSON-safe', async t => {
  const { gitFacts } = await import('../plugins/ass3m-tracker/flow.mjs')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ass3m-sparse-task-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const unavailable = await gitFacts(root, 'invalid base SHA')
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim()
  git('init', '-qb', 'main')
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base', '--allow-empty')
  const sha = git('rev-parse', 'HEAD')
  const row = { id: 'task', name: 'Task', stage: 'build', agents: [] }
  const plan = '# Task\nStatus: building\nBase SHA: ' + sha
  const files = [{ name: 'plan.md', at: 1 }]
  const zero = await gitFacts(root, sha)
  const invalid = await gitFacts(root, 'invalid base SHA')
  assert.equal(zero.commitCount, 0)
  assert.equal(invalid.commitCount, null)
  assert.equal(unavailable.head, null)
  for (const [name, task, input] of [
    ['no plan', { ...row, stage: 'intake' }, { git: zero }],
    ['plan only, zero commits', row, { plan, files, git: zero }],
    ['invalid base', row, { plan: plan.replace(sha, 'invalid base SHA'), files, git: invalid }],
    ['Git and agent status unavailable', { ...row, agents: null }, { plan, files, git: unavailable }]
  ]) {
    const model = jsonValue(taskModel(task, input), name)
    assert.equal(model.stages.build.last, null)
    assert.equal(new Map(model.stages.review.facts).get('Latest report'), null)
    assert.equal(new Map(model.facts).get('Plan changed'), files === input.files ? 1 : null)
  }
})

test('Task requests keep a current page and open only safe records in the same tracked worktree', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ass3m-task-target-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const repo = join(root, 'repo')
  const path = join(root, 'task')
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' })
  await mkdir(repo)
  git('init', '-qb', 'main')
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base', '--allow-empty')
  git('worktree', 'add', '-qb', 'task', path)
  git('-C', path, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'keep this commit visible', '--allow-empty')
  const flow = join(path, '.flow')
  await mkdir(flow)
  const savePlan = sha => writeFile(join(flow, 'plan.md'), '# Task\nStatus: built\nBase SHA: ' + String(sha).trim() + '\n')
  const allowed = ['review-r2.md', 'tester-request.md', 'builder-request-r2.md', 'builder-request-pr2.md']
  const workspace = { id: 'task', path, projectId: 'repo', kind: 'worktree', hostId: 'local' }
  const base = { ...workspace, id: 'repo', path: repo }
  let workspaces = [workspace, base]
  let expectedWorkspace = 'task'
  let afterOpen
  let canOpen = true
  let opened = []
  let posts = 0
  let scans = 0
  let agentsUnavailable = false
  const agentActions = []
  const panels = new Map()
  const commands = new Map()
  const events = new Map()
  t.after(deactivate)
  const launchCalls = []
  await activate({
    host: { call: async (method, input) => {
      switch (method) {
        case 'workspace.list': scans++; return { workspaces, truncated: false }
        case 'workspace.readContext': return { workspaceId: 'ass3m' }
        case 'project.list': return { projects: [{ id: 'repo', kind: 'git', hostId: 'local', path: repo }] }
        case 'agents.list':
          if (agentsUnavailable) throw new Error('Unavailable')
          return { agents: [
            { terminalId: 'lead', agent: 'claude', title: 'Lead · Task', state: 'working', stateStartedAt: 1 },
            { terminalId: null, sessionId: 'codex-session', agent: 'codex', title: null, state: 'done', stateStartedAt: 2 },
            { terminalId: null, sessionId: 'codex-waiting', agent: 'codex', title: null, state: 'waiting', stateStartedAt: 3 },
            { terminalId: null, sessionId: 'claude-session', agent: 'claude', title: null, state: 'working', stateStartedAt: 4 }
          ] }
        case 'statusBar.update': return
        case 'terminal.focus': agentActions.push([method, input]); return { focused: true }
        case 'workspace.open':
          agentActions.push([method, input])
          assert.equal(input.workspaceId, expectedWorkspace)
          await afterOpen?.()
          return { opened: canOpen }
        case 'editor.open': opened.push(input); return { opened: true }
        default: assert.fail(method)
      }
    } },
    events: { on: (name, handler) => events.set(name, handler) },
    commands: { register: (name, handler) => commands.set(name, handler) },
    panels: { handle: (name, handler) => panels.set(name, handler),
      post(name) { if (name === 'tracker.changed') posts++ } },
    log() {}
  }, args => {
    assert.equal(panels.get('tracker.get')().task ?? null, null, 'page resets before the tab opener runs')
    launchCalls.push(args)
  })

  const task = panels.get('tracker.task')
  const get = panels.get('tracker.get')
  const input = { workspaceId: 'task' }
  assert.equal(get().task ?? null, null)
  assert.equal((await task({ workspaceId: 'repo' })).ok, false)
  assert.equal((await task(input)).ok, true)
  assert.equal(get().task.stage, 'intake')
  assert.equal(get().task.stages.plan.last, null)
  await savePlan(git('-C', path, 'rev-parse', 'HEAD'))
  const planOnly = (await get({ refresh: true })).task
  assert.equal(planOnly.stages.build.summary, '0 commits since base')
  assert.equal(planOnly.stages.build.last, null)
  assert.equal(new Map(planOnly.stages.review.facts).get('Latest report'), null)
  assert.equal((await task({ workspaceId: null })).ok, true)
  await savePlan(git('rev-parse', 'HEAD'))
  for (const name of allowed) await writeFile(join(flow, name), 'record')
  await get({ refresh: true })
  const [listRow] = trackerModel(get(), 'all').groups.flatMap(group => group.rows)
  const focus = panels.get('tracker.focus')
  const action = panels.get('tracker.action')
  assert.deepEqual(listRow.open, input)
  assert.deepEqual(listRow.plan, { ...input, kind: 'plan', projectId: 'repo' })
  assert.deepEqual(listRow.layout, { ...input, kind: 'layout', projectId: 'repo' })
  canOpen = false
  assert.deepEqual(await focus(listRow.open), {
    ok: false, tone: 'neutral', message: 'Orca did not open that worktree. Try again.'
  })
  assert.deepEqual(await action(listRow.plan), {
    ok: false, tone: 'danger', message: 'Orca could not open this worktree.'
  })
  canOpen = true
  assert.deepEqual(await focus(listRow.open), { ok: true })
  assert.deepEqual(await action(listRow.plan), { ok: true })
  assert.deepEqual(opened.splice(0), [{ ...input, path: '.flow/plan.md' }])
  assert.equal(get().task ?? null, null, 'the explicit workspace action leaves the current page alone')
  const before = posts
  assert.equal((await task(input)).ok, true)
  assert.ok(posts > before)
  assert.equal(get().task.workspaceId, 'task')
  assert.equal(get().task.stages.build.summary, '1 commit since base')
  assert.equal(get().task.roles[0].cli, 'claude')
  assert.deepEqual(get().task.otherAgents.map(agent => [agent.cli, agent.terminalId]), [
    ['codex', null], ['codex', null], ['claude', null]
  ])
  const [firstChat, secondChat] = get().task.otherAgents
  assert.deepEqual([firstChat.sessionId, secondChat.sessionId], ['codex-session', 'codex-waiting'])
  agentActions.length = 0
  for (const agent of [get().task.roles[0], firstChat, secondChat, get().task.waits[0]]) {
    assert.deepEqual(await focus(agent.focus), { ok: true })
  }
  assert.deepEqual(agentActions, [
    ['terminal.focus', { terminalId: 'lead' }],
    ['workspace.open', input], ['workspace.open', input], ['workspace.open', input]
  ])
  agentsUnavailable = true
  const stale = (await get({ refresh: true })).task
  assert.equal(stale.agentStatusUnavailable, true)
  assert.equal(stale.roles[0].focus, null)
  assert.ok(stale.otherAgents.every(agent => agent.focus === null))
  assert.deepEqual(stale.waits, [])
  agentsUnavailable = false
  await get({ refresh: true })
  const event = { workspaceId: 'host-id', workspaceListId: 'task', terminalId: 'lead',
    title: 'Lead · Task', state: 'working', receivedAt: Date.now() + 1000 }
  const changed = events.get('agent.status.changed')
  await changed(event)
  const count = posts
  await changed(event)
  assert.equal(posts, count)
  assert.deepEqual(get().task.activity.find(item => item.source === 'Agent'), {
    source: 'Agent', at: event.receivedAt, name: 'Tech Lead', text: 'Working', key: 'terminal:lead'
  })
  const sessionEvent = { workspaceId: 'host-id', workspaceListId: 'task', state: 'working' }
  const beforeReplays = scans
  await Promise.all(Array.from({ length: 70 }, (_, i) => changed({
    ...sessionEvent, sessionId: i % 2 ? 'codex-session' : 'claude-session', receivedAt: event.receivedAt + i + 1
  })))
  assert.ok(scans > beforeReplays, 'session events still request a refresh')
  await changed({ ...sessionEvent, sessionId: 'codex-session', receivedAt: event.receivedAt + 80, state: 'waiting' })
  await changed({ ...sessionEvent, sessionId: 'codex-session', receivedAt: event.receivedAt + 81, state: 'blocked' })
  await changed({ ...event, receivedAt: event.receivedAt + 82 })
  const anonymous = { ...sessionEvent, title: 'Tester · Task', receivedAt: event.receivedAt + 83 }
  await changed(anonymous)
  await changed({ ...anonymous, receivedAt: event.receivedAt + 84 })
  const activity = get().task.activity
  assert.deepEqual(activity.filter(item => item.source === 'Agent').map(({ name, text }) => [name, text]), [
    ['QA Tester', 'Working'], ['codex', 'Needs you'], ['codex', 'Working'], ['claude', 'Working'], ['Tech Lead', 'Working']
  ])
  assert.ok(activity.some(item => item.source === '.flow' && item.name === 'plan.md'))
  assert.ok(activity.some(item => item.source === 'Git' && item.text === 'keep this commit visible'))

  const open = panels.get('tracker.openFile')
  for (const name of allowed) assert.deepEqual(await open({ ...input, name }), { ok: true })
  assert.deepEqual(opened.splice(0), allowed.map(name => ({ ...input, path: '.flow/' + name })))
  assert.equal(get().task.workspaceId, 'task', 'opening a record keeps the Task available on return')
  for (const name of ['builder-request-.md', 'builder-request-R2.md', '../x', 'plan.md/', '.env',
    'review-r0.md', 'review-r01.md', 'review.md\n']) {
    assert.equal((await open({ ...input, name })).ok, false, name)
  }
  assert.equal((await open({ workspaceId: 'repo', name: 'plan.md' })).ok, false)
  await symlink('plan.md', join(flow, 'review.md'))
  assert.equal((await open({ ...input, name: 'review.md' })).ok, false)
  await link(join(flow, 'plan.md'), join(flow, 'plan-check.md'))
  assert.equal((await open({ ...input, name: 'plan-check.md' })).ok, false)
  await rm(join(flow, 'plan-check.md'))
  await mkdir(join(flow, 'pr.md'))
  assert.equal((await open({ ...input, name: 'pr.md' })).ok, false)
  await rename(flow, flow + '-real')
  await symlink(flow + '-real', flow)
  assert.equal((await open({ ...input, name: 'plan.md' })).ok, false)
  await rm(flow)
  await rename(flow + '-real', flow)

  canOpen = false
  assert.equal((await open({ ...input, name: 'plan.md' })).ok, false)
  canOpen = true
  afterOpen = () => rename(join(flow, 'tester-request.md'), join(flow, 'saved.md'))
  assert.equal((await open({ ...input, name: 'tester-request.md' })).ok, false)
  const moved = join(root, 'moved')
  afterOpen = () => { git('worktree', 'move', path, moved); workspace.path = moved }
  assert.equal((await open({ ...input, name: 'plan.md' })).ok, false)
  git('worktree', 'move', moved, path)
  workspace.path = path

  const beforeReset = posts
  assert.equal(await commands.get('tracker.open')(), undefined)
  assert.ok(posts > beforeReset, 'the existing frame is notified of the page reset')
  assert.equal(get().task ?? null, null, 'a status bar or palette open starts on Tracker')
  assert.equal(launchCalls.length, 1)
  assert.equal(launchCalls[0][3], '--editor')
  assert.equal((await task(input)).ok, true)
  assert.equal((await task({ workspaceId: null })).ok, true)
  assert.equal(get().task ?? null, null, 'Back returns to Tracker')
  assert.equal((await task(input)).ok, true)
  afterOpen = () => { workspaces = [base] }
  assert.equal((await open({ ...input, name: 'plan.md' })).ok, false)
  assert.deepEqual(opened, [])
  assert.equal((await get({ refresh: true })).task ?? null, null, 'a removed task falls back to Tracker')
  workspaces = [workspace, base]
  assert.equal((await get({ refresh: true })).task ?? null, null, 'returning worktree does not reselect the task')

  const primaryPlan = join(repo, '.flow/plan.md')
  await mkdir(join(repo, '.flow'))
  await writeFile(primaryPlan, 'Status: planned\n')
  await writeFile(join(repo, '.flow/review-r1.md'), 'Verdict: CHANGES\n')
  await get({ refresh: true })
  assert.deepEqual(await task({ workspaceId: 'repo' }), { ok: true })
  assert.equal(get().task.linked, false)
  expectedWorkspace = 'repo'
  afterOpen = undefined
  const record = name => open({ workspaceId: 'repo', name })
  for (const name of ['plan.md', 'review-r1.md']) assert.deepEqual(await record(name), { ok: true })
  assert.deepEqual(opened.splice(0), [
    { workspaceId: 'repo', path: '.flow/plan.md' },
    { workspaceId: 'repo', path: '.flow/review-r1.md' }
  ])
  for (const name of ['../x', '.env', 'review-r01.md']) assert.equal((await record(name)).ok, false, name)
  const beforeRemoval = agentActions.length
  afterOpen = () => rm(primaryPlan)
  assert.equal((await record('review-r1.md')).ok, false)
  assert.equal(agentActions.length, beforeRemoval + 1)
  afterOpen = undefined
  assert.equal((await record('review-r1.md')).ok, false)
  assert.equal(agentActions.length, beforeRemoval + 1)
  assert.deepEqual(opened, [])
})

async function taskScanFixture(t, agents = []) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ass3m-task-scan-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  t.after(deactivate)
  const repo = join(root, 'repo')
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' })
  await mkdir(repo)
  git('init', '-qb', 'main')
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base', '--allow-empty')
  const task = { id: 'task', name: 'Task', path: join(root, 'task'), projectId: 'repo', kind: 'worktree', hostId: 'local' }
  const other = { ...task, id: 'other', path: join(root, 'other') }
  for (const ws of [task, other]) git('worktree', 'add', '-qb', ws.id, ws.path)
  const plan = join(task.path, '.flow', 'plan.md')
  await mkdir(join(task.path, '.flow'))
  await writeFile(plan, '# Task\nStatus: built\n')
  const list = { workspaces: [task, other], truncated: false }
  const state = { list, failList: false, agents }
  const requests = new Map()
  const events = new Map()
  const published = []
  await activate({
    host: { async call(method, params) {
      if (method === 'workspace.list') {
        if (state.failList) throw new Error('temporary list failure')
        return list
      }
      if (method === 'workspace.readContext') return state.selected ? { workspaceId: state.selected } : null
      if (method === 'agents.list') {
        if (state.failAgents) throw new Error('temporary agent list failure')
        await state.onAgents?.()
        return { agents: state.agents }
      }
      assert.equal(method, 'statusBar.update')
      state.status = params.text
    } },
    log() {},
    panels: { handle: (name, handler) => requests.set(name, handler),
      post(name) {
        if (name === 'sidebar.changed') return
        assert.equal(name, 'tracker.changed')
        published.push(requests.get('tracker.get')())
      } },
    events: { on: (name, handler) => events.set(name, handler) },
    commands: { register() {} }
  })
  const get = requests.get('tracker.get')
  return {
    repo, git, state, task, other, plan, get, published,
    open: workspaceId => requests.get('tracker.task')({ workspaceId }),
    refresh: () => get({ refresh: true }),
    change: events.get('agent.status.changed')
  }
}

async function primaryFixture(t) {
  const { repo, git, state, task, plan, refresh } = await taskScanFixture(t)
  state.list.workspaces = [task, { ...task, id: 'repo', path: repo, name: 'Repo' }]
  state.selected = 'repo'
  const flow = join(repo, '.flow')
  await mkdir(flow)
  return { git, state, flow, plan: join(flow, 'plan.md'), linkedPlan: plan, refresh }
}

test('primary checkouts with a safe plan are tracked on any branch', async t => {
  const { git, state, flow, plan, linkedPlan, refresh } = await primaryFixture(t)
  const primary = async () => (await refresh()).rows.find(row => row.id === 'repo')
  await writeFile(plan, 'Status: planned\nNext: Owner — approve\n')
  const snapshot = await refresh()
  assert.deepEqual(snapshot.rows.filter(row => row.id === 'repo').map(({ name, branch, linked, plan }) =>
    [name, branch, linked, plan]), [['main', 'main', false, true]])
  assert.equal(state.status, 'ASS3M · Planned · 1 needs you')
  assert.deepEqual(trackerModel(snapshot, 'all').needs.map(item => item.row.id), ['repo'])
  state.selected = 'task'
  await writeFile(linkedPlan, 'Status: built\nBase branch: main\n')
  const base = await primary()
  assert.equal(base.base, true)
  assert.equal(base.linked, false)

  git('switch', '-qc', 'fix/x')
  const fix = await primary()
  assert.deepEqual([fix.name, fix.branch, fix.linked, fix.plan], ['fix/x', 'fix/x', false, true])
  git('switch', '-q', '--detach')
  assert.equal(await primary(), undefined)
  git('switch', '-q', 'main')
  await rm(plan)
  await symlink(linkedPlan, plan)
  assert.equal(await primary(), undefined)
  await rm(plan)
  await link(linkedPlan, plan)
  assert.equal(await primary(), undefined)
  await rm(plan)
  assert.equal(await primary(), undefined)
  await rename(flow, flow + '-real')
  await symlink(flow + '-real', flow)
  await writeFile(plan, 'Status: planned\n')
  assert.equal(await primary(), undefined)
  await rm(flow)
  await mkdir(flow)
  git('switch', '-qc', 'feature/y')
  assert.equal((await primary()).phase, 'no plan')
})

test('primary review stays bound to HEAD across branch switches', async t => {
  const { git, flow, plan, refresh } = await primaryFixture(t)
  const reviewed = git('rev-parse', 'HEAD').toString().trim()
  await writeFile(plan, 'Status: review-pass\n')
  await writeFile(join(flow, 'review-r1.md'), 'Reviewed SHA: ' + reviewed + '\nVerdict: PASS\n')
  const review = async () => {
    const row = (await refresh()).rows.find(row => row.id === 'repo')
    return [row?.label, row?.stage]
  }
  assert.deepEqual(await review(), ['Review passed', 'ship'])
  git('switch', '-qc', 'fix/x')
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'advance', '--allow-empty')
  assert.deepEqual(await review(), ['Review outdated', 'review'])
  git('switch', '-q', 'main')
  assert.deepEqual(await review(), ['Review passed', 'ship'])
})

test('a rejected Task open cannot reopen itself when a later scan succeeds', async t => {
  const { state, task, other, open, refresh, published } = await taskScanFixture(t)
  state.list.workspaces = [other]
  state.list.truncated = true
  assert.deepEqual(await open(task.id), {
    ok: false, tone: 'neutral', message: 'That worktree is no longer available.'
  })
  state.list.workspaces = [task, other]
  state.list.truncated = false
  const recovered = await refresh()
  assert.deepEqual(recovered.rows.map(row => row.id), [task.id])
  assert.equal(recovered.task, null)
  assert.equal(published.at(-1).task, null)
})

async function duringTaskRead(t, plan, start, navigate) {
  let entered
  let resume
  const paused = new Promise(resolve => { entered = resolve })
  const released = new Promise(resolve => { resume = resolve })
  const openFile = fs.open
  let reads = 0
  const mock = t.mock.method(fs, 'open', async (path, ...args) => {
    // The header read precedes page selection. The second open reads the selected Task's full plan.
    if (path === plan && ++reads === 2) {
      entered()
      await released
    }
    return openFile(path, ...args)
  })
  syncBuiltinESMExports()
  let pending
  try {
    pending = start()
    await Promise.race([paused, pending.then(() => assert.fail('refresh finished before reading the Task plan'))])
    navigate()
  } finally {
    mock.mock.restore()
    syncBuiltinESMExports()
    resume()
  }
  return pending
}

test('a newer Task click wins while the first Task is loading', async t => {
  const { task, other, plan, open, refresh, published } = await taskScanFixture(t)
  await mkdir(join(other.path, '.flow'))
  await refresh()
  published.length = 0
  let second
  const first = await duringTaskRead(t, plan, () => open(task.id), () => {
    second = open(other.id)
  })
  assert.equal(first.ok, false)
  assert.deepEqual(await second, { ok: true })
  assert.deepEqual(published.map(snapshot => snapshot.task?.workspaceId), [other.id])
  assert.equal((await refresh()).task?.workspaceId, other.id, 'an older failure cannot clear the newer choice')
})

test('Back during a Task read republishes fresh Tracker rows immediately', async t => {
  const { task, plan, open, refresh, published } = await taskScanFixture(t)
  assert.equal((await open(task.id)).ok, true)
  published.length = 0
  let back
  await duringTaskRead(t, plan, refresh, () => {
    task.name = 'Task renamed during scan'
    back = open(null)
  })
  assert.deepEqual(await back, { ok: true })
  assert.ok(published.length >= 2, 'publish Back immediately and then publish the completed retry')
  assert.ok(published.every(snapshot => snapshot.task === null))
  assert.equal(published.at(-1).rows.find(row => row.id === task.id)?.name, task.name)
})

test('Task refresh keeps the last details through incomplete scans and falls back on confirmed removal', async t => {
  const { state, task, other, plan, get, open, refresh } = await taskScanFixture(t)
  const list = state.list
  assert.equal((await open(task.id)).ok, true)
  const previous = get().task
  const expectStale = async pattern => {
    const snapshot = await refresh()
    assert.equal(snapshot.task.stale, true)
    assert.deepEqual(details(snapshot.task), details(previous))
    assert.match(snapshot.note, pattern)
  }

  state.failList = true
  await expectStale(/workspace list unavailable/i)
  state.failList = false
  list.workspaces = [other]
  list.truncated = true
  await expectStale(/partial workspace list/i)

  list.workspaces = [task, other]
  list.truncated = false
  await rename(plan, plan + '.saved')
  await mkdir(plan)
  await expectStale(/last known/i)
  await rm(plan, { recursive: true })
  await rename(plan + '.saved', plan)
  await rename(join(task.path, '.git'), join(task.path, '.git.saved'))
  await expectStale(/last known/i)
  await rename(join(task.path, '.git.saved'), join(task.path, '.git'))

  state.selected = task.id
  state.onAgents = () => rename(join(task.path, '.git'), join(task.path, '.git.saved'))
  await expectStale(/last known/i)
  assert.deepEqual(get().unavailable.map(entry => entry.workspaceId), [task.id])
  delete state.onAgents
  await rename(join(task.path, '.git.saved'), join(task.path, '.git'))

  await writeFile(plan, '# Fresh Task\nStatus: building\n')
  const recovered = await refresh()
  assert.equal(recovered.task.title, 'Fresh Task')
  assert.equal(recovered.note, '')

  list.workspaces = [other]
  assert.equal((await refresh()).task, null)
  list.workspaces = [task, other]
  assert.equal((await refresh()).task, null)
})

test('Task activity names a started Builder whether the list or the event arrives first', async t => {
  const { state, task, get, open, refresh, change } = await taskScanFixture(t)
  const builder = { terminalId: 'first', agent: 'claude', title: 'Summary', state: 'waiting', stateStartedAt: 1,
    task: { title: 'Read ~/.agents/ass3m/builder.md before anything else.' } }
  state.agents = [builder]
  assert.equal((await open(task.id)).ok, true)
  const event = { workspaceId: task.id, title: 'Summary', state: 'waiting' }
  const activity = () => get().task.activity.filter(item => item.source === 'Agent').map(item => item.name + ' · ' + item.text)
  await change({ ...event, terminalId: 'first', receivedAt: 1 })
  assert.deepEqual(activity(), ['Builder · Needs you'])
  assert.equal(get().rows.find(row => row.id === task.id).agents[0].cli, 'claude')

  await change({ ...event, terminalId: 'second', receivedAt: 2 })
  assert.equal(activity()[0], 'Unknown agent · Needs you')
  state.agents.push({ ...builder, terminalId: 'second' })
  await refresh()
  assert.deepEqual(activity(), ['Builder · Needs you', 'Builder · Needs you'])
})

const tester = { terminalId: null, sessionId: 'chat', agent: 'codex', title: null, state: 'working', stateStartedAt: 1,
  task: { title: 'Read ~/.agents/ass3m/tester.md before anything else.' } }

test('Tester rerun keeps the row and Task in Verify through Done until a new report', async t => {
  const { task, state, open, change, refresh } = await taskScanFixture(t)
  const put = (name, body) => writeFile(join(task.path, '.flow', name), body)
  const git = (...args) => execFileSync('git', ['-C', task.path, ...args]).toString().trim()
  const old = git('rev-parse', 'HEAD')
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-qm', 'update')
  const head = git('rev-parse', 'HEAD')
  await put('plan.md', 'Status: review-pass\n')
  await put('review-r1.md', 'Reviewed SHA: ' + head + '\nVerdict: PASS\n')
  await put('pr.md', '# Draft\n')
  await put('test-report-1.md', 'Tested SHA: ' + old + '\nResult: FAIL\n## Cases\n')
  assert.equal((await open(task.id)).ok, true)
  const check = async (stage, waits = 0) => {
    const { rows, task: page } = await refresh()
    const row = rows.find(r => r.id === task.id)
    assert.deepEqual([row.stage, page.stage, page.waits.length], [stage, stage, waits])
    assert.equal(row.label, 'Review passed')
    assert.equal(page.review.result, 'Passed')
    assert.equal(page.stages.ship.summary, 'PR draft present')
    return page
  }
  await check('ship')
  await put('tester-request-2.md', tester.task.title + '\nMode: e2e\nSHA: ' + head +
    '\nPrevious report: .flow/test-report-1.md\n## Cases\n')
  assert.equal((await check('verify')).stages.verify.summary, 'test-report-1.md · FAIL (outdated)')
  state.agents = [tester]
  await change({ workspaceId: task.id, sessionId: 'chat', state: 'working', receivedAt: Date.now() })
  await check('verify')
  state.agents = [{ ...tester, state: 'waiting' }]
  await check('verify', 1)
  await change({ workspaceId: task.id, sessionId: 'chat', state: 'done', receivedAt: Date.now() })
  state.agents = [{ ...tester, state: 'done', task: null }]
  const page = await check('verify')
  assert.ok(page.activity.some(item => item.name === 'QA Tester' && item.text === 'Done'))
  state.failAgents = true
  await check('verify')
  state.failAgents = false
  await put('test-report-2.md', 'Tested SHA: ' + old + '\nResult: PASS\n')
  await check('verify')
  await put('test-report-2.md', 'Tested SHA: ' + head + '\n')
  await check('verify')
  state.agents = [tester]
  await put('test-report-2.md', 'Tested SHA: ' + head + '\nResult: BLOCKED\n## Cases\n')
  await check('verify')
  state.agents = [{ ...tester, state: 'blocked' }]
  await check('verify', 1)
  state.failAgents = true
  await check('verify')
  state.failAgents = false
  state.agents = []
  assert.equal((await check('ship')).stages.verify.summary, 'test-report-2.md · BLOCKED')
  await put('plan.md', 'Status: review-pass\nNext: Owner — confirm rerun\n')
  await put('tester-request.md', tester.task.title + '\nSHA: ' + head +
    '\nPrevious report: ' + join(task.path, '.flow', 'test-report-2.md') + '\n')
  await check('verify', 1)
  await put('test-report-3.md', 'Tested SHA: ' + head + '\nResult: FAIL\n')
  await check('ship', 1)
})

test('Tester rerun matches current requests by prior report, regardless of request number', async t => {
  const { git, flow, plan, refresh } = await primaryFixture(t)
  const head = git('rev-parse', 'HEAD').toString().trim()
  const stage = async () => (await refresh()).rows.find(row => row.id === 'repo').stage
  const request = join(flow, 'tester-request.md')
  const body = tester.task.title + '\nSHA: ' + head + '\nPrevious report: test-report-9.md\n'
  const report = 'Tested SHA: ' + head + '\nResult: PASS\n'
  await writeFile(plan, 'Status: built\n')
  await writeFile(request, body.replace('test-report-9.md', 'none'))
  assert.equal(await stage(), 'verify')
  await writeFile(join(flow, 'test-report-9.md'), report)
  assert.equal(await stage(), 'review')
  for (const invalid of [body.replace(head, 'f'.repeat(40)), body + 'SHA: ' + head,
    body.replace('test-report-9', '../test-report-9'), '## Cases\n' + body, body + 'x'.repeat(17000)]) {
    await writeFile(request, invalid)
    assert.equal(await stage(), 'review')
  }
  await writeFile(request, body)
  await link(request, join(flow, 'copy.md'))
  assert.equal(await stage(), 'review')
  await rm(join(flow, 'copy.md'))
  assert.equal(await stage(), 'verify')
  await rename(request, join(flow, 'tester-request-retry.md'))
  assert.equal(await stage(), 'verify')
  await rename(join(flow, 'tester-request-retry.md'), join(flow, 'qa-recheck.md'))
  assert.equal(await stage(), 'verify')
  await writeFile(join(flow, 'test-report-10.md'), report)
  assert.equal(await stage(), 'review')
  await writeFile(plan, 'Status: built\nNext: Code Reviewer — round 2; QA Tester — e2e on ' + head +
    ', .flow/test-report-11.md, dispatch ctx_test\n')
  assert.equal(await stage(), 'verify')
  await writeFile(join(flow, 'test-report-11.md'), report)
  assert.equal(await stage(), 'review')
  await writeFile(plan, 'Status: built\nNext: QA Tester — e2e on ' + head + '; .flow/test-report-12.md\n')
  assert.equal(await stage(), 'verify')
  await writeFile(join(flow, 'test-report-12.md'), report)
  assert.equal(await stage(), 'review')
  await writeFile(join(flow, 'tester-request-2.md'), '# Legacy request\nSHA: ' + head +
    '\nPrevious report: test-report-12.md\n')
  assert.equal(await stage(), 'verify')
  await writeFile(join(flow, 'test-report-13.md'), report)
  assert.equal(await stage(), 'review')
  const outside = join(flow, '..', 'outside-request.md')
  await writeFile(outside, tester.task.title + '\nSHA: ' + head + '\nPrevious report: test-report-13.md\n')
  await symlink(outside, join(flow, 'tester-request-link.md'))
  assert.equal(await stage(), 'review')
})

test('Task activity reconciles cached task titles only for the latest matching state interval', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const { state, task, open, change, refresh, get } = await taskScanFixture(t, [tester])
  await open(task.id)
  const names = () => get().task.activity.filter(item => item.source === 'Agent').map(item => item.name)
  const event = { workspaceId: task.id, sessionId: tester.sessionId, state: 'working' }
  await change({ ...event, receivedAt: now })
  now += 300
  const waiting = { ...tester, state: 'waiting', stateStartedAt: now }
  state.agents = [waiting]
  await change({ ...event, state: 'waiting', receivedAt: now })
  now += 300
  await refresh()
  assert.deepEqual(names(), ['QA Tester', 'QA Tester'])
  now += 15000
  state.agents = [{ ...waiting, task: { title: 'Read ~/.agents/ass3m/builder.md before anything else.' } }]
  await refresh()
  await refresh()
  assert.deepEqual(names(), ['Builder', 'QA Tester'])

  now += 300
  const chat = { ...tester, sessionId: 'new', task: null, stateStartedAt: now }
  state.agents = [chat]
  await change({ ...event, sessionId: 'new', receivedAt: now })
  assert.equal(names()[0], 'codex')
  state.agents = [{ ...chat, task: tester.task }]
  await refresh()
  assert.equal(names()[0], 'QA Tester')
  now += 1
  state.agents = [{ ...chat, stateStartedAt: now, task: { title: 'Unrelated' } }]
  await refresh()
  assert.deepEqual(names(), ['QA Tester', 'Builder', 'QA Tester'])
})

test('provisional activity ignores a previous state interval and respects an explicit layout title', async t => {
  const { task, open, state, change, get, refresh } = await taskScanFixture(t, [tester])
  await open(task.id)
  const event = { workspaceId: task.id, sessionId: tester.sessionId, state: 'working', receivedAt: 2,
    mainAgent: { state: 'working', stateStartedAt: 2 } }
  await change(event)
  const latest = () => get().task.activity.find(item => item.source === 'Agent').name
  assert.equal(latest(), 'Unknown agent')
  state.agents = [{ ...tester, stateStartedAt: 2, task: { title: 'Free-form request' } }]
  await refresh()
  assert.equal(latest(), 'codex')
  await change({ workspaceId: task.id, sessionId: tester.sessionId, state: 'waiting', receivedAt: 3, title: 'Lead · Task' })
  state.agents = [{ ...tester, state: 'waiting', stateStartedAt: 3 }]
  await refresh()
  assert.equal(latest(), 'Tech Lead')
  state.agents = [{ ...tester, title: 'Reviewer · Task', stateStartedAt: 4 }]
  await change({ workspaceId: task.id, sessionId: tester.sessionId, state: 'working', receivedAt: 4 })
  state.agents = [{ ...tester, stateStartedAt: 4 }]
  await refresh()
  assert.equal(latest(), 'Code Reviewer')
})

test('Task shows the selected session’s CLI for same-role chats in either order', async t => {
  const waiting = { ...tester, sessionId: 'urgent', agent: 'claude', state: 'waiting' }
  const { state, task, open, refresh } = await taskScanFixture(t)
  await open(task.id)
  for (const agents of [[tester, waiting], [waiting, tester]]) {
    state.agents = agents
    const card = (await refresh()).task.roles.find(agent => agent.role === 'tester')
    assert.deepEqual([card.sessionId, card.cli, card.state], ['urgent', 'claude', 'needs'])
  }
})

test('a cached marker confirmed on the replacement session survives completion', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const pane = { ...tester, terminalId: 'pane' }
  const { state, task, open, refresh } = await taskScanFixture(t, [pane])
  await open(task.id)
  const next = { ...pane, sessionId: 'replacement' }
  state.agents = [next]
  await refresh()
  now += 15000
  await refresh()
  state.agents = [{ ...next, task: null }]
  await refresh()
  state.agents = [{ ...next, task: null, state: 'done' }]
  const card = (await refresh()).task.roles.find(agent => agent.role === 'tester')
  assert.deepEqual([card.sessionId, card.label], ['replacement', 'Done'])
})

for (const order of ['list-first', 'event-first']) {
  test('a cached marker from a reused terminal is not retained on the replacement, ' + order, async t => {
    let now = Date.now()
    t.mock.method(Date, 'now', () => now)
    const pane = { ...tester, terminalId: 'pane' }
    const { state, task, open, change, refresh } = await taskScanFixture(t, [pane])
    await open(task.id)
    const next = { ...pane, sessionId: 'new', state: 'waiting', stateStartedAt: now }
    state.agents = [next]
    if (order === 'list-first') await refresh()
    await change({ workspaceId: task.id, terminalId: 'pane', sessionId: 'new', state: 'waiting', receivedAt: now })
    now += 400
    await refresh()
    now += 15000
    state.agents = [{ ...next, task: null }]
    const snapshot = await refresh()
    assert.equal(snapshot.rows[0].agents[0].role, 'codex')
    assert.equal(snapshot.task.otherAgents[0].sessionId, 'new')
    assert.equal(snapshot.task.activity.find(item => item.source === 'Agent').name, 'codex')
    state.agents = [{ ...next, task: null, state: 'done' }]
    assert.equal((await refresh()).task.otherAgents[0].sessionId, 'new')
  })

  test('Task activity uses the full identity when a terminal is reused, ' + order, async t => {
    const pane = { ...tester, terminalId: 'pane' }
    const { state, task, open, get, change, refresh } = await taskScanFixture(t, [pane])
    await open(task.id)
    const event = { workspaceId: task.id, terminalId: 'pane', state: 'working' }
    const activity = () => get().task.activity.filter(item => item.source === 'Agent').map(item => item.name + ' ' + item.text)
    await change({ ...event, sessionId: tester.sessionId, receivedAt: 1 })
    state.agents = [{ ...pane, sessionId: 'second', task: null }]
    if (order === 'list-first') await refresh()
    await change({ ...event, sessionId: 'second', receivedAt: 2 })
    await refresh()
    assert.deepEqual(activity(), ['codex Working', 'QA Tester Working'])

    await change({ ...event, sessionId: 'third', state: 'waiting', receivedAt: 3 })
    assert.equal(activity()[0], 'Unknown agent Needs you')
    state.agents = [{ ...pane, sessionId: 'third', state: 'waiting' }]
    await refresh()
    await refresh()
    assert.deepEqual(activity(), ['QA Tester Needs you', 'codex Working', 'QA Tester Working'])
  })

  test('Task activity names a reassigned chat without changing earlier events, ' + order, async t => {
    const { state, task, open, change, refresh } = await taskScanFixture(t)
    await open(task.id)
    const expected = []
    for (const [assignment, status, label] of [
      [null, 'working', 'codex Working'],
      [tester.task, 'waiting', 'QA Tester Needs you'],
      [{ title: 'Read ~/.agents/ass3m/builder.md before anything else.' }, 'working', 'Builder Working'],
      [{ title: 'Free-form request' }, 'waiting', 'codex Needs you']
    ]) {
      state.agents = [{ ...tester, task: assignment, state: status }]
      if (order === 'list-first') await refresh()
      await change({ workspaceId: task.id, sessionId: tester.sessionId, state: status, receivedAt: expected.length + 1 })
      expected.unshift(label)
      const { activity } = (await refresh()).task
      assert.deepEqual(activity.filter(item => item.source === 'Agent').map(item => item.name + ' ' + item.text), expected)
    }
  })

  test('Task, overview and activity keep a settled Tester, ' + order, async t => {
    const { state, task, open, refresh, change } = await taskScanFixture(t)
    state.agents = [tester]
    assert.equal((await open(task.id)).ok, true)
    await change({ workspaceId: task.id, sessionId: 'chat', state: 'working', receivedAt: 1 })
    if (order === 'list-first') {
      state.agents = [{ ...tester, task: null }]
      await refresh()
    }
    await change({ workspaceId: task.id, sessionId: 'chat', state: 'done', receivedAt: Date.now() })
    state.agents = [{ ...tester, task: null, state: 'done', stateStartedAt: 2 }]
    const snapshot = await refresh()
    const card = snapshot.task.roles.find(agent => agent.role === 'tester')
    assert.equal(card.label, 'Done')
    assert.equal(card.cli, 'codex')
    assert.deepEqual(snapshot.task.otherAgents, [])
    assert.equal(snapshot.rows.find(row => row.id === task.id).agents[0].role, 'tester')
    const latest = snapshot.task.activity.find(item => item.source === 'Agent')
    assert.equal(latest.name + ' · ' + latest.text, 'QA Tester · Done')
    assert.equal(snapshot.task.activity.find(item => item.text === 'Working').name, 'QA Tester')
  })

  for (const corrected of [false, true]) {
    const assignment = corrected ? 'corrected assignment' : 'first assignment'
    test('a paired session keeps its ' + assignment + ' through completion, ' + order, async t => {
      let now = Date.now()
      t.mock.method(Date, 'now', () => now)
      const pane = { ...tester, terminalId: 'pane' }
      const { state, task, open, change, refresh } = await taskScanFixture(t, corrected ? [pane] : [])
      await open(task.id)
      const next = { ...pane, sessionId: 'new', stateStartedAt: now }
      const event = { workspaceId: task.id, terminalId: 'pane', sessionId: 'new' }
      state.agents = [next]
      await change({ ...event, state: 'working', receivedAt: now })
      if (corrected) {
        now += 15000
        state.agents = [{ ...next, task: { title: 'Read ~/.agents/ass3m/builder.md before anything else.' } }]
        const fresh = await refresh()
        assert.equal(fresh.task.activity.find(item => item.source === 'Agent').name, 'Builder')
      }
      const role = corrected ? 'builder' : 'tester'
      now += 15000
      if (order === 'list-first') {
        state.agents = [{ ...next, task: corrected ? undefined : null }]
        assert.equal((await refresh()).rows[0].agents[0].role, role)
      }
      await change({ ...event, state: 'done', receivedAt: now })
      state.agents = [{ ...next, state: 'done', stateStartedAt: now, task: null }]
      const snapshot = await refresh()
      const card = snapshot.task.roles.find(agent => agent.role === role)
      assert.deepEqual([card.sessionId, card.label, card.cli], ['new', 'Done', 'codex'])
      assert.deepEqual(snapshot.task.otherAgents, [])
      assert.equal(snapshot.rows[0].agents[0].role, role)
      const latest = snapshot.task.activity.find(item => item.source === 'Agent')
      assert.equal(latest.name + ' ' + latest.text, corrected ? 'Builder Done' : 'QA Tester Done')
    })
  }
}

test('a settled terminal keeps its role and failed outcome through a list failure', async t => {
  const pane = { ...tester, terminalId: 'pane', sessionId: null }
  const { state, task, open, refresh, change } = await taskScanFixture(t, [pane])
  await open(task.id)
  state.failAgents = true
  assert.equal((await refresh()).task.agentStatusUnavailable, true)
  state.failAgents = false
  state.agents = [{ ...pane, task: undefined, state: 'done' }]
  await change({ workspaceId: task.id, terminalId: 'pane', state: 'done', receivedAt: Date.now(),
    mainAgent: { state: 'done', outcome: 'failure' } })
  const snapshot = await refresh()
  assert.equal(snapshot.task.roles.find(agent => agent.role === 'tester').label, 'Failed')
  assert.equal(snapshot.task.activity.find(item => item.source === 'Agent').name, 'QA Tester')
})

test('a settled role follows a remaining session but never a replacement session or terminal', async t => {
  const pane = { ...tester, terminalId: 'pane' }
  const { state, task, open, refresh } = await taskScanFixture(t, [pane])
  await open(task.id)
  state.agents = [{ ...tester, task: null, state: 'done' }]
  assert.equal((await refresh()).task.roles.find(agent => agent.role === 'tester').label, 'Done')
  for (const identity of [{ sessionId: 'new' }, { terminalId: 'new' }, { sessionId: 'new', terminalId: 'new' }]) {
    state.agents = [pane]
    await refresh()
    state.agents = [{ ...pane, ...identity, task: null }]
    assert.equal((await refresh()).task.otherAgents.length, 1)
  }
})

test('layout and explicit tasks override a settled role, and removed agents lose it', async t => {
  const { state, task, open, refresh } = await taskScanFixture(t, [tester])
  await open(task.id)
  const settled = { ...tester, task: null, state: 'done' }
  state.agents = [{ ...settled, title: 'Builder · Task' }]
  assert.equal((await refresh()).task.roles.find(agent => agent.role === 'builder').label, 'Done')
  state.agents = [{ ...tester, task: { title: 'Read ~/.agents/ass3m/lead.md before anything else.' } }]
  await refresh()
  state.agents = [settled]
  assert.equal((await refresh()).task.roles.find(agent => agent.role === 'lead').label, 'Done')
  state.agents = [{ ...tester, task: { title: 'Free-form request' } }]
  assert.equal((await refresh()).task.otherAgents.length, 1)
  state.agents = [settled]
  assert.equal((await refresh()).task.otherAgents.length, 1)
  state.agents = [tester]
  await refresh()
  state.agents = []
  await refresh()
  state.agents = [settled]
  assert.equal((await refresh()).task.otherAgents.length, 1)
})

test('settled roles expire on workspace removal and worker restart', async t => {
  const settled = { ...tester, task: null, state: 'done' }
  const { state, task, refresh } = await taskScanFixture(t, [tester])
  state.list.workspaces = []
  await refresh()
  state.list.workspaces = [task]
  state.agents = [settled]
  assert.equal((await refresh()).rows[0].agents[0].role, 'codex')
  state.agents = [tester]
  assert.equal((await refresh()).rows[0].agents[0].role, 'tester')
  deactivate()
  const restarted = await taskScanFixture(t, [settled])
  await restarted.open(restarted.task.id)
  assert.equal(restarted.get().task.otherAgents.length, 1)
})

test('Task activity discards expired sessions and untracked workspaces while retaining still-open agents', async t => {
  const { state, task, other, get, open, refresh, change } = await taskScanFixture(t)
  state.agents = [{ terminalId: null, title: null, agent: 'codex', sessionId: 'live', state: 'working', stateStartedAt: 1 }]
  assert.equal((await open(task.id)).ok, true)
  const event = (workspaceId, sessionId, receivedAt) => change({ workspaceId, sessionId, receivedAt, state: 'working' })
  await event(task.id, 'live', 1)
  await event(task.id, 'recent-closed', 2)
  await event(task.id, 'recent-closed', 3)
  assert.equal(get().task.activity.filter(entry => entry.source === 'Agent').length, 2)
  await Promise.all(Array.from({ length: 70 }, (_, i) => event(task.id, 'closed-' + i, i + 4)))
  const recent = get().task.activity
  await event(task.id, 'live', 80)
  assert.deepEqual(get().task.activity, recent, 'the open agent keeps its state even after its activity row is evicted')
  await event(task.id, 'recent-closed', 81)
  assert.ok(get().task.activity.some(entry => entry.source === 'Agent' && entry.at === 81),
    'an evicted session that is absent from the listing starts with no saved state')
  await event(other.id, 'untracked', 82)
  await mkdir(join(other.path, '.flow'))
  await refresh()
  assert.equal((await open(other.id)).ok, true)
  assert.deepEqual(get().task.activity, [], 'a newly tracked workspace starts without events from before it was tracked')
})

const inventoryRepos = [
  { id: 'folder', kind: 'folder', displayName: 'shop', projectGroupId: 'g1' },
  { id: 'r-web', kind: 'git', displayName: 'web', projectGroupId: 'g1', projectGroupOrder: 0 },
  { id: 'r-api', kind: 'git', displayName: 'api', projectGroupId: 'g1', projectGroupOrder: 1,
    gitRemoteIdentity: { canonicalKey: 'git:example/shop-api' } },
  { id: 'r-kiosk', kind: 'git', displayName: 'kiosk_app', projectGroupId: 'g2' },
  { id: 'r-mc', kind: 'git', displayName: 'ass3m' }
]
const gitAt = (path, ...args) => execFileSync('git', ['-C', path, '-c', 'user.name=t', '-c', 'user.email=t@t',
  ...args], { encoding: 'utf8', stdio: 'pipe' }).trim()
const planAt = ws => join(ws.path, '.flow/plan.md')
const pane = (terminalId, state = 'working', title = 'builder · test') => ({ terminalId, state, title, stateStartedAt: 1 })

async function projectFixture(t, runner = cliStub({ repos: inventoryRepos })) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tracker-project-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  t.after(deactivate)
  const projects = []
  const list = { workspaces: [], truncated: false }
  const calls = [], posts = [], launches = []
  const sidebarPosts = []
  const state = { agents: {}, time: 1000 }
  const rpc = {}, events = {}, commands = {}
  t.mock.method(Date, 'now', () => state.time)
  t.mock.method(globalThis, 'setInterval', () => ({ unref() {} }))
  async function add(id, projectId = 'r-' + id, branch = 'feature/' + id, ticket = 'DEMO-1201') {
    const path = join(root, id)
    const repo = join(root, projectId || 'unknown')
    if (!projects.some(p => p.path === repo)) {
      gitAt(root, 'init', '-qb', 'main', repo)
      gitAt(repo, 'commit', '--allow-empty', '-qm', 'base')
      projects.push({ id: projectId, hostId: 'local', kind: 'git', path: repo })
    }
    gitAt(repo, 'worktree', 'add', '-qb', branch, path)
    const ws = { id, name: id, projectId, project: projectId, path, kind: 'worktree', hostId: 'local' }
    list.workspaces.push(ws)
    await mkdir(join(path, '.flow'))
    await writeFile(planAt(ws), 'Status: built\nBranch: refs/heads/' + branch + '\nTicket: ' + ticket +
      '\nNext: ' + (id === 'web' ? 'Builder — build' : 'Owner — approve') + '\nDispatch: ctx_' + id + '\n')
    return ws
  }
  const start = () => activate({
    panels: { handle(name, fn) { rpc[name.slice(8)] = fn }, post(name) {
      if (name === 'tracker.changed') posts.push(rpc.get())
      if (name === 'sidebar.changed') sidebarPosts.push(rpc.sidebar())
    } },
    events: { on(name, fn) { events[name] = fn } }, commands: { register(name, fn) { commands[name] = fn } },
    log: console.error,
    host: { async call(name, input) {
      calls.push([name, input])
      switch (name) {
        case 'workspace.list':
          if (state.failed) throw Error('offline')
          await state.onList?.()
          return list
        case 'workspace.readContext': return state.readContext ? state.readContext() : { workspaceId: state.selected }
        case 'project.list': return { projects }
        case 'agents.list':
          await state.onAgents?.(input)
          return { agents: state.agents[input.workspaceId] ?? [] }
        case 'statusBar.update':
          state.status = input.text
          state.statusSnapshot = posts.at(-1)
          return
        case 'terminal.focus': return { focused: true }
        case 'workspace.open':
        case 'editor.open': return { opened: true }
        case 'storage.get': return { value: null }
        case 'storage.set':
        case 'storage.delete': return { ok: true }
        case 'terminal.list': return { terminals: [] }
        default: assert.fail(name)
      }
    } }
  }, runner, async args => { launches.push(args) })
  return { add, start, list, state, rpc, calls, posts, sidebarPosts, events, commands, launches, runner,
    refresh: () => rpc.get({ refresh: true }), open: workspaceId => rpc.task({ workspaceId }),
    model: (scope = 'all') => trackerModel(rpc.get(), scope) }
}

test('sidebar T4 keeps B loading across an obsolete scan and a stale context read', async t => {
  const { add, start, state, events, refresh, rpc, sidebarPosts } = await projectFixture(t)
  const a = await add('api')
  const b = await add('web', a.projectId)
  await writeFile(planAt(a), '# First task\nStatus: planned\n')
  await writeFile(planAt(b), '# Second task\nStatus: planned\n')
  const context = ws => ({ workspaceId: ws.id, displayName: ws.name })
  state.selected = a.id
  await start()
  assert.equal(rpc.sidebar().title, 'First task')
  sidebarPosts.length = 0

  let release
  let entered
  const held = new Promise(resolve => { release = resolve })
  const started = new Promise(resolve => { entered = resolve })
  state.onAgents = async () => { entered(); await held }
  const inFlight = refresh()
  await started
  const changed = events['workspace.changed']({ context: context(b) })
  try {
    assert.deepEqual(rpc.sidebar(), { state: 'loading', name: 'web' })
  } finally {
    release()
  }
  await Promise.all([inFlight, changed])
  assert.deepEqual(sidebarPosts, [{ state: 'loading', name: 'web' }])

  state.selected = b.id
  await refresh()
  assert.deepEqual(sidebarPosts.map(({ state, name, title }) => [state, name, title]),
    [['loading', 'web', undefined], ['task', 'web', 'Second task']])
})

test('sidebar T3 T4 T19 discards an obsolete scan and follows the confirmed active workspace', async t => {
  const { add, start, state, events, refresh, rpc, sidebarPosts } = await projectFixture(t)
  const a = await add('api')
  const b = await add('web', a.projectId)
  const c = await add('other')
  c.project = a.project
  await writeFile(planAt(a), '# First task\nStatus: planned\n')
  await writeFile(planAt(b), '# Second task\nStatus: planned\n')
  await writeFile(planAt(c), '# Third task\nStatus: planned\n')
  const context = ws => ({ workspaceId: ws.id, displayName: ws.name })
  const changed = context => events['workspace.changed']({ context })
  state.selected = a.id
  await start()
  sidebarPosts.length = 0

  let release, entered
  const held = new Promise(resolve => { release = resolve })
  const started = new Promise(resolve => { entered = resolve })
  state.onAgents = async () => { entered(); await held }
  const inFlight = refresh()
  await started
  const toB = changed(context(b))
  const toA = changed(context(a))
  try {
    await writeFile(planAt(a), '# Changed task\nStatus: planned\n')
  } finally {
    release()
  }
  await Promise.all([inFlight, toB, toA])
  assert.deepEqual(sidebarPosts.map(({ name, title }) => [name, title]),
    [['web', undefined], ['api', undefined], ['api', 'Changed task']])

  sidebarPosts.length = 0
  state.selected = b.id
  await changed(context(b))
  assert.deepEqual(sidebarPosts.map(({ name, title }) => [name, title]), [['web', undefined], ['web', 'Second task']])
  sidebarPosts.length = 0
  await changed(context(b))
  assert.deepEqual(sidebarPosts, [])
  state.selected = c.id
  await events['workspace.changed']({})
  assert.equal(rpc.sidebar().title, 'Second task')
  await refresh()
  assert.deepEqual(sidebarPosts.map(({ name, title }) => [name, title]), [['other', 'Third task']])

  for (const context of [null, { displayName: 'Unidentified' }]) {
    sidebarPosts.length = 0
    state.readContext = () => context
    await changed(context)
    assert.deepEqual(sidebarPosts.map(({ state, name }) => [state, name]), [
      ['loading', context?.displayName ?? null], ['unresolved', context?.displayName ?? null]
    ])
  }
})

test('sidebar T4 publishes from the repeat and reports an invalidated active row', async t => {
  const { add, start, open, state, sidebarPosts, refresh, rpc } = await projectFixture(t)
  const api = await add('api')
  state.selected = api.id
  await start()
  assert.equal((await open(api.id)).ok, true)
  sidebarPosts.length = 0
  await writeFile(planAt(api), '# Before retry\nStatus: planned\n')
  let scans = 0
  state.onAgents = async () => {
    if (++scans === 1) await writeFile(planAt(api), '# After retry\nStatus: building\n')
  }
  await refresh()
  assert.equal(scans, 2)
  assert.deepEqual(sidebarPosts.map(model => model.title), ['After retry'])
  assert.equal(rpc.get().task.stale, false)

  state.onAgents = () => rename(planAt(api), planAt(api) + '.saved')
  await refresh()
  assert.equal(rpc.get().task.stale, true)
  assert.deepEqual(sidebarPosts.at(-1), {
    state: 'unresolved', name: 'api', reason: 'The active checkout or task files could not be read.'
  })
})

test('sidebar T4 publishes the scan when the full page changes tasks during it', async t => {
  const { add, start, open, state, rpc, posts, sidebarPosts, refresh } = await projectFixture(t)
  const api = await add('api')
  const web = await add('web')
  state.selected = api.id
  await start()
  assert.equal((await open(api.id)).ok, true)
  sidebarPosts.length = posts.length = 0
  await writeFile(planAt(api), '# Current sidebar title\nStatus: planned\n')
  let release, entered
  const held = new Promise(resolve => { release = resolve })
  const started = new Promise(resolve => { entered = resolve })
  state.onAgents = async () => { entered(); await held }
  let reads = 0
  state.readContext = () => {
    if (++reads === 2) assert.equal(rpc.sidebar().title, 'Current sidebar title')
    return { workspaceId: api.id }
  }
  const inFlight = refresh()
  await started
  const switched = open(web.id)
  release()
  await inFlight
  assert.equal((await switched).ok, true)
  assert.deepEqual(sidebarPosts.map(model => model.title), ['Current sidebar title'])
  assert.deepEqual(posts.map(snapshot => snapshot.task?.workspaceId), [web.id])
})

test('sidebar T1 T2 projects only display fields and reading it does no work', async t => {
  const { add, start, list, state, calls, rpc, runner } = await projectFixture(t)
  const api = await add('private-workspace-id', 'private-project-id')
  const primary = { ...api, name: 'Primary checkout', path: join(api.path, '..', api.projectId), project: 'Example repo' }
  list.workspaces = [primary]
  await mkdir(join(primary.path, '.flow'))
  const sha = gitAt(primary.path, 'rev-parse', 'HEAD')
  await writeFile(planAt(primary), '# Task title\nStatus: built\nTicket: DEMO-18\nBranch: refs/heads/main\nNext: Owner — read .flow/plan.md\n')
  await writeFile(join(primary.path, '.flow/review-r1.md'), 'Verdict: PASS\nReviewed SHA: ' + sha)
  await writeFile(join(primary.path, '.flow/test-report-1.md'), 'Result: PASS\nTested SHA: ' + sha)
  state.agents[api.id] = [{ ...pane('private-terminal-id', 'waiting', 'lead · private-pane-title'),
    sessionId: 'private-session-id' }]
  state.selected = api.id
  await start()
  calls.length = runner.calls.length = 0
  const model = rpc.sidebar()
  assert.deepEqual(model, {
    state: 'task', name: 'Primary checkout', repo: 'Example repo', branch: 'main',
    ticket: 'DEMO-18', title: 'Task title', stage: { label: 'Review', position: 5 },
    phase: 'Built', owner: true, next: 'Owner — read .flow/plan.md',
    agents: [{ name: 'Tech Lead', state: 'needs', label: 'Needs you' }], review: 'Passed', qa: 'PASS'
  })
  for (const sentinel of [api.id, api.projectId, primary.path, sha, 'private-terminal-id', 'private-session-id']) {
    assert.ok(!JSON.stringify(model).includes(sentinel))
  }
  assert.deepEqual([calls, runner.calls], [[], []])
})

test('sidebar T5 T6 distinguishes no task, unavailable data and the Tracker folder', async t => {
  const { add, start, list, state, events, posts, rpc, refresh } = await projectFixture(t, cliStub({
    repos: inventoryRepos, fallback: async args => assert.equal(args[0], 'plugin')
  }))
  const api = await add('api')
  const web = await add('web')
  const primaryPath = join(web.path, '..', web.projectId)
  await mkdir(join(primaryPath, '.flow'))
  const nestedPath = join(web.path, 'nested')
  await mkdir(join(nestedPath, '.flow'), { recursive: true })
  const remote = { ...web, id: 'remote', hostId: 'ssh:remote' }
  const missing = { ...web, id: 'missing', path: web.path + '-missing' }
  const invalid = { ...web, id: 'invalid', path: 'relative/path' }
  const nested = { ...web, id: 'nested', path: nestedPath }
  const primary = { ...web, id: 'primary', path: primaryPath }
  const folder = { id: 'folder', kind: 'folder', hostId: null, path: join(web.path, '..'), name: 'Local folder' }
  const marker = ensureTabFile()
  const tracker = { ...folder, id: 'tracker', name: 'ASS3M', path: tabFolder() }
  list.workspaces.push(remote, missing, invalid, nested, primary, folder, tracker)
  const select = async (id, name = id) => {
    state.readContext = () => id === null ? null : { workspaceId: id, displayName: name }
    await events['workspace.changed']({ context: state.readContext() })
    return rpc.sidebar()
  }
  state.selected = api.id
  await start()
  const expectState = (model, state, name) => assert.deepEqual(model, { state, name })
  const unavailable = (model, name, reason) => assert.deepEqual(model, { state: 'unresolved', name, reason })
  expectState(await select(tracker.id), 'tracker', 'ASS3M')
  assert.equal(rpc.get().lastSelected.workspaceId, api.id)
  const stateRoot = process.env.XDG_STATE_HOME
  const linked = join(web.path, 'state-link')
  await symlink(stateRoot, linked)
  process.env.XDG_STATE_HOME = linked
  try {
    list.truncated = true
    expectState(await select(tracker.id), 'tracker', 'ASS3M')
    assert.equal(rpc.get().lastSelected.workspaceId, api.id)
    list.truncated = false
    await rm(marker)
    expectState(await select(tracker.id), 'no-task', 'ASS3M')
    await assert.rejects(readFile(marker), { code: 'ENOENT' })
    assert.deepEqual(await rpc.openTab(), { ok: true })
    assert.equal(await readFile(marker, 'utf8'), '')
  } finally {
    process.env.XDG_STATE_HOME = stateRoot
  }
  await writeFile(marker, 'unrelated file')
  expectState(await select(tracker.id), 'no-task', 'ASS3M')
  await writeFile(marker, '')
  expectState(await select(primary.id), 'no-task', web.name)
  expectState(await select(folder.id), 'no-task', 'Local folder')
  unavailable(await select(remote.id), web.name, 'The active workspace is on a remote host.')
  unavailable(await select(nested.id), web.name, 'The active path is nested in a checkout.')
  unavailable(await select(invalid.id), web.name, 'The active workspace has no readable local worktree path.')
  unavailable(await select(missing.id), web.name, 'The active checkout is missing.')
  unavailable(await select(null), null, 'Orca has no active workspace.')
  unavailable(await select('unknown', 'Known label'), 'Known label', 'Active workspace is not listed.')

  posts.length = 0
  state.readContext = () => ({ workspaceId: 'unknown', displayName: 'Renamed label' })
  await refresh()
  unavailable(rpc.sidebar(), 'Renamed label', 'Active workspace is not listed.')
  assert.deepEqual(posts, [], 'a sidebar-only label change leaves the editor snapshot alone')
  state.failed = true
  await refresh()
  unavailable(rpc.sidebar(), 'Renamed label', 'Orca workspace list unavailable.')
  state.failed = false
  state.readContext = () => { throw Error('offline') }
  await refresh()
  unavailable(rpc.sidebar(), null, 'Orca workspace context unavailable.')

  list.truncated = true
  assert.equal((await select(api.id)).state, 'task')
  unavailable(await select('missing-from-partial-list'), 'missing-from-partial-list', 'Orca returned a partial workspace list.')
  const flow = join(api.path, '.flow')
  await rename(flow, flow + '.saved')
  expectState(await select(api.id), 'no-task', api.name)
  await writeFile(flow, 'not a directory')
  expectState(await select(api.id), 'no-task', api.name)
  await rm(flow)
  await symlink(flow + '.saved', flow)
  expectState(await select(api.id), 'no-task', api.name)
  await rm(flow)
  await rename(flow + '.saved', flow)
  await rename(join(api.path, '.git'), join(api.path, '.git.saved'))
  unavailable(await select(api.id), api.name, 'The active checkout or task files could not be read.')
})

test('sidebar T7 T8 T9 preserves the open Task and agent cursor when opening Full view', async t => {
  const runner = cliStub({ fallback: async () => {
    state.selected = 'tracker'
    await events['workspace.changed']({ context: { workspaceId: 'tracker', displayName: 'ASS3M' } })
  } })
  const { add, start, state, events, list, calls, rpc, open, commands } = await projectFixture(t, runner)
  await add('api')
  await add('web')
  ensureTabFile()
  list.workspaces.push({ id: 'tracker', kind: 'folder', hostId: null, path: tabFolder(), name: 'ASS3M' })
  state.selected = 'api'
  state.agents.api = [pane('first', 'waiting'), pane('second', 'waiting')]
  await start()
  assert.equal((await open('web')).ok, true)
  assert.equal(rpc.sidebar().name, 'api')
  await rpc.next()
  assert.equal(rpc.get().agents.next.terminalId, 'second')
  const { task, lastSelected } = rpc.get()
  calls.length = 0
  assert.deepEqual(await rpc.openTab(), { ok: true })
  assert.deepEqual(rpc.get().task, task)
  assert.deepEqual(rpc.get().lastSelected, lastSelected)
  assert.equal(rpc.get().agents.next.terminalId, 'second')
  assert.equal(rpc.sidebar().state, 'tracker')
  assert.ok(calls.every(([name]) => !['workspace.open', 'editor.open', 'terminal.focus'].includes(name)))
  assert.equal(await commands['tracker.open'](), undefined)
  assert.equal(rpc.get().task, null)
  assert.equal(rpc.sidebar().state, 'tracker')
})

test('sidebar T21 retains current agent waits and reports held or unsafe plan reasons', async t => {
  const { add, start, state, rpc, refresh } = await projectFixture(t)
  const api = await add('api')
  state.selected = api.id
  await start()
  assert.equal(rpc.sidebar().owner, true)
  assert.deepEqual(rpc.sidebar().agents, [])
  await writeFile(planAt(api), '# Held\nStatus: planned\nBranch: refs/heads/other\nNext: Owner — approve\n')
  state.agents.api = [pane('current-agent', 'waiting')]
  await refresh()
  assert.equal(rpc.sidebar().owner, false)
  assert.equal(rpc.sidebar().next, 'Plan for refs/heads/other: Owner — approve')
  assert.equal(rpc.sidebar().agents[0].state, 'needs')
  await writeFile(planAt(api), '# Held\nStatus: planned\nBranch: refs/heads/other\n')
  state.onAgents = () => { throw Error('unavailable') }
  await refresh()
  assert.equal(rpc.sidebar().next, 'Plan for refs/heads/other')
  assert.equal(rpc.sidebar().agents, null)
  delete state.onAgents
  state.agents.api = []
  await writeFile(planAt(api), 'Status: planned\nBranch: refs/heads/feature/api\n')
  await refresh()
  assert.equal(rpc.sidebar().next, 'Next step not recorded')
  await rename(planAt(api), planAt(api) + '.saved')
  await symlink(planAt(api) + '.saved', planAt(api))
  await refresh()
  assert.equal(rpc.sidebar().owner, false)
  assert.equal(rpc.sidebar().next, 'Plan file unsafe')
})

test('a settled role follows its checkout but not a replacement under the same workspace id', async t => {
  const { add, start, refresh, state, list } = await projectFixture(t)
  const api = await add('api')
  const replacement = await add('replacement', 'r-api')
  state.agents.api = [tester]
  await start()
  state.agents.api = [{ ...tester, task: null, state: 'done' }]
  assert.equal((await refresh()).rows.find(row => row.id === api.id).agents[0].role, 'tester')
  list.workspaces = [{ ...api, path: replacement.path }]
  assert.equal((await refresh()).rows[0].agents[0].role, 'codex')
})

test('only an unreadable checkout keeps finished agents’ roles, activity and failures for its recovery', async t => {
  const { add, start, open, refresh, state, list, events, rpc } = await projectFixture(t)
  const api = await add('api')
  const replacement = await add('replacement', 'r-api')
  const listed = list.workspaces = [api]
  const plan = planAt(api)
  const flow = join(api.path, '.flow')
  const working = { ...tester, terminalId: 'pane' }
  const finished = { ...working, task: null, state: 'done' }
  await start()
  async function read() {
    assert.ok((await open('api')).ok)
    const { task, rows } = rpc.get()
    return [rows[0].agents[0].role, rows[0].agents[0].label,
      task.activity.filter(item => item.source === 'Agent').map(item => item.name + ' ' + item.text)]
  }
  const remembered = ['tester', 'Failed', ['QA Tester Failed']]
  const forgotten = ['codex', 'Done', []]
  async function finish() {
    state.agents.api = [working]
    await refresh()
    state.agents.api = [finished]
    await events['agent.status.changed']({ workspaceId: 'api', terminalId: 'pane', sessionId: 'chat', state: 'done',
      receivedAt: 2, mainAgent: { state: 'done', outcome: 'failure' } })
    assert.deepEqual(await read(), remembered)
  }
  await finish()
  await rename(plan, plan + '.saved')
  await mkdir(plan)
  for (let scan = 0; scan < 2; scan++) {
    const { rows, unavailable } = await refresh()
    assert.deepEqual([rows, unavailable.map(entry => entry.reason)], [[], ['unreadable']])
  }
  await rm(plan, { recursive: true })
  await rename(plan + '.saved', plan)
  await refresh()
  assert.deepEqual(await read(), remembered)

  const away = path => [() => rename(path, path + '.away'), () => rename(path + '.away', path)]
  for (const [lose, restore] of [away(api.path), away(flow),
    [() => { list.workspaces = [] }, () => { list.workspaces = listed }]]) {
    await lose()
    assert.deepEqual((await refresh()).rows, [])
    await restore()
    await refresh()
    assert.deepEqual(await read(), forgotten)
    await finish()
  }
  await rename(plan, plan + '.saved')
  await mkdir(plan)
  await refresh()
  list.workspaces = [{ ...api, path: replacement.path }]
  await refresh()
  const [role, , activity] = await read()
  assert.deepEqual([role, activity], ['codex', []])
})

test('T1 inventory validates IDs and projects names without inventing a group name', async t => {
  const repo = inventoryRepos[1]
  const runner = cliStub({ repos: [...inventoryRepos, ...[
    { id: ' ' }, { id: 'bad', kind: 'other' }, { id: 'order', projectGroupOrder: '1' },
    { id: 'key', gitRemoteIdentity: { canonicalKey: '' } }, { id: 'name', displayName: null },
    { id: 'group', projectGroupId: '' }, { id: 'dup' }, { id: 'dup' }
  ].map(fields => ({ ...repo, ...fields })), { ...repo, id: 'solo', projectGroupId: 'g3' },
  { ...repo, id: 'two', projectGroupOrder: 2, projectGroupId: 'g3' }] })
  const { start, rpc } = await projectFixture(t, runner)
  await start()
  const { repos, state, fetchedAt } = rpc.get().inventory
  assert.deepEqual([state, fetchedAt], ['available', 1000])
  assert.deepEqual(Object.keys(repos).sort(), ['folder', 'r-api', 'r-kiosk', 'r-mc', 'r-web', 'solo', 'two'])
  assert.deepEqual(repos['r-api'], { id: 'r-api', name: 'api', kind: 'git', groupKey: 'group:g1',
    sectionLabel: 'shop', order: 1, identity: 'git:example/shop-api' })
  assert.equal(repos.solo.sectionLabel, 'web +1')
  assert.equal(repos['r-kiosk'].sectionLabel, 'kiosk_app')
  assert.equal(repos['r-mc'].sectionLabel, 'ass3m')
  assert.deepEqual(runner.calls, [['repo', 'list', '--environment', 'local', '--json']])
})

test('T2 inventory spans scans, retries with backoff, expires and ignores late settlements', async t => {
  let resolve, reject
  const runner = cliStub({ defer: () => new Promise((yes, no) => { resolve = yes; reject = no }) })
  const { state, start, rpc, posts, calls, refresh, add } = await projectFixture(t, runner)
  await add('api')
  await start()
  await refresh()
  assert.equal(rpc.get().inventory.state, 'unavailable')
  assert.equal(trackerModel(rpc.get(), 'all').sections[0].label, 'r-api · group unverified')
  assert.equal(runner.calls.length, 1)
  posts.length = 0
  state.onList = () => {
    delete state.onList
    resolve({ stdout: JSON.stringify({ ok: true, result: { repos: inventoryRepos } }) })
  }
  await refresh()
  assert.deepEqual(posts.map(s => s.inventory.state), ['available'])
  const scan = async (seconds, count) => {
    state.time = 1000 + seconds * 1000
    await refresh()
    assert.equal(runner.calls.length, count, seconds + 's')
  }
  await scan(59, 1)
  await scan(61, 2)
  await scan(62, 2)
  const failed = async () => {
    reject(Error('timeout'))
    await new Promise(done => setImmediate(done))
    await refresh()
    assert.equal(rpc.get().inventory.state, 'stale')
    assert.equal(rpc.get().inventory.repos['r-api'].sectionLabel, 'shop')
  }
  await failed()
  for (const [seconds, count] of [[77, 3], [107, 4], [167, 5], [287, 6]]) {
    await scan(seconds - 1, count - 1)
    await scan(seconds, count)
    await failed()
  }
  await scan(301, 6)
  assert.equal(trackerModel(rpc.get(), 'all').sections[0].key, 'repo:r-api')
  assert.deepEqual(rpc.get().inventory, { state: 'unavailable', fetchedAt: 1000, repos: {} })
  await scan(587, 7)
  deactivate()
  calls.length = posts.length = 0
  resolve({ stdout: JSON.stringify({ ok: true, result: { repos: inventoryRepos } }) })
  await new Promise(done => setImmediate(done))
  assert.deepEqual([calls, posts], [[], []])
})

test('T2 cold invalid inventory replies leave scans available', async t => {
  const replies = ['?', '{"ok":false,"result":{"repos":[]}}', '{"ok":true,"result":{"repos":{}}}',
    '{"ok":true,"result":{"repos":[],"truncated":true}}']
  const { start, refresh, state, runner, add } = await projectFixture(t, cliStub({
    defer: () => replies.length ? { stdout: replies.shift() } : Promise.reject(Error('offline'))
  }))
  await add('api')
  await start()
  for (let i = 1; i <= 5; i++) {
    const snapshot = await refresh()
    assert.equal(snapshot.inventory.state, 'unavailable')
    assert.equal(snapshot.rows.length, 1)
    assert.equal(runner.calls.length, i)
    state.time += 300000
  }
})

test('T6 only safe, complete, unambiguous plans on the current branch link or require attention', async t => {
  const { add, start, state, refresh, open, rpc } = await projectFixture(t)
  await add('web')
  const ws = await add('api', 'r-api', 'feature/a')
  const plan = planAt(ws)
  const branch = 'Branch: refs/heads/feature/a\n'
  const ticket = 'Ticket: demo-1201\n'
  const next = 'Owner — approve'
  const write = fields => writeFile(plan, 'Status: planned\nNext: ' + next + '\n' + fields)
  await write(branch + ticket)
  await start()
  async function check(status, branchState, ticketState, reason = null) {
    const snapshot = await refresh()
    const row = snapshot.rows.find(r => r.id === 'api')
    const binding = row.binding
    assert.deepEqual([binding.state, binding.branchState, binding.ticketState, binding.reason],
      [status, branchState, ticketState, reason])
    const active = status === 'active'
    const held = status === 'held'
    assert.equal(row.owner, active)
    assert.equal(row.next, active ? next : held ? reason + ': ' + next : null)
    assert.equal(state.status, active ? 'ASS3M · 1 needs you' : 'ASS3M')
    assert.equal(binding.ticket, active && ticketState === 'valid' ? 'DEMO-1201' : null)
    const { needs, inert, sections } = trackerModel(snapshot, 'all')
    assert.deepEqual(needs.map(n => n.row.id), active ? ['api'] : [])
    assert.deepEqual(inert.map(n => n.workspaceId), held ? ['api'] : [])
    assert.equal(sections[0].bands.length, active && branchState === 'full' && ticketState === 'valid' ? 1 : 0)
    assert.ok((await open('api')).ok)
    const { task } = rpc.get()
    assert.equal(task.ticket, active && ticketState === 'valid' ? 'DEMO-1201' : null)
    assert.equal(task.warning, branchState === 'absent' ? null : reason)
    const intake = new Map(task.stages.intake.facts)
    if (branchState === 'absent') assert.equal(intake.get('Branch'), 'not recorded in plan')
    assert.equal(intake.get('Ticket'), held && ticketState === 'valid' ? 'DEMO-1201 (plan)' :
      ticketState === 'invalid' ? 'DEMO 1201 (plan)' : task.ticket)
    assert.equal(task.waits.length, active ? 1 : 0)
    assert.deepEqual(task.heldWait, held ? { text: next, reason, source: 'plan.md · Next: Owner (read-only)' } : null)
    assert.equal(task.next, row.next)
    assert.ok(!new Map(task.stages.review.facts).has('Next'))
  }
  await check('active', 'full', 'valid')
  gitAt(ws.path, 'branch', 'feature/b')
  gitAt(ws.path, 'symbolic-ref', 'HEAD', 'refs/heads/feature/b')
  await check('held', 'other', 'valid', 'Plan for refs/heads/feature/a')
  gitAt(ws.path, 'switch', '-q', '--detach')
  await check('held', 'other', 'valid', 'Plan for refs/heads/feature/a')
  gitAt(ws.path, 'switch', '-q', 'feature/a')
  for (const makeLink of [link, symlink]) {
    await rename(plan, plan + '.saved')
    await makeLink(plan + '.saved', plan)
    await check('unsafe', null, null, 'Plan file unsafe')
    await rm(plan)
    await rename(plan + '.saved', plan)
  }
  await write(ticket)
  await check('active', 'absent', 'valid', 'Branch: not recorded in plan')
  await write('')
  await check('active', 'absent', 'none', 'Branch: not recorded in plan')
  await write('Branch: feature/a\n' + ticket)
  await check('active', 'short', 'valid', 'short ref')
  for (const lines of [branch + branch, branch + 'Branch:\n', 'Branch: \n']) {
    await write(lines + ticket)
    await check('held', 'ambiguous', 'valid', 'Plan headers ambiguous')
  }
  await write(branch + ticket + 'x'.repeat(17000))
  await check('held', 'truncated', 'valid', 'Plan header incomplete')
  await write(branch + ticket + '## ' + 'x'.repeat(17000))
  await check('active', 'full', 'valid')
  for (const extra of [ticket, 'Ticket: \n']) {
    await write(branch + ticket + extra)
    await check('held', 'full', 'ambiguous', 'Ticket headers ambiguous')
  }
  await write(branch + 'Ticket: DEMO 1201')
  await check('active', 'full', 'invalid', 'Ticket not recognized')
  for (const value of ['none', '<uppercase key or none>']) {
    await write(branch + 'Ticket: ' + value)
    await check('active', 'full', 'none')
  }
})

test('T6b nested workspace never borrows its own or its parent’s records', async t => {
  const { start, add, state, rpc, list, refresh, calls, launches } = await projectFixture(t)
  const parent = await add('parent', 'r-api', 'parent', 'P-1')
  const inner = { ...parent, path: join(parent.path, 'inner'), id: 'w', name: 'inner' }
  list.workspaces = [inner]
  await mkdir(join(inner.path, '.flow'), { recursive: true })
  await writeFile(planAt(inner), 'Next: Owner — C-2\nTicket: C-2')
  for (const name of ['pr.md', 'review-r1.md', 'test-report-1.md']) await writeFile(join(parent.path, '.flow', name), 'P-1')
  state.agents.w = [pane('inner-pane')]
  await start()
  const [row] = rpc.get().rows
  assert.deepEqual([row.limited, row.label, row.stage, row.next, row.owner, row.agents[0].terminalId],
    ['not-root', 'Nested path', null, null, false, 'inner-pane'])
  assert.equal(state.status, 'ASS3M')
  assert.ok((await rpc.task({ workspaceId: 'w' })).ok)
  assert.equal(rpc.get().task.limited, true)
  calls.length = 0
  await unavailableActions(rpc, calls, launches, 'w')
  assert.ok(!JSON.stringify(rpc.get()).includes(gitAt(parent.path, 'rev-parse', 'HEAD').slice(0, 7)))
  assert.doesNotMatch(JSON.stringify(rpc.get()), /P-1|C-2|review-r1|test-report-1|pr\.md/)
  await rm(join(parent.path, '.flow'), { recursive: true })
  assert.equal((await refresh()).rows[0].limited, 'not-root')
})

test('T10 only the same unavailable checkout retains one last active wait until recovery or removal', async t => {
  const { start, add, list, state, refresh, calls, rpc, launches } = await projectFixture(t)
  const web = await add('web')
  const api = await add('api')
  const path = api.path
  const marker = join(path, '.git')
  await start()
  assert.equal(state.status, 'ASS3M · 1 needs you')
  const offline = async reason => {
    state.time += 1000
    calls.length = 0
    const snapshot = await refresh()
    assert.equal(snapshot.rows.some(r => r.id === 'api'), false)
    assert.equal(state.status, 'ASS3M')
    assert.equal(calls.some(([name, input]) => name === 'agents.list' && input.workspaceId === 'api'), false)
    const entries = snapshot.unavailable.filter(w => w.workspaceId === 'api')
    assert.deepEqual(entries.map(w => [w.name, w.branch, w.ticket, w.wait, w.reason]),
      [['api', 'feature/api', 'DEMO-1201', 'Owner — approve', reason]])
    for (const scope of ['all', 'repo']) {
      const { inert, needs } = trackerModel(snapshot, scope)
      assert.deepEqual(needs, [])
      assert.deepEqual(inert.map(i => [i.workspaceId, i.branch, i.seenAt, i.since]),
        [['api', 'feature/api', entries[0].seenAt, entries[0].since]])
    }
    assert.equal((await rpc.next()).message, 'No agent needs you.')
    calls.length = 0
    assert.equal((await rpc.focus({ workspaceId: 'api' })).ok, false)
    assert.equal((await rpc.task({ workspaceId: 'api' })).ok, false)
    assert.equal((await rpc.openFile({ workspaceId: 'api', name: 'plan.md' })).ok, false)
    await unavailableActions(rpc, calls, launches, 'api')
    return entries[0]
  }
  const recover = async () => {
    list.workspaces = [web, api]
    list.truncated = state.failed = false
    const snapshot = await refresh()
    assert.deepEqual(snapshot.unavailable, [])
    assert.equal(snapshot.rows.find(r => r.id === 'api').owner, true)
    assert.equal(state.status, 'ASS3M · 1 needs you')
  }
  await rename(path, path + '-away')
  const first = await offline('missing-path')
  assert.deepEqual([first.seenAt, first.since], [1000, 2000])
  assert.deepEqual(await offline('missing-path'), first)
  await rename(path + '-away', path)
  await recover()
  list.truncated = true
  await rename(marker, marker + '.save')
  await offline('unreadable')
  await rename(marker + '.save', marker)
  await recover()
  list.truncated = true
  list.workspaces = [web]
  await offline('partial-list')
  await recover()
  state.failed = true
  await offline('list-unavailable')
  assert.deepEqual(rpc.get().rows, [])
  assert.equal(rpc.get().unavailable.length, 2)
  await recover()
  for (const replacement of [{ projectId: 'different' }, { path: path + '-other' }, { id: 'replacement' }]) {
    await rename(path, path + '-away')
    await offline('missing-path')
    list.truncated = true
    list.workspaces = [web, { ...api, ...replacement }]
    assert.deepEqual((await refresh()).unavailable, [])
    await rename(path + '-away', path)
    await recover()
  }
  list.workspaces = [web]
  assert.deepEqual((await refresh()).unavailable, [])
  await recover()
  await rename(join(path, '.flow'), join(path, 'saved'))
  assert.deepEqual((await refresh()).unavailable, [])
  await rename(join(path, 'saved'), join(path, '.flow'))
  await recover()
  await writeFile(planAt(api), 'Next: Owner — held\nBranch: other')
  await refresh()
  state.failed = true
  assert.equal((await refresh()).unavailable.find(w => w.workspaceId === 'api').wait, null)
})

test('T1 T3 T13 All worktrees separates projects by ID and keeps Current repository flat', async t => {
  const { add, start, list, model, state, refresh } = await projectFixture(t)
  for (const id of ['web', 'kiosk', 'mc', 'x', 'y']) await add(id)
  for (const id of ['a', 'b', 'c']) {
    const ws = await add(id, '')
    if (id !== 'c') delete ws.projectId
  }
  list.workspaces.push({ ...list.workspaces[0], kind: 'folder', id: 'folder' })
  await start()
  for (const scope of ['all', null]) {
    const { sections, count } = model(scope)
    assert.equal(count, 8)
    assert.deepEqual(sections.map(s => s.label).sort(), [
      'a · repo unknown', 'ass3m', 'b · repo unknown', 'c · repo unknown', 'kiosk_app',
      'r-x · group unverified', 'r-y · group unverified', 'shop'
    ])
    assert.ok(sections.every(s => s.count === 1 && !s.bands.length))
  }
  state.selected = 'web'
  await refresh()
  assert.deepEqual(model('repo').groups.flatMap(g => g.rows.map(r => r.id)), ['web'])
  assert.deepEqual(model('repo').sections, [])
  assert.deepEqual(model('repo').needs.map(n => n.row.id), ['a', 'b', 'c', 'kiosk', 'mc', 'x', 'y'])
})

test('T4 T5 T7 T8 T10h band labels distinguish matching names, branches and offline siblings', async t => {
  const repos = [...inventoryRepos,
    ...['1', '2'].flatMap(n => [
      { id: 'abcdef12-' + n, displayName: 'api', kind: 'git', projectGroupId: 'g1' },
      { id: 'docs-' + n, displayName: 'docs', kind: 'git', projectGroupId: 'docs-group-' + n }
    ])]
  const { add, start, model, refresh, list, state, open, rpc } = await projectFixture(t, cliStub({ repos }))
  for (const n of ['1', '2']) {
    await add('docs' + n, 'docs-' + n)
    await add('api' + n, 'abcdef12-' + n)
  }
  await add('kiosk', 'r-kiosk', 'kiosk', 'KSK-1042')
  await start()
  const shop = () => model().sections.find(s => s.label === 'shop')
  assert.deepEqual(model().sections.filter(s => s.label.startsWith('docs')).map(s => s.label).sort(),
    ['docs · docs-group-1', 'docs · docs-group-2'])
  assert.deepEqual(shop().bands[0].rows.map(row => row.repoLabel), ['api · abcdef12-1', 'api · abcdef12-2'])
  assert.deepEqual(model().needs.slice(0, 2).map(n => [n.path, n.target]), [
    [['shop', 'DEMO-1201', 'api · abcdef12-1'], { workspaceId: 'api1' }],
    [['shop', 'DEMO-1201', 'api · abcdef12-2'], { workspaceId: 'api2' }]
  ])
  await open('api1')
  assert.deepEqual(rpc.get().task.ticketHeader.tabs.map(tab => tab.label), ['api · abcdef12-1', 'api · abcdef12-2'])
  await open('kiosk')
  assert.equal(rpc.get().task.ticketHeader, null)
  assert.equal(model().sections.find(s => s.label === 'kiosk_app').rows[0].ticket, 'KSK-1042')
  list.workspaces = []
  await add('web', 'r-web', 'fix/DEMO-1201-login-form')
  const api = await add('api', 'r-api', 'fix/DEMO-1201-cache-types')
  state.agents.api = [pane('api-terminal')]
  await refresh()
  const [band] = shop().bands
  assert.equal(band.label, 'DEMO-1201 · 2 repos')
  assert.deepEqual(band.rows.map(r => [r.id, r.branch, r.stage, r.roles[0]?.terminalId, r.next, r.review.state]), [
    ['web', 'fix/DEMO-1201-login-form', 'review', undefined, 'Builder — build', 'missing'],
    ['api', 'fix/DEMO-1201-cache-types', 'review', 'api-terminal', 'Owner — approve', 'missing']
  ])
  list.workspaces = list.workspaces.filter(w => w !== api)
  await add('payment', 'r-api', 'fix/DEMO-1201-login-form', 'DEMO-1300')
  await refresh()
  assert.deepEqual(shop().bands, [])
  list.workspaces[0].name = 'web-a'
  const other = await add('web-b', 'r-web')
  await refresh()
  assert.equal(shop().bands[0].label, 'DEMO-1201 · 1 repos · 2 worktrees')
  await rename(other.path, other.path + '-moved')
  await refresh()
  assert.deepEqual(shop().bands[0].rows.map(r => r.repoLabel), ['web · web-a', 'web · web-b'])
  await open('web')
  assert.deepEqual(rpc.get().task.ticketHeader.tabs.map(tab => [tab.label, tab.unavailable]),
    [['web · web-a', false], ['web · web-b', true]])
  assert.deepEqual(model().inert[0].path, ['shop', 'DEMO-1201', 'web · web-b'])
})

test('T9 T17 Needs you routes Owner and chat to workspaces, failed terminals first and held plans nowhere', async t => {
  const { add, state, start, events, calls, model, rpc } = await projectFixture(t)
  await add('web')
  await add('api')
  await add('both')
  for (const id of ['chat', 'held', 'inert']) {
    const ws = await add(id)
    await writeFile(planAt(ws), id === 'chat' ? 'Status: planned' : 'Branch: other\nNext: Owner — check')
  }
  state.agents = { web: [pane('waiting', 'waiting'), pane('failed', 'done', 'tester · QA')],
    chat: [pane(null, 'waiting', null)], both: [pane('both', 'waiting')], held: [pane('live', 'waiting')] }
  await start()
  await events['agent.status.changed']({ workspaceId: 'web', terminalId: 'failed', state: 'done',
    mainAgent: { state: 'done', outcome: 'failure' }, receivedAt: 2 })
  const { needs, inert, sections } = model()
  assert.deepEqual(needs.map(n => [n.row.id, n.target]), [
    ['api', { workspaceId: 'api' }], ['both', { workspaceId: 'both' }], ['chat', { workspaceId: 'chat' }],
    ['held', { terminalId: 'live' }], ['web', { terminalId: 'failed' }]
  ])
  assert.equal(needs[3].held, 'Plan for other: Owner — check')
  assert.deepEqual(inert.map(i => [i.kind, i.workspaceId, i.target]), [['held', 'inert', undefined]])
  assert.deepEqual(sections.find(s => s.label === 'shop').waits[0].path, ['shop', 'DEMO-1201', 'api'])
  calls.length = 0
  for (const item of needs) assert.deepEqual(await rpc.focus(item.target), { ok: true })
  assert.deepEqual(calls, [
    ['workspace.open', { workspaceId: 'api' }], ['workspace.open', { workspaceId: 'both' }],
    ['workspace.open', { workspaceId: 'chat' }], ['terminal.focus', { terminalId: 'live' }],
    ['terminal.focus', { terminalId: 'failed' }]
  ])
})

for (const offline of [false, true]) test('T2f regroup ' + (offline ? 'offline' : 'readable') + ' sibling', async t => {
  const repos = [...inventoryRepos]
  const { start, add, state, model, refresh, open, rpc } = await projectFixture(t, cliStub({ repos }))
  await add('web')
  const api = await add('api')
  await start()
  if (offline) await rename(api.path, api.path + '-away')
  await refresh()
  assert.equal(model().sections[0].bands[0].label, 'DEMO-1201 · 2 repos')
  assert.ok((await open('web')).ok)
  assert.equal(rpc.get().task.ticketHeader.tabs.length, 2)
  repos[2] = { ...repos[2], projectGroupId: 'g2' }
  state.time += 61000
  await refresh()
  assert.equal(model().sections.length, 2)
  assert.equal(rpc.get().task.ticketHeader, null)
  const moved = model().sections.find(s => s.key === 'group:g2')
  assert.deepEqual(moved.rows.map(row => row.id), ['api'])
  assert.equal(moved.unavailable.length, offline ? 1 : 0)
  assert.ok(model().sections.every(s => !s.bands.length))
})

test('T14 T15 limited Task contains only workspace identity and live roles', () => {
  const task = taskModel({ id: 'w', name: 'inner', limited: 'not-root', agents: [
    { role: 'builder', title: 'builder · nested', terminalId: 'live', state: 'working' }
  ] })
  assert.equal(task.notice, 'This workspace is inside another checkout. ASS3M records are read only at a worktree root.')
  assert.deepEqual(task.facts, [['Repo', 'Unknown repository'], ['Repo ID', 'Unknown'],
    ['Repo identity', 'Not available'], ['Worktree', 'inner'], ['Workspace ID', 'w']])
  assert.equal(task.roles[1].terminalId, 'live')
  assert.deepEqual(task.activity, [])
  assert.equal(Object.keys(task.stages).length, 6)
  for (const detail of Object.values(task.stages)) {
    assert.equal(detail.summary, 'Not available for a nested path')
    assert.deepEqual(detail.records, [])
    assert.deepEqual(detail.facts, [])
  }
})

test('T11 T12 T14 switching repositories keeps each Task’s facts, records, activity and targets together', async t => {
  const repos = inventoryRepos.map(repo => repo.id === 'r-api' ? { ...repo, displayName: 'shop-api' } : repo)
  const { start, add, rpc, open, calls, runner, events, state } = await projectFixture(t, cliStub({ repos }))
  const heads = {}, reviewed = {}
  for (const id of ['web', 'api']) {
    const ws = await add(id)
    if (id === 'api') ws.name = 'api-DEMO-1201'
    const base = gitAt(ws.path, 'rev-parse', 'HEAD')
    gitAt(ws.path, 'commit', '--allow-empty', '-qm', 'work-' + id)
    heads[id] = gitAt(ws.path, 'rev-parse', 'HEAD')
    reviewed[id] = id === 'web' ? base : heads[id]
    const record = (name, text) => writeFile(join(ws.path, '.flow', name), text)
    await record('plan.md', await readFile(planAt(ws), 'utf8') + 'Base SHA: ' + base + '\n')
    await record('review-r1.md', 'Review type: Reviewer\nVerdict: PASS\nReviewed SHA: ' + reviewed[id])
    await record('test-report-1.md', 'Result: ' + (id === 'web' ? 'FAIL' : 'PASS') + '\nTested SHA: ' + heads[id])
    if (id === 'api') await record('pr.md', 'api')
    state.agents[id] = [pane('lead-' + id, 'working', 'lead · claude (main)'),
      pane(id, 'working', id === 'web' ? 'tester · web' : 'builder · api')]
  }
  await start()
  for (const id of ['web', 'api']) await events['agent.status.changed']({ workspaceId: id, terminalId: id,
    title: state.agents[id][1].title, state: id === 'web' ? 'done' : 'working', receivedAt: 100 })
  for (const id of ['web', 'api', 'web']) {
    const api = id === 'api'
    assert.ok((await open(id)).ok)
    const { task } = rpc.get()
    assert.equal(task.workspaceId, id)
    assert.equal(task.stage, api ? 'review' : 'verify')
    assert.deepEqual(task.ticketHeader.sharedLead, { state: 'unverified',
      text: 'Not verified — Orca records no Lead scope across worktrees. Each tab shows its repo’s own Lead.' })
    assert.deepEqual(task.ticketHeader.tabs.map(tab => [tab.workspaceId, tab.selected, tab.waiting]),
      [['web', !api, false], ['api', api, true]])
    assert.deepEqual(Object.keys(task.stages), ['intake', 'plan', 'build', 'verify', 'review', 'ship'])
    assert.deepEqual(Object.values(task.stages).map(s => s.summary), [
      'Ticket DEMO-1201 · Plan present', 'No record yet', '1 commit since base · Dispatch ctx_' + id,
      api ? 'test-report-1.md · PASS' : 'test-report-1.md · FAIL',
      api ? 'review-r1.md · Passed' : 'review-r1.md · Outdated', api ? 'PR draft present' : 'No record yet'
    ])
    assert.deepEqual(Object.values(task.stages).map(s => s.records.map(r => r.name)), [
      ['plan.md'], ['plan.md'], [], ['plan.md', 'test-report-1.md'], ['review-r1.md'], api ? ['pr.md'] : []
    ])
    assert.equal(task.review.result, api ? 'Passed' : 'Outdated')
    const review = new Map(task.stages.review.facts)
    assert.equal(review.get('Reviewed SHA'), reviewed[id])
    assert.ok(!review.has('Next'))
    assert.equal(task.next, api ? 'Owner — approve' : 'Builder — build')
    assert.deepEqual(task.roles.map(r => [r.role, r.terminalId]), [['lead', 'lead-' + id],
      ['builder', api ? 'api' : undefined], ['tester', api ? undefined : 'web'], ['reviewer', undefined]])
    assert.deepEqual(task.waits.map(w => w.text), api ? ['approve'] : [])
    assert.equal(new Map(task.facts).get('Branch'), 'feature/' + id)
    assert.equal(new Map(task.facts).get('HEAD SHA'), heads[id])
    assert.deepEqual(task.head, { sha: heads[id], dirty: false })
    assert.deepEqual(task.activity.filter(a => a.source === 'Git').map(a => a.text), ['work-' + id])
    assert.deepEqual(task.activity.filter(a => a.source === 'Agent').map(a => [a.name, a.text]),
      api ? [['Builder', 'Working']] : [['QA Tester', 'Done']])
    assert.deepEqual(task.activity.filter(a => a.source === '.flow').map(a => a.name).sort(),
      api ? ['plan.md', 'pr.md', 'review-r1.md', 'test-report-1.md'] : ['plan.md', 'review-r1.md', 'test-report-1.md'])
    if (api) {
      assert.deepEqual(task.facts.slice(0, 5).map(pair => pair[1]), ['shop-api', 'r-api', 'git:example/shop-api', 'api-DEMO-1201', 'api'])
      assert.ok((await rpc.openFile({ workspaceId: id, name: 'pr.md' })).ok)
      assert.deepEqual(calls.at(-1), ['editor.open', { workspaceId: 'api', path: '.flow/pr.md' }])
      await rpc.focus(task.roles[1].focus)
      assert.deepEqual(calls.at(-1), ['terminal.focus', { terminalId: 'api' }])
    }
  }
  assert.deepEqual(runner.calls, [['repo', 'list', '--environment', 'local', '--json']])
})

function details({ stale, ticketHeader, ...rest }) {
  return rest
}

test('T10g Task preserves only the same checkout’s details while recomputing tab availability', async t => {
  const { add, start, open, list, rpc, refresh, state } = await projectFixture(t)
  const web = await add('web')
  const api = await add('api')
  await start()
  await open('api')
  const previous = rpc.get().task
  const stale = async both => {
    const { task } = await refresh()
    assert.equal(task.stale, true)
    assert.deepEqual(details(task), details(previous))
    assert.deepEqual(task.ticketHeader.tabs.map(tab => [tab.workspaceId, tab.unavailable]), [['web', both], ['api', true]])
  }
  await rename(api.path, api.path + '-away')
  await stale(false)
  await rename(api.path + '-away', api.path)
  assert.equal((await refresh()).task.stale, false)
  list.truncated = true
  list.workspaces = [web]
  await stale(false)
  list.workspaces.push(api)
  const marker = join(api.path, '.git')
  await rename(marker, marker + '.save')
  await stale(false)
  await rename(marker + '.save', marker)
  list.truncated = false
  await refresh()
  state.failed = true
  await stale(true)
  state.failed = false
  list.workspaces = [api]
  await rename(api.path, api.path + '-away')
  assert.equal((await refresh()).task.ticketHeader, null)
  api.projectId = 'new-project'
  assert.equal((await refresh()).task, null)
})

for (const during of [false, true]) test('T11c rejected switch ' + (during ? 'during read' : 'after refresh'), async t => {
  const { add, start, open, list, posts, refresh, rpc } = await projectFixture(t)
  await add('web')
  const api = await add('api')
  await start()
  await open('web')
  const plan = planAt(api)
  if (!during) {
    list.truncated = true
    await rename(join(api.path, '.git'), join(api.path, '.git.save'))
    await refresh()
  }
  posts.length = 0
  const result = during ? await duringTaskRead(t, plan, () => open('api'), () => {
    execFileSync('mv', [plan, plan + '.saved'])
  }) : await open('api')
  assert.deepEqual(result, { ok: false, tone: 'neutral', message: 'That worktree is no longer available.' })
  if (!during) assert.deepEqual(posts, [])
  assert.ok(posts.every(s => s.task?.workspaceId === 'web'))
  assert.equal(rpc.get().task.workspaceId, 'web')
  assert.equal(rpc.get().task.stale, false)
})

async function unavailableActions(rpc, calls, launches, workspaceId) {
  for (const kind of ['plan', 'layout']) {
    assert.deepEqual(await rpc.action({ workspaceId, kind, projectId: 'r-api' }),
      { ok: false, tone: 'neutral', message: 'That worktree is no longer available.' })
  }
  assert.deepEqual([calls, launches], [[], []])
}

test('T13 Task opens only the safe newest report that supplied its verdict', async t => {
  const { add, start, state, calls, rpc, open, refresh } = await projectFixture(t)
  const api = await add('api')
  const sha = gitAt(api.path, 'rev-parse', 'HEAD')
  const r1 = 'review-r1.md', r2 = 'review-r2.md'
  const latest = join(api.path, '.flow', r2)
  const report = verdict => 'Review type: Reviewer\nVerdict: ' + verdict + '\nReviewed SHA: ' + sha
  await writeFile(join(api.path, '.flow', r1), report('PASS'))
  await start()
  assert.ok((await open('api')).ok)
  assert.equal(rpc.get().task.review.file, r1)
  state.onAgents = async () => {
    state.onAgents = null
    await writeFile(latest, report('CHANGES'))
  }
  const check = (task, result, name, button) => {
    assert.deepEqual([task.review.result, task.review.file], [result, button])
    assert.equal(task.stages.review.summary, name + ' · ' + result)
    assert.equal(new Map(task.stages.review.facts).get('Latest report'), name)
  }
  check((await refresh()).task, 'Passed', r1, null)
  check((await refresh()).task, 'Changes', r2, r2)
  const duplicate = join(api.path, 'review-copy')
  await link(latest, duplicate)
  check((await refresh()).task, 'Changes', r2, null)
  await rm(duplicate)
  const { task } = await refresh()
  check(task, 'Changes', r2, r2)
  assert.ok((await rpc.openFile({ workspaceId: api.id, name: task.review.file })).ok)
  assert.deepEqual(calls.at(-1), ['editor.open', { workspaceId: api.id, path: '.flow/' + r2 }])
  await rm(latest)
  await mkdir(latest)
  const unreadable = (await refresh()).task
  check(unreadable, 'Unverified', r2, null)
  assert.equal(unreadable.review.reason, 'The review report could not be read.')
})

test('T10i T16 stale Task refuses actions until publication even after Git recovery', async t => {
  const { add, start, state, calls, launches, rpc, open, refresh } = await projectFixture(t)
  await add('web')
  const api = await add('api')
  await writeFile(join(api.path, '.flow/pr.md'), 'API')
  state.agents = { web: [pane('web', 'waiting')], api: [pane('builder'), pane('extra', 'working', 'shell'), pane('second', 'done')] }
  const index = join(gitAt(api.path, 'rev-parse', '--absolute-git-dir'), 'index')
  const original = await readFile(index)
  await start()
  const interrupt = async () => {
    await open('api')
    // Break git status while leaving the checkout, branch and HEAD readable.
    state.onAgents = ({ workspaceId }) => workspaceId === 'api' && writeFile(index, 'broken')
    const snapshot = await refresh()
    delete state.onAgents
    assert.ok(snapshot.rows.some(row => row.id === 'api'))
    assert.equal(snapshot.task.stale, true)
  }
  const workspace = { workspaceId: 'api' }
  const requests = [
    ['focus', workspace, 'workspace.open'], ['focus', { terminalId: 'builder' }, 'terminal.focus'],
    ['focus', { terminalId: 'extra' }, 'terminal.focus'],
    ['focus', { terminalId: 'second' }, 'terminal.focus'],
    ['openFile', { ...workspace, name: 'plan.md' }, 'editor.open'],
    ['openFile', { ...workspace, name: 'pr.md' }, 'editor.open'],
    ['action', { ...workspace, projectId: 'r-api', kind: 'plan' }, 'editor.open'],
    ['action', { ...workspace, projectId: 'r-api', kind: 'layout' }, 'terminal.list']
  ]
  const blocked = async () => {
    calls.length = 0
    for (const [method, input] of requests) {
      assert.deepEqual(await rpc[method](input), { ok: false, tone: 'neutral',
        message: 'Task details are out of date. Wait for the refresh or go back.' })
      assert.deepEqual([calls, launches], [[], []])
    }
  }
  await interrupt()
  await blocked()
  await writeFile(index, original)
  await blocked()
  assert.ok((await rpc.next()).ok)
  assert.deepEqual(calls.at(-1), ['terminal.focus', { terminalId: 'web' }])
  assert.ok((await rpc.action({ kind: 'new', name: 'NEW-1-test', projectId: 'r-api' })).ok)
  assert.equal(launches[0][0], 'new')
  assert.equal((await refresh()).task.stale, false)
  for (const [method, input, effect] of requests) {
    calls.length = 0
    assert.ok((await rpc[method](input)).ok, method)
    assert.equal(calls.filter(([name]) => name === effect).length, 1)
  }
  assert.deepEqual(launches[1], ['open', api.path])
  await interrupt()
  assert.ok((await open('web')).ok)
  assert.equal(rpc.get().task.workspaceId, 'web')
  await writeFile(index, original)
  await refresh()
  await interrupt()
  assert.deepEqual(await open(null), { ok: true })
  assert.equal(rpc.get().task, null)
  assert.ok((await rpc.focus(workspace)).ok)
})

test('R1 Plan, record and Layout bind to the published checkout before and during live lookups', async t => {
  const { start, add, open, list, calls, launches, rpc, state } = await projectFixture(t)
  const api = await add('api')
  const other = await add('other', 'r-api')
  await start()
  assert.ok((await open('api')).ok)
  const target = { workspaceId: 'api', projectId: 'r-api' }
  const actions = [
    () => rpc.action({ ...target, kind: 'plan' }),
    () => rpc.openFile({ workspaceId: 'api', name: 'plan.md' }),
    () => rpc.action({ ...target, kind: 'layout' })
  ]
  const refused = async () => {
    calls.length = 0
    for (const action of actions) assert.equal((await action()).ok, false)
    assert.ok(calls.every(([name]) => ['workspace.list', 'project.list'].includes(name)))
    assert.deepEqual(launches, [])
  }
  list.workspaces = [{ ...api, path: other.path }]
  await refused()
  list.workspaces = [api]
  gitAt(api.path, 'switch', '-qc', 'replacement')
  await refused()
  for (const action of actions) {
    gitAt(api.path, 'switch', '-q', 'feature/api')
    let lookups = 0
    state.onList = () => {
      if (++lookups === 2) gitAt(api.path, 'switch', '-q', 'replacement')
    }
    calls.length = 0
    assert.equal((await action()).ok, false)
    assert.ok(!calls.some(([name]) => ['editor.open', 'storage.set'].includes(name)))
    assert.deepEqual(launches, [])
  }
  delete state.onList
  gitAt(api.path, 'switch', '-q', 'feature/api')
  for (const action of actions) assert.ok((await action()).ok)
  assert.deepEqual(launches, [['open', api.path]])
})

for (const change of ['branch', 'commit', 'plan']) test('R2 never publishes a mixed Task after a mid-scan ' + change + ' change', async t => {
  const { start, add, open, refresh, state, posts, rpc } = await projectFixture(t)
  const api = await add('api')
  const git = (...args) => gitAt(api.path, ...args)
  const old = git('rev-parse', 'HEAD')
  await writeFile(join(api.path, '.flow/review-r1.md'), 'Verdict: PASS\nReviewed SHA: ' + old)
  await writeFile(join(api.path, '.flow/test-report-1.md'), 'Result: PASS\nTested SHA: ' + old)
  await start()
  assert.ok((await open('api')).ok)
  assert.equal(rpc.get().task.review.result, 'Passed')
  posts.length = 0
  state.selected = 'api'
  state.onAgents = async () => {
    delete state.onAgents
    if (change === 'plan') return writeFile(planAt(api), 'Status: built\nBranch: refs/heads/other\nNext: Owner — new')
    if (change === 'branch') git('switch', '-qc', 'other')
    git('commit', '--allow-empty', '-qm', 'advance')
  }
  const snapshot = await refresh()
  assert.ok(posts.length)
  const head = git('rev-parse', 'HEAD')
  for (const { task, rows: [row] } of [...posts, snapshot]) {
    assert.equal(task.stale, false)
    assert.equal(row.owner, change === 'commit')
    assert.equal(task.waits.length, change === 'commit' ? 1 : 0)
    assert.equal(new Map(task.facts).get('Branch'), change === 'branch' ? 'other' : 'feature/api')
    assert.equal(new Map(task.facts).get('HEAD SHA'), head)
    assert.deepEqual(task.head, { sha: head, dirty: false })
    assert.equal(task.review.result, change === 'plan' ? 'Passed' : 'Outdated')
    assert.equal(row.tester, change === 'plan' ? 'PASS' : 'PASS (outdated)')
    if (change === 'plan') assert.equal(task.heldWait.text, 'Owner — new')
  }
})

test('R3 primary plan I/O failure retains an inert wait, recovery and removal remain distinct', async t => {
  const { add, start, open, state, refresh, model } = await projectFixture(t)
  const api = await add('api')
  api.path = join(api.path, '..', 'r-api')
  const dir = join(api.path, '.flow')
  await mkdir(dir)
  await writeFile(planAt(api), 'Branch: refs/heads/main\nNext: Owner — approve\n')
  await start()
  assert.ok((await open('api')).ok)
  const stat = fs.lstat
  const denied = t.mock.method(fs, 'lstat', async (path, ...args) => {
    if (path === planAt(api)) throw Object.assign(Error('permission denied'), { code: 'EACCES' })
    return stat(path, ...args)
  })
  syncBuiltinESMExports()
  try {
    for (const time of [2000, 3000]) {
      state.time = time
      const { task, rows, unavailable } = await refresh()
      assert.deepEqual(rows, [])
      assert.ok(task?.stale)
      assert.deepEqual(unavailable.map(w => [w.reason, w.wait, w.since]),
        [['unreadable', 'Owner — approve', 2000]])
      assert.equal(model().inert.length, 1)
      assert.equal(state.status, 'ASS3M')
    }
  } finally {
    denied.mock.restore()
    syncBuiltinESMExports()
  }
  assert.equal((await refresh()).task.stale, false)
  assert.equal(state.status, 'ASS3M · 1 needs you')
  await rm(planAt(api))
  const removed = await refresh()
  assert.deepEqual([removed.task, removed.rows, removed.unavailable], [null, [], []])
})

test('R4 deactivation discards a late inventory and stops running and queued scans', async t => {
  let settle
  const runner = cliStub({ defer: () => new Promise(resolve => { settle = resolve }) })
  const { start, state, refresh, posts, calls, rpc, add } = await projectFixture(t, runner)
  await add('api')
  await start()
  const initial = rpc.get()
  posts.length = calls.length = 0
  state.onList = async () => {
    delete state.onList
    void refresh()
    deactivate()
    settle({ stdout: JSON.stringify({ ok: true, result: { repos: inventoryRepos } }) })
    await new Promise(resolve => setImmediate(resolve))
  }
  state.selected = 'api'
  await refresh()
  assert.deepEqual(posts.map(s => s.inventory.state), [])
  assert.equal(rpc.get(), initial)
  assert.equal(calls.filter(([name]) => name === 'workspace.list').length, 1)
  assert.equal(calls.some(([name]) => name === 'statusBar.update'), false)
})

test('R5 identical worktree names retain distinct row, tab and wait labels through loss of access', async t => {
  const { start, add, open, refresh, model, rpc } = await projectFixture(t)
  const first = await add('abcdefgh-1', 'r-api')
  const second = await add('abcdefgh-2', 'r-api')
  first.name = second.name = 'same'
  await start()
  assert.ok((await open(first.id)).ok)
  const labels = ['api · same · abcdefgh-1', 'api · same · abcdefgh-2']
  for (const offline of [false, true]) {
    if (offline) await rename(second.path, second.path + '-away')
    const { task } = await refresh()
    const { sections, needs, inert } = model()
    assert.deepEqual(sections[0].bands[0].rows.map(row => row.repoLabel), labels)
    assert.deepEqual(task.ticketHeader.tabs.map(tab => [tab.label, tab.workspaceId, tab.unavailable]),
      [[labels[0], first.id, false], [labels[1], second.id, offline]])
    assert.deepEqual([...needs, ...inert].map(item => item.path), labels.map(label => ['shop', 'DEMO-1201', label]))
    assert.deepEqual(needs.map(item => item.target), offline ? [{ workspaceId: first.id }] :
      [{ workspaceId: first.id }, { workspaceId: second.id }])
    if (offline) assert.equal(inert[0].workspaceId, second.id)
  }
})

test('R2 two inconsistent scans publish only the affected worktree as stale until recovery', async t => {
  const { add, start, open, state, posts, rpc, model, refresh, calls, launches } = await projectFixture(t)
  const api = await add('api')
  await add('web')
  const git = (...args) => gitAt(api.path, ...args)
  await writeFile(join(api.path, '.flow/review-r1.md'), 'Verdict: PASS\nReviewed SHA: ' + git('rev-parse', 'HEAD'))
  await start()
  assert.ok((await open('api')).ok)
  const previous = rpc.get().task
  assert.equal(previous.review.result, 'Passed')
  posts.length = 0
  let scans = 0
  state.agents.web = [pane('web', 'waiting')]
  state.onAgents = ({ workspaceId }) => {
    if (workspaceId !== 'api') return
    if (++scans === 1) git('commit', '--allow-empty', '-qm', 'advance')
    if (scans === 2) git('switch', '-qc', 'other')
  }
  const snapshot = await refresh()
  assert.equal(scans, 2)
  assert.equal(posts.length, 1)
  assert.equal(posts[0], snapshot)
  assert.equal(snapshot.task.stale, true)
  assert.deepEqual(details(snapshot.task), details(previous))
  assert.deepEqual(snapshot.task.ticketHeader.tabs.map(tab => [tab.workspaceId, tab.unavailable]),
    [['web', false], ['api', true]])
  assert.deepEqual(model().needs.map(item => item.target), [{ terminalId: 'web' }])
  assert.deepEqual(model().inert.map(item => item.workspaceId), ['api'])
  assert.equal(state.status, 'ASS3M · 1 needs you')
  assert.ok((await rpc.focus({ terminalId: 'web' })).ok)
  git('switch', '-q', 'feature/api')
  calls.length = 0
  state.onAgents = ({ workspaceId }) => {
    if (workspaceId === 'api') git('commit', '--allow-empty', '-qm', 'still changing')
  }
  const again = await refresh()
  assert.equal(again.task.stale, true)
  assert.deepEqual(again.unavailable, snapshot.unavailable)
  assert.ok(!calls.some(([name, input]) => name === 'statusBar.update' && input.text.includes('2 need you')))
  delete state.onAgents
  calls.length = 0
  const target = { workspaceId: 'api' }
  assert.equal((await rpc.focus(target)).ok, false)
  assert.equal((await rpc.openFile({ ...target, name: 'plan.md' })).ok, false)
  assert.equal((await rpc.action({ ...target, kind: 'layout', projectId: 'r-api' })).ok, false)
  assert.deepEqual([calls, launches], [[], []])
  const recovered = await refresh()
  assert.equal(recovered.task.stale, false)
  assert.equal(recovered.task.review.result, 'Outdated')
  assert.equal(recovered.unavailable.length, 0)
  assert.equal(state.status, 'ASS3M · 2 need you')
  assert.ok((await rpc.focus(target)).ok)
})

test('R5 a literal worktree name cannot duplicate a generated label in its ticket band', async t => {
  const { start, add, open, model, rpc } = await projectFixture(t)
  for (const id of ['a', 'b', 'c']) (await add(id, 'r-api')).name = id === 'c' ? 'same · a' : 'same'
  await start()
  assert.ok((await open('a')).ok)
  const { sections, needs } = model()
  const labels = sections[0].bands[0].rows.map(row => [row.repoLabel, row.open.workspaceId])
  assert.deepEqual(labels.map(([, id]) => id), ['a', 'b', 'c'])
  assert.equal(new Set(labels.map(([label]) => label)).size, 3)
  assert.deepEqual(rpc.get().task.ticketHeader.tabs.map(tab => [tab.label, tab.workspaceId]), labels)
  assert.deepEqual(needs.map(item => [item.path.at(-1), item.target.workspaceId]), labels)
})

for (const [failure, retry] of [['git', false], ['plan', false], ['git', true], ['plan', true], ['index', true]]) {
  test('R2 invalid ' + failure + ' on ' + (retry ? 'retry' : 'first read') + ' removes every live target', async t => {
    const { add, start, open, refresh, state, calls, posts, rpc, model } = await projectFixture(t)
    const api = await add('api')
    await add('web')
    const git = (...args) => gitAt(api.path, ...args)
    const file = failure === 'index' ? join(git('rev-parse', '--absolute-git-dir'), 'index') :
      failure === 'git' ? join(api.path, '.git') : planAt(api)
    await writeFile(join(api.path, '.flow/review-r1.md'), 'Verdict: PASS\nReviewed SHA: ' + git('rev-parse', 'HEAD'))
    await start()
    assert.ok((await open('api')).ok)
    const previous = rpc.get().task
    state.agents = { api: [pane('new-api', 'waiting')], web: [pane('web', 'waiting')] }
    let scans = 0
    state.onAgents = async ({ workspaceId }) => {
      if (workspaceId !== 'api') return
      if (++scans === 1 && retry) return git('commit', '--allow-empty', '-qm', 'advance')
      await rename(file, file + '.saved')
      if (failure === 'index') await writeFile(file, 'broken')
    }
    posts.length = calls.length = 0
    const snapshot = await refresh()
    const scan = ['workspace.list', 'workspace.readContext', 'agents.list', 'agents.list']
    assert.equal(scans, retry ? 2 : 1)
    assert.deepEqual(calls.map(([method]) => method), [...(retry ? scan : []), ...scan, 'statusBar.update'])
    assert.equal(state.status, 'ASS3M · 1 needs you')
    assert.equal(posts.length, 1)
    assert.equal(posts[0], snapshot)
    assert.equal(state.statusSnapshot, snapshot)
    assert.ok(snapshot.task.stale)
    assert.deepEqual(details(snapshot.task), details(previous))
    assert.deepEqual(snapshot.task.ticketHeader.tabs.map(tab => [tab.workspaceId, tab.unavailable, tab.waiting]),
      [['web', false, true], ['api', true, false]])
    assert.deepEqual(snapshot.rows.map(row => row.id), ['web'])
    assert.deepEqual(model().inert.map(item => [item.workspaceId, item.text]), [['api', 'Owner — approve']])
    assert.deepEqual(model().needs.map(item => item.target), [{ terminalId: 'web' }])
    assert.equal(snapshot.agents.next.terminalId, 'web')
    calls.length = 0
    assert.equal((await rpc.focus({ workspaceId: 'api' })).ok, false)
    assert.equal((await rpc.focus({ terminalId: 'new-api' })).ok, false)
    assert.ok((await rpc.focus({ terminalId: 'web' })).ok)
    assert.ok((await rpc.next()).ok)
    assert.deepEqual(calls, Array(2).fill(['terminal.focus', { terminalId: 'web' }]))
    delete state.onAgents
    await rename(file + '.saved', file)
    calls.length = posts.length = 0
    const recovered = await refresh()
    assert.deepEqual(calls.map(([method]) => method), [...scan, 'statusBar.update'])
    assert.equal(posts.length, 1)
    assert.equal(posts[0], recovered)
    assert.equal(state.statusSnapshot, recovered)
    assert.equal(recovered.task.stale, false)
    assert.equal(recovered.task.review.result, retry ? 'Outdated' : 'Passed')
    assert.equal(state.status, 'ASS3M · 2 need you')
    assert.ok((await rpc.focus({ terminalId: 'new-api' })).ok)
  })
}

test('R2 a discarded Owner wait never reaches the status bar or a publication', async t => {
  const { add, start, open, refresh, state, calls, posts } = await projectFixture(t)
  const api = await add('api')
  const next = text => writeFile(planAt(api), 'Branch: refs/heads/feature/api\nNext: ' + text)
  await next('Builder — build')
  await start()
  assert.ok((await open('api')).ok)
  await next('Owner — provisional')
  let attempts = 0
  state.onAgents = () => next('Owner — ' + ++attempts)
  posts.length = calls.length = 0
  const result = await refresh()
  assert.equal(attempts, 2)
  assert.deepEqual(calls.filter(([name]) => name === 'statusBar.update').map(([, input]) => input.text), ['ASS3M'])
  assert.equal(posts.length, 1)
  assert.equal(posts[0], result)
  assert.equal(state.statusSnapshot, result)
  assert.ok(result.task.stale)
  assert.deepEqual(result.rows, [])
  assert.equal(result.unavailable[0].wait, null)
})

for (const grouped of [true, false]) test('A4 final section labels distinguish literal ' +
  (grouped ? 'folder' : 'repo') + ' names from generated names', async t => {
  const repos = []
  const { add, start, model, rpc, calls } = await projectFixture(t, cliStub({ repos }))
  const ids = ['a', 'b', 'c']
  for (const id of ids) {
    const key = 'group-' + id
    const displayName = id === 'c' ? 'docs · group-a' : 'docs'
    if (grouped) repos.push({ id: 'folder-' + id, kind: 'folder', projectGroupId: key, displayName })
    const projectId = grouped ? 'r-' + id : key
    repos.push({ id: projectId, kind: 'git', displayName: grouped ? 'api' : displayName,
      projectGroupId: grouped ? key : undefined })
    await add(id, projectId)
  }
  await start()
  const { sections, needs } = model()
  const labels = new Map(sections.map(section => [section.key, section.label]))
  assert.equal(new Set(labels.values()).size, 3)
  assert.deepEqual(needs.map(item => item.target.workspaceId), ids)
  for (const { path, target } of needs) {
    const key = (grouped ? 'group:' : 'repo:') + 'group-' + target.workspaceId
    assert.equal(path[0], labels.get(key))
    assert.ok((await rpc.focus(target)).ok)
    assert.deepEqual(calls.at(-1), ['workspace.open', target])
  }
})

test('Tester rerun respects limited not-root rows, replaced checkout lastAgents, and held plan bindings', async t => {
  const { add, start, refresh, state, list } = await projectFixture(t)
  const api = await add('api')
  const replacement = await add('replacement', 'r-api')
  const held = await add('held', 'r-web')
  const headOf = ws => gitAt(ws.path, 'rev-parse', 'HEAD')
  const apiHead = headOf(api)
  const repHead = headOf(replacement)
  const heldHead = headOf(held)

  // Nested not-root workspace with a pending Tester request and active Tester must keep stage: null.
  const nestedPath = join(api.path, 'sub')
  await mkdir(join(nestedPath, '.flow'), { recursive: true })
  await writeFile(join(nestedPath, '.flow', 'plan.md'), 'Status: built\n')
  await writeFile(join(nestedPath, '.flow', 'tester-request-1.md'),
    tester.task.title + '\nSHA: ' + apiHead + '\nPrevious report: none\n')
  const nested = { ...api, id: 'nested', name: 'nested', path: nestedPath }
  list.workspaces.push(nested)
  state.agents.nested = [tester]

  // Held plan (wrong branch) with QA Tester in Next must not trigger pending Verify.
  await writeFile(planAt(held), 'Status: built\nBranch: refs/heads/other\n' +
    'Next: QA Tester — e2e on ' + heldHead + ', .flow/test-report-1.md\n')

  // Active Tester on api in review-pass shows Verify; replacing api while agents.list fails must clear lastAgents.
  await writeFile(planAt(api), 'Status: review-pass\nBranch: refs/heads/feature/api\n')
  await writeFile(join(api.path, '.flow', 'review-r1.md'), 'Reviewed SHA: ' + apiHead + '\nVerdict: PASS\n')
  await writeFile(planAt(replacement), 'Status: review-pass\nBranch: refs/heads/feature/replacement\n')
  await writeFile(join(replacement.path, '.flow', 'review-r1.md'), 'Reviewed SHA: ' + repHead + '\nVerdict: PASS\n')
  state.agents.api = [tester]

  await start()
  const initial = (await refresh()).rows
  const nestedRow = initial.find(row => row.id === 'nested')
  assert.deepEqual([nestedRow.limited, nestedRow.stage], ['not-root', null])
  assert.equal(initial.find(row => row.id === 'held').stage, 'review')
  assert.equal(initial.find(row => row.id === 'api').stage, 'verify')

  list.workspaces = [{ ...api, path: replacement.path }, nested, held]
  state.onAgents = input => {
    if (input.workspaceId === 'api') throw new Error('temporary agent list failure')
  }
  const after = (await refresh()).rows
  const replacedRow = after.find(row => row.id === 'api')
  assert.deepEqual([replacedRow.agents, replacedRow.lastAgents, replacedRow.stage], [null, null, 'ship'])
  assert.deepEqual([after.find(row => row.id === 'nested').stage, after.find(row => row.id === 'held').stage],
    [null, 'review'])
})

test('Tester rerun accepts annotated, backticked, and abbreviated-SHA fields while rejecting notes and partial paths', async t => {
  const { task, state, open, change, refresh } = await taskScanFixture(t)
  const put = (name, body) => writeFile(join(task.path, '.flow', name), body)
  const git = (...args) => execFileSync('git', ['-C', task.path, ...args]).toString().trim()
  const old = git('rev-parse', 'HEAD')
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-qm', 'update')
  const head = git('rev-parse', 'HEAD')
  const short7 = head.slice(0, 7)
  const short6 = head.slice(0, 6)
  const wrong7 = (head[0] === '0' ? '1' : '0') + head.slice(1, 7)
  await put('plan.md', 'Status: review-pass\n')
  await put('review-r1.md', 'Reviewed SHA: ' + head + '\nVerdict: PASS\n')
  await put('pr.md', '# Draft\n')
  await put('test-report-1.md', 'Tested SHA: ' + old + '\nResult: FAIL\n## Cases\n')
  assert.equal((await open(task.id)).ok, true)
  const check = async stage => {
    const { rows, task: page } = await refresh()
    const row = rows.find(r => r.id === task.id)
    assert.deepEqual([row.stage, page.stage, page.waits.length], [stage, stage, 0])
  }
  await check('ship')

  // Annotated and backticked SHA + Previous report: before launch, after Done without report, and when abandoned.
  for (const [shaLine, prevLine] of [
    [head + ' (this worktree)', '.flow/test-report-1.md (R1 on base, before fix)'],
    ['`' + head + '` — current HEAD', '`.flow/test-report-1.md` (prior run)'],
    [short7 + ' (short HEAD)', 'none (fresh run)'],
    ['`' + short7 + '`', '`none` — initial'],
    [head + '. Detached scratch clone only.', '.flow/test-report-1.md. Keep it and its evidence.'],
    ['`' + head + '`. Detached.', '`.flow/test-report-1.md`: Keep it.'],
    [short7 + ': current commit', 'none. The Lead ran some cases earlier.'],
    ['`' + short7 + '`: current commit', '`none`: initial']
  ]) {
    state.agents = []
    await put('tester-request-2.md', tester.task.title + '\nSHA: ' + shaLine + '\nPrevious report: ' + prevLine + '\n## Cases\n')
    await check('verify')
    state.agents = [tester]
    await change({ workspaceId: task.id, sessionId: 'chat', state: 'working', receivedAt: Date.now() })
    await change({ workspaceId: task.id, sessionId: 'chat', state: 'done', receivedAt: Date.now() + 1 })
    state.agents = [{ ...tester, state: 'done', task: null }]
    await check('verify')
    state.agents = []
    await check('verify')
  }

  // Negative request cases must stay at Ship.
  for (const body of [
    tester.task.title + '\nSHA: ' + old + ' (rebased from ' + head + ')\nPrevious report: .flow/test-report-1.md\n',
    tester.task.title + '\nSHA: see ' + head + '\nPrevious report: .flow/test-report-1.md\n',
    tester.task.title + '\nSHA: ' + short6 + ' (too short)\nPrevious report: .flow/test-report-1.md\n',
    tester.task.title + '\nSHA: ' + wrong7 + '\nPrevious report: .flow/test-report-1.md\n',
    tester.task.title + '\nSHA: ' + short7 + 'z\nPrevious report: .flow/test-report-1.md\n',
    tester.task.title + '\nSHA: ' + head + '0\nPrevious report: .flow/test-report-1.md\n',
    tester.task.title + '\nSHA: ' + head + '\nSHA: ' + head + '\nPrevious report: .flow/test-report-1.md\n',
    tester.task.title + '\nSHA: ' + head + '\nPrevious report: other.md (after .flow/test-report-1.md)\n',
    tester.task.title + '\nSHA: ' + head + '\nPrevious report: see .flow/test-report-1.md\n',
    tester.task.title + '\nSHA: ' + head + '\nPrevious report: .flow/test-report-1.md.bak\n',
    tester.task.title + '\nSHA: ' + head + '\nPrevious report: .flow/test-report-1.md-old\n',
    tester.task.title + '\nSHA: ' + head + '\nPrevious report: .flow/test-report-1.md2\n',
    tester.task.title + '\nSHA: ' + head + '\nPrevious report: .flow/test-report-10.md\n',
    tester.task.title + '\nSHA: ' + head + '\nPrevious report: none.md\n',
    tester.task.title + '\nSHA: ' + head + '\nPrevious report: none-such\n',
    tester.task.title + '\nSHA: ' + head + '\nPrevious report: nonexistent\n',
    tester.task.title + '\nSHA: ' + head + '\nPrevious report: .flow/test-report-1.md\nPrevious report: .flow/test-report-1.md\n'
  ]) {
    await put('tester-request-2.md', body)
    await check('ship')
  }
  await rm(join(task.path, '.flow', 'tester-request-2.md'))

  // Abbreviated SHA in Next: QA Tester — positive (>= 7 hex prefix, period/colon endings) and negative.
  for (const [nextLine, expected] of [
    ['QA Tester — e2e on ' + short7 + ', .flow/test-report-2.md, dispatch ctx_1', 'verify'],
    ['QA Tester — e2e on `' + short7 + '`; .flow/test-report-2.md', 'verify'],
    ['QA Tester — e2e on ' + short7 + '. .flow/test-report-2.md.', 'verify'],
    ['QA Tester — e2e on `' + short7 + '`: `.flow/test-report-2.md`: dispatch ctx_1', 'verify'],
    ['QA Tester — e2e on ' + short6 + ', .flow/test-report-2.md', 'ship'],
    ['QA Tester — e2e on ' + wrong7 + ', .flow/test-report-2.md', 'ship'],
    ['QA Tester — e2e on ' + short7 + ', .flow/test-report-2.md.bak', 'ship'],
    ['QA Tester — e2e on ' + head + '0, .flow/test-report-2.md', 'ship']
  ]) {
    await put('plan.md', 'Status: review-pass\nNext: ' + nextLine + '\n')
    await check(expected)
  }
})
