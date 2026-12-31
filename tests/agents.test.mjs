import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { attentionQueue, counts, nextTarget, paneRole, paneState, roleName, rowAgents, statusItem } from '../plugins/ass3m-tracker/agents.mjs'
import { ROLE_AVATARS, ROLE_ICONS, STAGE_ICONS } from '../plugins/ass3m-tracker/icons.mjs'
import { ownerItems, reviewReport, STAGES, stageFor, stageProgress, trackerModel } from '../plugins/ass3m-tracker/stages.mjs'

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

const builderTask = 'Read ~/.agents/ass3m/builder.md before anything else.'

test('only exact ASS3M task titles supply a missing pane role', () => {
  for (const role of ['lead', 'builder', 'reviewer', 'tester']) {
    const path = '~/.agents/ass3m/' + role + '.md'
    assert.equal(paneRole(null, null, 'Read ' + path.replace('ass3m', 'mergecraft') + ' before anything else.'), role)
    assert.equal(paneRole('Summary', 'claude', 'Read ' + path + ' before anything else.'), role)
    assert.equal(paneRole(null, null, 'Read `' + path + '` before anything else.'), role)
  }
  assert.equal(paneRole('lead · x', 'claude', builderTask), 'lead')
  for (const task of ['Read ~/.agents/ass3m/builder.md', builderTask + ' More', builderTask.toUpperCase(),
    'Read ~/.agents/ass3m/scribe.md before anything else.', 'AND-24: Builder']) {
    assert.equal(paneRole('Summary', 'claude', task), 'claude')
    assert.equal(paneRole(null, null, task), 'agent')
  }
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

const startedBuilder = { terminalId: 'started', title: 'Summary', agent: 'claude', state: 'waiting', task: { title: builderTask } }

test('the overview and needs list identify a waiting Builder by task title', () => {
  const agents = rowAgents([startedBuilder], new Map())
  assert.equal(agents[0].role, 'builder')
  assert.equal(agents[0].task, builderTask)
  const rows = [{ id: 'task', agents }]
  const overview = trackerModel({ rows })
  assert.equal(roleName(overview.groups[0].rows[0].roles[0].role), 'Builder')
  assert.equal(roleName(overview.needs[0].agents[0].role), 'Builder')
  assert.equal(counts(rows).needs, 1)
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
  assert.deepEqual(statusItem(selected, zero, 0), { text: 'ASS3M · Built', tone: 'neutral', tooltip: 'ASS3M' })
  const rows = [
    { id: 'one', projectId: 'local', owner: true, agents: [] },
    { id: 'two', projectId: 'other', agents: [{ state: 'needs' }, { state: 'needs' }] },
    { id: 'three', owner: true, agents: [{ terminalId: null, state: 'failed' }] }
  ]
  const items = ownerItems(rows)
  assert.deepEqual(items.map(item => item.row.id), ['one', 'two', 'three'])
  assert.deepEqual(attentionQueue(rows), [])
  assert.deepEqual(statusItem(selected, counts(rows), items.length, true), {
    text: 'ASS3M · Built · 3 need you', tone: 'danger',
    tooltip: 'ASS3M — 3 tasks need you · Agents: 2 need you · 1 failed · status partial'
  })
  assert.deepEqual(statusItem(null, zero, 1), {
    text: 'ASS3M · 1 needs you', tone: 'warning', tooltip: 'ASS3M — 1 task needs you'
  })
  const bounded = statusItem({ label: 'x'.repeat(256) }, counts(rows), items.length, true)
  assert.ok(bounded.text.length <= 64)
  assert.ok(bounded.tooltip.length <= 256)
})

test('the stage and review label use independently verified evidence', () => {
  const pass = { verdict: 'PASS', state: 'current' }
  const outdated = { verdict: 'PASS', state: 'outdated' }
  for (const review of [null, pass, outdated, { verdict: 'CHANGES', state: 'unverified' }]) {
    for (const tester of [undefined, 'PASS', 'FAIL', 'PASS (outdated)', 'unverified']) {
      for (const [phase, stage] of [
        ['no plan', 'intake'], ['planned', 'plan'], ['building', 'build'], ['changes', 'build'],
        ['built', tester && tester !== 'PASS' ? 'verify' : 'review'],
        ['review-pass', review === pass ? 'ship' : 'review'],
        ['review-unverified', 'review'], ['review-outdated', 'review'],
        ['unknown', 'unknown'], ['unavailable', 'unknown']
      ]) {
        const row = { phase, review, tester }
        assert.equal(stageFor(row), stage)
        const pending = phase === 'built' || (phase === 'review-pass' && review === pass) ? 'verify' : stage
        assert.equal(stageFor({ ...row, testerPending: true }), pending)
        for (const state of ['working', 'needs', 'done', 'failed', 'stopped']) {
          const expected = ['working', 'needs'].includes(state) ? pending : stage
          assert.equal(stageFor({ ...row, agents: [{ role: 'tester', state }] }), expected)
          assert.equal(stageFor({ ...row, agents: null, lastAgents: [{ role: 'tester', state }] }), expected)
        }
      }
    }
  }
  assert.equal(reviewReport(pass), 'Passed')
  assert.equal(reviewReport(outdated), 'Outdated')
  assert.equal(reviewReport({ verdict: 'PASS', state: 'unverified' }), 'Unverified')
})

test('stage progress names every step and marks exactly the current one', () => {
  const names = ['Intake', 'Plan', 'Build', 'Verify', 'Review', 'Ship']
  for (const [index, stage] of STAGES.entries()) {
    const progress = stageProgress(stage.id)
    assert.equal(progress.label, names[index] + ' ' + (index + 1) + '/6')
    assert.deepEqual(progress.steps.map(step => step.name), names)
    assert.deepEqual(progress.steps.filter(step => step.current).map(step => step.name), [names[index]])
  }
  assert.equal(stageProgress('unknown').label, 'Unknown')
  assert.equal(stageProgress('unknown').steps.some(step => step.current), false)
})

test('Tracker groups real rows, keeps global attention and prepares named worktree requests', () => {
  const rows = [
    { id: 'b', name: 'B', projectId: 'second', project: 'Second', linked: true, plan: true, agents: [] },
    { id: 'a', name: 'A', projectId: 'first', project: 'First', owner: true, agents: [
      { role: 'builder', state: 'working', terminalId: 'working' },
      { role: 'builder', state: 'failed', terminalId: 'failed' },
      { role: 'tester', state: 'needs', terminalId: null }
    ] }
  ]
  const snapshot = { rows, lastSelected: { projectId: 'second', workspaceId: 'b', project: 'Second' } }
  const repo = trackerModel(snapshot)
  assert.deepEqual(repo.groups.map(group => group.rows.map(row => row.id)), [['b']])
  assert.deepEqual(repo.needs.map(item => item.row.id), ['a'])
  assert.deepEqual(repo.groups[0].rows[0].layout, { kind: 'layout', projectId: 'second', workspaceId: 'b' })
  assert.deepEqual(repo.groups[0].rows[0].open, { workspaceId: 'b' })
  const all = trackerModel(snapshot, 'all')
  assert.deepEqual(all.groups.map(group => group.name), ['First', 'Second'])
  const a = all.groups[0].rows[0]
  assert.equal(a.plan, null)
  assert.deepEqual(a.roles.map(agent => agent.focus), [{ terminalId: 'failed' }, { workspaceId: 'a' }])
  assert.equal(all.groups[1].rows[0].lastSelected, true)
  assert.equal(trackerModel({ ...snapshot, lastSelected: { projectId: null } }).all, true)
  assert.deepEqual(Object.keys(ROLE_ICONS).map(roleName), ['Tech Lead', 'Builder', 'QA Tester', 'Code Reviewer'])
  assert.equal(new Set(Object.values(ROLE_ICONS)).size, 4)
  assert.ok(STAGES.every(stage => STAGE_ICONS[stage.id]))
})

test('Task model describes live roles, records and the most recent activity from each source', async () => {
  const { taskModel } = await import('../plugins/ass3m-tracker/task.mjs')
  const row = {
    id: 'task', name: 'retry', branch: 'feature/retry', stage: 'verify', label: 'Built',
    owner: true, next: 'Owner — approve QA', tester: 'PASS',
    review: { verdict: 'PASS', state: 'outdated', sha: 'b'.repeat(40) },
    agents: [{ role: 'lead', title: 'Lead · Retry', terminalId: 'pane', cli: 'claude', state: 'needs', label: 'Needs you', since: 10 }]
  }
  const head = 'a'.repeat(40)
  const model = taskModel(row, {
    plan: '# Retry\nTicket: AND-22\nDispatch: ctx_1\nRound: 2\n\n## Acceptance\n| A1 · Sample | PASS |\n| A2 · Sample | UNVERIFIED |\n\n## Build log\n### Verify\n\n- `' + head + '` → tests → exit 0, PASS\n',
    files: [
      { name: 'plan.md', at: 32 },
      { name: 'build-notes.md', at: 30 },
      { name: 'plan-check.md', at: 28 },
      { name: 'test-report-2.md', at: 27 },
      { name: 'test-report-10.md', at: 26 },
      { name: 'review-r1.md', at: 25 }
    ],
    git: { head, dirty: false, commitCount: 1, commits: [{ sha: head, at: 31, subject: 'Retry' }] },
    events: Array.from({ length: 50 }, (_, at) => ({ source: 'Agent', at: at + 4, name: 'Tech Lead', text: 'Needs you' }))
  })
  assert.deepEqual(model.roles[0], {
    role: 'lead', title: 'Lead · Retry', terminalId: 'pane', cli: 'claude', state: 'needs', label: 'Needs you', since: 10,
    sessionId: null, focus: { terminalId: 'pane' }
  })
  assert.equal(model.roles.find(role => role.role === 'builder').label, 'Not open')
  assert.equal(model.roles.find(role => role.role === 'tester').record, 'test-report-10.md')
  assert.deepEqual(model.waits.map(item => item.text), ['approve QA', 'Tech Lead · Needs you'])
  assert.deepEqual(model.stages.verify.progress, { passed: 1, total: 2 })
  assert.match(model.stages.verify.summary, /last on HEAD/)
  assert.match(model.stages.verify.summary, /^1 build log entry ·/)
  assert.equal(model.stages.build.summary, '1 commit since base · Dispatch ctx_1')
  assert.deepEqual(model.stages.plan.records.map(file => file.name), ['plan.md', 'plan-check.md'])
  assert.deepEqual(new Set(model.activity.map(event => event.source)), new Set(['Git', '.flow', 'Agent']))
  assert.equal(model.activity.length, 57)
  assert.deepEqual(model.activity.map(event => event.at), model.activity.map(event => event.at).sort((a, b) => b - a))
  assert.equal(model.activity.find(event => event.name === 'build-notes.md').text, 'changed')
})

test('Task Build summarizes dispatch IDs and preserves the full detail', async () => {
  const { taskModel } = await import('../plugins/ass3m-tracker/task.mjs')
  const first = 'ctx_0123456789ab (task task_0, run run_0), Builder terminal term_0'
  const second = 'ctx_abcdef012345 (task task_1), same Builder terminal'
  for (const [dispatch, expected] of [
    ['none', '1 commit since base'],
    [first, '1 commit since base · Dispatch ctx_0123456789ab'],
    [first + '; r2: ' + second, '1 commit since base · Dispatch ctx_abcdef012345 +1 earlier'],
    ['Awaiting Builder confirmation', '1 commit since base']
  ]) {
    const model = taskModel({ stage: 'build' }, { plan: 'Dispatch: ' + dispatch, git: { commitCount: 1 } })
    assert.equal(model.stages.build.summary, expected)
    assert.equal(new Map(model.stages.build.facts).get('Builder dispatch'), dispatch)
  }
})

test('Task shows a started Builder and keeps the card without focus when status is unavailable', async () => {
  const { taskModel } = await import('../plugins/ass3m-tracker/task.mjs')
  const agents = rowAgents([startedBuilder], new Map())
  for (const row of [{ agents }, { agents: null, lastAgents: agents }]) {
    const model = taskModel(row)
    const builder = model.roles.find(agent => agent.role === 'builder')
    assert.equal(builder.state, 'needs')
    assert.deepEqual(builder.focus, row.agents ? { terminalId: 'started' } : null)
    assert.deepEqual(model.otherAgents, [])
  }
})

test('Task shows the more urgent Builder across layout and started panes', async () => {
  const { taskModel } = await import('../plugins/ass3m-tracker/task.mjs')
  for (const waiting of ['started', 'layout']) {
    const agents = rowAgents([
      { ...startedBuilder, state: waiting === 'started' ? 'waiting' : 'done' },
      { terminalId: 'layout', title: 'Builder · Task', state: waiting === 'layout' ? 'waiting' : 'done' }
    ], new Map())
    const builder = taskModel({ agents }).roles.find(agent => agent.role === 'builder')
    assert.equal(builder.terminalId, waiting)
    assert.equal(builder.state, 'needs')
  }
})

test('Task model keeps every pane without an ASS3M role, including duplicate CLI names', async () => {
  const { taskModel } = await import('../plugins/ass3m-tracker/task.mjs')
  const codex = { role: 'codex', title: null, terminalId: 'pane-1', cli: 'codex', state: 'working', label: 'Working', since: 1 }
  const claude = { role: 'claude', title: null, terminalId: 'pane-2', cli: 'claude', state: 'done', label: 'Done', since: 2 }
  const row = { id: 'task', stage: 'review', agents: [codex, claude] }
  const task = taskModel(row)
  const withFocus = agent => ({ ...agent, sessionId: null, focus: { terminalId: agent.terminalId } })
  assert.deepEqual(task.otherAgents, [codex, claude].map(withFocus))
  assert.ok(task.roles.every(role => role.label === 'Not open'))

  const lead = { ...claude, role: 'lead', title: 'Lead · Retry' }
  assert.deepEqual(taskModel({ ...row, agents: [lead, codex] }).otherAgents, [withFocus(codex)])
  assert.equal(taskModel({ ...row, agents: [lead, codex] }).roles[0].terminalId, lead.terminalId)
  const duplicate = { ...codex, title: 'Retry helper', terminalId: 'pane-3' }
  const noTitleRole = { ...codex, role: 'lead', cli: 'lead', terminalId: 'pane-4' }
  const lastAgents = [codex, duplicate, noTitleRole]
  assert.deepEqual(taskModel({ ...row, agents: lastAgents }).otherAgents, lastAgents.map(withFocus))
  const partial = taskModel({ ...row, agents: null, lastAgents })
  assert.equal(partial.agentStatusUnavailable, true)
  assert.deepEqual(partial.otherAgents, lastAgents.map(agent => ({ ...withFocus(agent), terminalId: null, focus: null })))
  assert.deepEqual(taskModel({ ...row, agents: [lead] }).otherAgents, [])
  for (const title of [null, 'AND-24: Builder', 'Read ~/.agents/ass3m/scribe.md before anything else.',
    builderTask + ' More', 'Read ~/.agents/ass3m/builder.md']) {
    const agents = rowAgents([{ ...startedBuilder, task: title && { title } }], new Map())
    const model = taskModel({ agents })
    assert.equal(model.otherAgents[0].terminalId, 'started')
    assert.ok(model.roles.every(role => role.state === 'off'))
  }
})

test('Task model keeps the review result and the parser reason available to the page', async () => {
  const { taskModel } = await import('../plugins/ass3m-tracker/task.mjs')
  const sha = 'c'.repeat(40)
  const cases = [
    [{ state: 'current', verdict: 'PASS', sha }, 'Passed', /PASS covers ccccccc/],
    [{ state: 'outdated', verdict: 'PASS', sha }, 'Outdated', /PASS covers ccccccc/],
    [{ state: 'unverified', verdict: 'CHANGES', sha, reason: 'The report needs exactly one Verdict: PASS.' },
      'Changes', /review of ccccccc asks for changes/],
    ...[
      'The report needs exactly one Verdict: PASS.',
      'The report needs exactly one Reviewed SHA.',
      'The Reviewed SHA is not a full commit SHA.',
      'The reviewed commit could not be found in this checkout.',
      'The review report could not be read.'
    ].map(reason => [{ state: 'unverified', reason }, 'Unverified', reason]),
    [{ state: 'missing', reason: 'No review report found.' }, 'Unverified', 'No review report found.']
  ]
  for (const [review, result, reason] of cases) {
    const model = taskModel({ stage: 'review', review })
    assert.equal(model.review.result, result)
    assert.doesNotMatch(model.review.reason, /HEAD/)
    if (typeof reason === 'string') assert.equal(model.review.reason, reason)
    else assert.match(model.review.reason, reason)
  }
})

test('each role avatar matches the approved Humation original with only the new viewBox', async () => {
  const originals = {
    lead: '8a84074a3f5eb3ffb94f96d445a95efa86d646de03b48d2aa963301672ab0624',
    builder: '4e7cee0b96e0e96424524a3eed1032163672c2d51125083f6add0446982adf56',
    tester: 'ac0667959770c787b00452bdd8f8ab09e67245d0823eb94e589f7311645d3cca',
    reviewer: 'ef3d86df9dc2ac83882c0ff1c14a0981b425acef63d19105af60ef9d9870af2a'
  }
  assert.deepEqual(Object.keys(ROLE_AVATARS).map(roleName), ['Tech Lead', 'Builder', 'QA Tester', 'Code Reviewer'])
  const plugin = new URL('../plugins/ass3m-tracker/', import.meta.url)
  for (const [role, hash] of Object.entries(originals)) {
    assert.equal(ROLE_AVATARS[role], './assets/sidebar-avatars/' + role + '.svg')
    const path = './assets/avatars/' + role + '.svg'
    const svg = await readFile(new URL(path, plugin), 'utf8')
    assert.match(svg, /^<svg [^>]+viewBox="10 9 56 56"/)
    const restored = svg.replace('viewBox="10 9 56 56"', 'viewBox="-4 -4.5 88 88"')
    assert.equal(createHash('sha256').update(restored).digest('hex'), hash, role)
  }
})

test('T26: the HTML sidebar ships the four approved CC0 portraits and their provenance', async () => {
  const source = 'https://api.dicebear.com/9.x/pixel-art/svg?'
  const expected = {
    lead: [
      '821a8177ec55414c6d570c01ef1c1309148c16d68882172261848a14423a93c6',
      'seed=Tech%20Lead&backgroundColor=e3d7fe&hair=short19&hairColor=34254b&hatProbability=0&glasses=dark02&glassesColor=302437&glassesProbability=100&skinColor=b68655&clothingColor=7656bd&clothing=variant01&mouth=happy04&beardProbability=0&accessoriesProbability=0'
    ],
    builder: [
      '4bfb165a7eb6db03124c4f128f25e861882d359c03c15ba7be64e02628f48277',
      'seed=Builder&backgroundColor=ffe4b8&hat=variant04&hatProbability=100&hatColor=f5a623&hair=short01&hairColor=603a14&skinColor=e0b687&clothing=variant01&clothingColor=2663a3&beard=variant04&beardProbability=100&glassesProbability=0&mouth=happy05&accessoriesProbability=0'
    ],
    reviewer: [
      'fe61af5a83635493c76bac553caf5c6c2da45abf1800ced2df9d9c4b1126f707',
      'seed=Code%20Reviewer&backgroundColor=bae7e0&hat=variant03&hatProbability=100&hatColor=168880&hair=short04&hairColor=603a14&skinColor=eac393&glasses=dark02&glassesColor=263344&glassesProbability=100&clothing=variant12&clothingColor=317d79&mouth=happy06&beardProbability=0&accessoriesProbability=0'
    ],
    tester: [
      'be9a83ab717d45a027aecfc6e11a96271f98e3a997c35a6e119905a9cc737c7c',
      'seed=QA%20Tester&backgroundColor=fbd4de&hat=variant07&hatProbability=100&hatColor=dc476a&hair=long01&hairColor=4d262d&skinColor=f5cfa0&clothing=variant03&clothingColor=b84364&glassesProbability=0&mouth=happy06&beardProbability=0&accessoriesProbability=0'
    ],
  }
  const noticePath = 'plugins/ass3m-tracker/assets/sidebar-avatars/LICENSE.md'
  const noticeUrl = new URL('../' + noticePath, import.meta.url)
  const notice = await readFile(noticeUrl, 'utf8')
  const lines = notice.split('\n')
  const license = 'https://creativecommons.org/publicdomain/zero/1.0/'
  assert.ok(notice.includes(license))
  assert.ok(notice.includes('https://www.figma.com/community/file/1198754108850888330'))
  for (const [role, [hash, query]] of Object.entries(expected)) {
    const svg = await readFile(new URL(role + '.svg', noticeUrl))
    assert.equal(createHash('sha256').update(svg).digest('hex'), hash, role)
    assert.ok(svg.toString().includes('CC0 1.0'), role)
    const entry = lines.findIndex(line => line.startsWith('- `' + role + '.svg`'))
    assert.ok(entry >= 0, role)
    assert.ok(lines[entry].includes(hash), role)
    assert.equal(lines[entry + 1].trim(), source + query, role)
  }
  const notices = await readFile(new URL('../THIRD_PARTY_NOTICES.md', import.meta.url), 'utf8')
  assert.ok(notices.includes('](' + noticePath + ')'))
})

test('T10: Git details, review and activity keep complete evidence for the task', async () => {
  const { taskModel } = await import('../plugins/ass3m-tracker/task.mjs')
  const head = 'a'.repeat(40)
  const sha = 'b'.repeat(40)
  const base = 'c'.repeat(40)
  const next = 'Builder — update tests'
  const model = taskModel({ next, review: { verdict: 'PASS', state: 'outdated', sha, file: 'review-r10.md' } }, {
    plan: 'Base branch: main\nBase SHA: ' + base + '\nLast reviewed SHA: ' + base,
    files: [{ name: 'review-r2.md' }, { name: 'review-r10.md' }],
    git: { head, dirty: true, commits: [{ sha: head, at: 1, subject: 'earlier commit' }] },
    events: Array.from({ length: 31 }, (_, i) => ({ at: 2 + i, key: 'session:1', source: 'Agent' }))
  })
  assert.deepEqual(model.head, { sha: head, dirty: true })
  const facts = new Map(model.facts)
  assert.equal(facts.get('HEAD SHA'), head)
  assert.equal(facts.get('Base'), 'main @ ' + base)
  assert.equal(facts.get('Reviewed SHA'), sha)
  assert.equal(facts.get('Last reviewed (plan)'), base)
  assert.equal(model.next, next)
  assert.equal(model.review.file, 'review-r10.md')
  assert.equal(model.review.reason, 'PASS covers bbbbbbb. HEAD is now aaaaaaa, which has not been reviewed.')
  assert.equal(model.activity[0].key, 'session:1')
  assert.equal(model.activity[31].text, 'earlier commit')
})
