import assert from 'node:assert/strict'
import { test } from 'node:test'
import { attentionQueue, counts, nextTarget, paneRole, paneState, roleName, rowAgents, statusItem } from '../plugins/mergecraft-tracker/agents.mjs'

test('agent states and outcomes map to Tracker states', () => {
  for (const [outcome, finished] of [
    [undefined, 'done'], ['success', 'done'], ['unconfirmed', 'done'], ['failure', 'failed'],
    ['cancellation', 'stopped'], ['interruption', 'stopped'], ['superseded', 'stopped']
  ]) {
    assert.equal(paneState('working', outcome), 'working')
    assert.equal(paneState('waiting', outcome), 'needs')
    assert.equal(paneState('blocked', outcome), 'needs')
    assert.equal(paneState('done', outcome), finished)
  }
  for (const [title, agent, role] of [
    ['lead · task', 'codex', 'lead'], ['Builder · codex (main)', null, 'builder'],
    ['lead · agy --model m --effort e', 'antigravity', 'lead'],
    ['builder · agy (main)', 'antigravity', 'builder'],
    ['REVIEWER · task', 'claude', 'reviewer'], ['tester · task', null, 'tester'],
    ['scribe · task', 'codex', 'codex'], ['a pane', 'lead', 'lead'],
    ['a pane', 'codex', 'codex'], ['a pane', 'antigravity', 'antigravity'], [null, null, 'agent']
  ]) assert.equal(paneRole(title, agent), role)
})

test('role labels preserve custom keys and fallback agent names', () => {
  assert.deepEqual(['lead', 'builder', 'tester', 'reviewer'].map(roleName),
    ['Tech Lead', 'Builder', 'QA Tester', 'Code Reviewer'])
  for (const fallback of ['scribe', 'codex', 'agent', 'constructor', 'toString', 'Lead']) {
    assert.equal(roleName(fallback), fallback)
  }
})

test('rows keep role and title order and use outcomes from finished events', () => {
  const list = [
    { terminalId: 'z', title: 'Builder · Z', state: 'done', stateStartedAt: 30 },
    { terminalId: 'a', title: 'Builder · A', state: 'done', stateStartedAt: 10 },
    { terminalId: 'b', title: 'Lead · B', state: 'working', stateStartedAt: 20 }
  ]
  const events = new Map([
    ['z', { state: 'done', outcome: 'failure' }],
    ['a', { state: 'working', outcome: 'failure' }],
    ['b', { state: 'done', outcome: 'failure' }]
  ])
  assert.deepEqual(rowAgents(list, events), [
    { terminalId: 'b', title: 'Lead · B', role: 'lead', state: 'working', label: 'Working', since: 20 },
    { terminalId: 'a', title: 'Builder · A', role: 'builder', state: 'done', label: 'Done', since: 10 },
    { terminalId: 'z', title: 'Builder · Z', role: 'builder', state: 'failed', label: 'Failed', since: 30 }
  ])
})

test('Next walks focusable attention across worktrees, wraps, and restarts at a new head', () => {
  const rows = [
    { id: 'one', name: 'First', agents: [
      { terminalId: 'failed', role: 'lead', state: 'failed', since: 1 },
      { terminalId: 'new', role: 'builder', state: 'needs', since: 30 },
      { terminalId: 'done', role: 'reviewer', state: 'done', since: 5 }
    ] },
    { id: 'two', name: 'Second', agents: [
      { terminalId: 'old', role: 'lead', state: 'needs', since: 20 },
      { terminalId: null, role: 'tester', state: 'needs', since: 10 }
    ] },
    { id: 'three', agents: null }
  ]
  const queue = attentionQueue(rows)
  assert.deepEqual(queue, [
    { terminalId: 'old', workspaceId: 'two', name: 'Second', role: 'lead', state: 'needs', since: 20 },
    { terminalId: 'new', workspaceId: 'one', name: 'First', role: 'builder', state: 'needs', since: 30 },
    { terminalId: 'failed', workspaceId: 'one', name: 'First', role: 'lead', state: 'failed', since: 1 }
  ])
  let cursor
  for (const id of ['old', 'new', 'failed', 'old']) {
    const step = nextTarget(queue, cursor)
    assert.equal(step.target.terminalId, id)
    cursor = step.cursor
  }
  assert.equal(nextTarget(queue.slice(1), cursor).target.terminalId, 'new')
  const empty = nextTarget([], cursor)
  assert.equal(empty.target, null)
  assert.equal(nextTarget(queue, empty.cursor).target.terminalId, 'old')
  assert.deepEqual(counts(rows), { needs: 3, failed: 1, working: 0, done: 1, stopped: 0 })
})

test('status text, tone and tooltip describe attention and reset when cleared', () => {
  const zero = counts([])
  const selected = { label: 'Built' }
  assert.deepEqual(statusItem(selected, zero), { text: 'Mergecraft · Built', tone: 'neutral', tooltip: 'Mergecraft' })
  assert.deepEqual(statusItem(null, { ...zero, needs: 1 }), {
    text: 'Mergecraft · 1 needs you', tone: 'warning', tooltip: 'Mergecraft — 1 needs you'
  })
  assert.deepEqual(statusItem(selected, { needs: 2, failed: 1, working: 3, done: 1, stopped: 1 }), {
    text: 'Mergecraft · Built · 3 need you', tone: 'danger',
    tooltip: 'Mergecraft — 2 need you · 1 failed · 3 working · 1 done · 1 stopped'
  })
  assert.deepEqual(statusItem(null, { ...zero, failed: 1 }), {
    text: 'Mergecraft · 1 needs you', tone: 'danger', tooltip: 'Mergecraft — 1 failed'
  })
})
