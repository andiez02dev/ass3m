import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import activate, { deactivate } from '../plugins/mergecraft-tracker/worker.mjs'

test('one phase per local worktree, including selection from a second layout', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mergecraft-'))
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
      const phase = { a: 'planned', b: 'built', c: 'changes' }[id] ?? 'building'
      await writeFile(join(path, '.flow/plan.md'), 'Status: ' + phase + '\n## Log\nStatus: changes')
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
  let openPanel
  let selected = 'a'
  let status
  let refresh
  let snapshot
  const host = { call: async (method, params) => {
    if (method === 'workspace.list') return { workspaces: rows }
    if (method === 'workspace.readContext') return selected ? { workspaceId: selected } : null
    assert.equal(method, 'statusBar.update')
    status = params.text
  } }
  t.after(deactivate)
  await activate({
    host, log() {}, commands: { register(name, fn) { assert.equal(name, 'tracker.open'); openPanel = fn } },
    events: { on(name, fn) { assert.equal(name, 'workspace.changed'); refresh = fn } },
    panels: { handle(name, fn) { snapshot = fn }, post() {} }
  })
  assert.equal(status, 'Mergecraft · Planned')
  assert.deepEqual(snapshot().rows.map(row => row.name), ['a', 'c', 'b'])
  async function select(id, projectId, first) {
    selected = id
    await refresh({ context: id ? { workspaceId: id } : null })
    const state = snapshot()
    assert.equal(state.projectId, projectId)
    if (first) {
      assert.equal(state.rows[0].name, first)
      assert.equal(state.rows[0].selected, true)
    } else assert.ok(state.rows.every(row => !row.selected))
  }
  await select('c', 'r1', 'c')
  assert.equal(status, 'Mergecraft · Changes requested')
  assert.equal(snapshot().rows[0].label, 'Changes requested')
  assert.equal(snapshot().rows[0].project, 'same repo name')
  await select('a2', 'r1', 'a')
  await select('r1', 'r1')
  assert.equal(status, 'Mergecraft')
  const primary = join(root, 'r1')
  git('-C', primary, 'switch', '-qc', 'feature/test')
  await tick()
  assert.equal(status, 'Mergecraft · Building')
  assert.equal(snapshot().rows[0].name, 'feature/test')
  assert.ok(snapshot().rows[0].selected)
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
  assert.equal(status, 'Mergecraft')
  await rename(join(primary, 'saved-flow'), join(primary, '.flow'))
  git('-C', primary, 'switch', '-q', 'main')
  await tick()
  assert.equal(status, 'Mergecraft')
  assert.ok(!snapshot().rows.some(row => row.id === 'r1'))
  git('-C', primary, 'switch', '-q', '--detach', 'feature/test')
  await tick()
  assert.equal(status, 'Mergecraft')
  await select('r2', 'r2')
  await select('r3', 'r3')
  await select(null, null)
  await select('ambiguous', null)
  await select('remote', null)
  await select('b', 'r2', 'b')
  assert.equal(status, 'Mergecraft · Built')
  await writeFile(join(root, 'b/.flow/new'), 'Status: review-pass\n')
  await rename(join(root, 'b/.flow/new'), join(root, 'b/.flow/plan.md'))
  await tick()
  assert.equal(status, 'Mergecraft · Review passed')
  selected = 'missing'
  await refresh({ context: { workspaceId: selected } })
  assert.equal(status, 'Mergecraft')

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
  assert.equal(status, 'Mergecraft')
  await writeFile(trace, '')
  rows.push(removed)
  await tick()
  assert.match(await readFile(trace, 'utf8'), /rev-parse/)
  assert.equal(status, 'Mergecraft · Review passed')

  const marker = join(removed.path, '.git')
  await rename(marker, marker + '.saved')
  git('init', '-q', removed.path)
  await tick()
  assert.ok(!snapshot().rows.some(row => row.id === 'b'), 'same path became a primary checkout')
  await rename(marker, marker + '.primary')
  await rename(marker + '.saved', marker)
  const gitdir = (await readFile(marker, 'utf8')).trim().slice('gitdir: '.length)
  await tick()
  assert.equal(status, 'Mergecraft · Review passed')
  await rename(gitdir, gitdir + '.offline')
  await tick()
  assert.ok(!snapshot().rows.some(row => row.id === 'b'))
  await rename(gitdir + '.offline', gitdir)
  await tick()
  assert.equal(status, 'Mergecraft · Review passed', 'transient Git failure must be retried')

  const cli = join(root, 'test-orca')
  const original = process.env.ORCA_CLI_COMMAND
  try {
    await writeFile(cli, '#!/bin/sh\nprintf "%s\\n" "$@" > "$0.args"\n', { mode: 0o700 })
    process.env.ORCA_CLI_COMMAND = cli
    await openPanel()
    assert.deepEqual((await readFile(cli + '.args', 'utf8')).trim().split('\n'),
      ['plugin', 'open', 'local.mergecraft-tracker', '--panel', 'tracker', '--environment', 'local', '--json'])
  } finally {
    if (original === undefined) delete process.env.ORCA_CLI_COMMAND
    else process.env.ORCA_CLI_COMMAND = original
  }
})
