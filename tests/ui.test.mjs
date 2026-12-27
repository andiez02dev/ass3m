import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { createServer } from 'node:http'
import http from 'node:http'
import { cp, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { after, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { CONTENT_SECURITY_POLICY, createUiServer, openBrowser } from '../mergecraft/ui/server.mjs'

const TEST_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(TEST_DIR, '..')
const BIN_MERGECRAFT = join(REPO_ROOT, 'bin', 'mergecraft')
const INSTALL_SH = join(REPO_ROOT, 'install.sh')
const MARKDOWN_JS_PATH = join(REPO_ROOT, 'mergecraft', 'ui', 'static', 'markdown.js')
const { renderMarkdown, sanitizeUrl } = await import(
  `data:text/javascript;base64,${(await readFile(MARKDOWN_JS_PATH)).toString('base64')}`
)

async function removeFixture(root, original) {
  const current = await lstat(root, { bigint: true })
  assert.ok(current.isDirectory() && current.dev === original.dev && current.ino === original.ino,
    `CLI fixture replaced: ${root}`)
  await rm(root, { recursive: true })
}

const fixtureHome = await mkdtemp(join(tmpdir(), 'mergecraft-fixture-home-'))
const homeIdentity = await lstat(fixtureHome, { bigint: true })
let homeCleanup
const releaseHome = () => homeCleanup ??= removeFixture(fixtureHome, homeIdentity)
const fixtureBin = join(fixtureHome, 'bin')
await mkdir(fixtureBin)
await writeFile(join(fixtureBin, 'orca'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
const hookConfig = {
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'core.hooksPath',
  GIT_CONFIG_VALUE_0: '/dev/null'
}
Object.assign(process.env, hookConfig, {
  HOME: fixtureHome,
  PATH: `${fixtureBin}:${process.env.PATH}`,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null'
})

// Register after the last top-level await so a filtered run cannot release HOME mid-suite.
after(releaseHome)
test('fixture Git uses a disposable HOME and disables hooks', () => {
  const hooksPath = execFileSync('git', ['config', '--get', 'core.hooksPath'], {
    cwd: fixtureHome,
    encoding: 'utf8'
  }).trim()
  assert.deepEqual([process.env.HOME, hooksPath], [fixtureHome, '/dev/null'])
})

// Minimal valid 1x1 transparent PNG
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64'
)

function isolatedGitEnv(home) {
  return {
    ...hookConfig,
    PATH: process.env.PATH,
    HOME: home,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(home, '.gitconfig')
  }
}

function git(...args) {
  return execFileSync('git', args, { stdio: 'pipe', encoding: 'utf8' }).trim()
}

function commitEmpty(cwd, message = 'commit', amend = false) {
  const extra = amend ? ['--amend'] : []
  git('-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', ...extra, '-m', message)
  return git('-C', cwd, 'rev-parse', 'HEAD')
}

function httpRequest(port, path, { method = 'GET', headers = {}, body, signal } = {}) {
  return new Promise((resolveReq, rejectReq) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path,
        method,
        signal,
        headers: {
          Host: `127.0.0.1:${port}`,
          Connection: 'close',
          ...(body === undefined ? {} : { 'Content-Length': Buffer.byteLength(body) }),
          ...headers
        }
      },
      res => {
        const chunks = []
        res.on('data', chunk => chunks.push(chunk))
        res.on('end', () => {
          const buffer = Buffer.concat(chunks)
          const text = buffer.toString('utf8')
          let json = null
          if ((res.headers['content-type'] || '').includes('application/json') && text) {
            try {
              json = JSON.parse(text)
            } catch {
              json = null
            }
          }
          resolveReq({
            status: res.statusCode,
            headers: res.headers,
            buffer,
            text,
            json
          })
        })
      }
    )
    req.on('error', rejectReq)
    req.end(body)
  })
}

function launchRequest(ui, path, options) {
  const scoped = /^\/api\/(?:worktrees|config|doctor|events|hygiene)(?:[/?]|$)/.test(path)
  return httpRequest(ui.port, scoped ? `/api/repos/${ui.repo.id}${path.slice(4)}` : path, options)
}

test('localhost binding, Host/Origin/method guards, static allowlist, and CSP headers', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mergecraft-ui-sec-')))
  t.after(() => rm(root, { recursive: true, force: true }))

  const repo = join(root, 'sec-repo')
  git('init', '-q', '-b', 'main', repo)
  commitEmpty(repo, 'init')

  const ui = await createUiServer({ cwd: repo, port: 0, pollIntervalMs: 0 })
  t.after(() => ui.close())

  assert.equal(ui.host, '127.0.0.1')
  const addr = ui.server.address()
  assert.equal(addr.address, '127.0.0.1')
  assert.ok(ui.port > 0)

  // Valid GET & HEAD requests on static allowlist and API
  for (const route of ['/', '/static/styles.css', '/static/app.js', '/static/markdown.js', '/api/worktrees']) {
    const getRes = await launchRequest(ui, route)
    assert.equal(getRes.status, 200, `GET ${route}`)
    assert.equal(getRes.headers['content-security-policy'], CONTENT_SECURITY_POLICY)
    assert.ok(!getRes.headers['content-security-policy'].includes('unsafe-inline'))
    assert.equal(getRes.headers['x-content-type-options'], 'nosniff')
    assert.equal(getRes.headers['referrer-policy'], 'no-referrer')
    assert.equal(getRes.headers['access-control-allow-origin'], undefined)
    assert.ok(getRes.buffer.length > 0)

    const headRes = await launchRequest(ui, route, { method: 'HEAD' })
    assert.equal(headRes.status, 200, `HEAD ${route}`)
    assert.equal(headRes.buffer.length, 0)
  }

  const logo = await launchRequest(ui, '/static/mergecraft-logo.svg')
  assert.equal(logo.headers['content-type'], 'image/svg+xml')
  assert.deepEqual(logo.buffer, await readFile(join(REPO_ROOT, 'assets', 'mergecraft-logo.svg')))
  assert.match(logo.buffer.toString(), />ASS3M<\/title>/)
  assert.match((await launchRequest(ui, '/')).buffer.toString(), /<title>ASS3M Control Center<\/title>/)

  const fav = await launchRequest(ui, '/favicon.ico')
  assert.equal(fav.status, 204)
  assert.equal(fav.headers['content-security-policy'], CONTENT_SECURITY_POLICY)

  // localhost:<port> Host header is also permitted
  const localHostRes = await launchRequest(ui, '/api/worktrees', {
    headers: { Host: `localhost:${ui.port}` }
  })
  assert.equal(localHostRes.status, 200)

  // DNS-rebinding Host header mismatches must return 403
  for (const badHost of ['evil.example', `evil.example:${ui.port}`, '127.0.0.1:1', `127.0.0.1.evil:${ui.port}`]) {
    const res = await launchRequest(ui, '/api/worktrees', {
      headers: { Host: badHost }
    })
    assert.equal(res.status, 403, `Host: ${badHost}`)
    assert.equal(res.headers['x-content-type-options'], 'nosniff')
  }

  // Cross-origin Origin headers must return 403; matching localhost Origins return 200
  for (const badOrigin of ['http://evil.example', 'https://127.0.0.1:' + ui.port, 'null', 'http://127.0.0.1:9999']) {
    const res = await launchRequest(ui, '/api/worktrees', {
      headers: { Origin: badOrigin }
    })
    assert.equal(res.status, 403, `Origin: ${badOrigin}`)
  }
  for (const goodOrigin of [`http://127.0.0.1:${ui.port}`, `http://localhost:${ui.port}`]) {
    const res = await launchRequest(ui, '/api/worktrees', {
      headers: { Origin: goodOrigin }
    })
    assert.equal(res.status, 200, `Origin: ${goodOrigin}`)
    assert.equal(res.headers['access-control-allow-origin'], undefined)
  }

  // Non-GET/HEAD methods must return 405
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
    const res = await launchRequest(ui, '/api/worktrees', { method })
    assert.equal(res.status, 405, `Method: ${method}`)
    assert.equal(res.headers.allow, 'GET, HEAD')
  }

  // Non-allowlisted static paths and traversal rejected
  for (const missing of ['/static/index.html', '/static/other.js', '/static/../server.mjs', '/static/%2e%2e%2fmodels.conf']) {
    const res = await launchRequest(ui, missing)
    assert.ok(res.status === 403 || res.status === 404, `${missing} -> ${res.status}`)
  }
})

test('worktree discovery, collator ordering, and review/tester evidence parity', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mergecraft-ui-flow-')))
  t.after(() => rm(root, { recursive: true, force: true }))

  const mainRepo = join(root, 'alpha-main')
  git('init', '-q', '-b', 'main', mainRepo)
  const initSha = commitEmpty(mainRepo, 'initial')

  const wt10 = join(root, 'wt-10')
  const wt2 = join(root, 'wt-2')
  const wtA = join(root, 'wt-a')
  const wtSymlink = join(root, 'wt-symlink')

  git('-C', mainRepo, 'worktree', 'add', '-qb', 'feat/ten', wt10)
  git('-C', mainRepo, 'worktree', 'add', '-qb', 'feat/two', wt2)
  git('-C', mainRepo, 'worktree', 'add', '-q', '--detach', wtA)
  git('-C', mainRepo, 'worktree', 'add', '-qb', 'feat/sym', wtSymlink)

  // wt-2: active planned task with metadata
  await mkdir(join(wt2, '.flow'))
  await writeFile(
    join(wt2, '.flow/plan.md'),
    '# AND-2 — Feature two\n\nStatus: building\nTicket: AND-2\nRound: 1\nBase branch: refs/heads/main\nBase SHA: ' +
      initSha +
      '\n\n## Goal\nShip feature two.\n## Build log\nStatus: changes\n'
  )

  // wt-10: review-pass with numbered rounds r9 & r10 + noncanonical r011 ignored
  await mkdir(join(wt10, '.flow'))
  const wt10Head = git('-C', wt10, 'rev-parse', 'HEAD')
  await writeFile(
    join(wt10, '.flow/plan.md'),
    '# AND-10 — Web UI\n\nStatus: review-pass\nTicket: AND-10\nRound: 10\nBase branch: main\n\n## Goal\nBuild UI.\n'
  )
  const makeReview = (sha, verdict = 'PASS', type = 'Reviewer') =>
    `# Review\n\nReview type: ${type}\nReviewed SHA: ${sha}\nDiff base: ${initSha}\nVerdict: ${verdict}\n\nBlocking findings:\n- None\n`

  await writeFile(join(wt10, '.flow/review-r9.md'), makeReview(wt10Head, 'CHANGES', 'Lead'))
  await writeFile(join(wt10, '.flow/review-r10.md'), makeReview(wt10Head, 'PASS', 'Reviewer'))
  await writeFile(join(wt10, '.flow/review-r011.md'), makeReview(wt10Head, 'CHANGES', 'Reviewer'))

  // wt-a: detached HEAD, no plan.md inside .flow, numbered tester reports 9 & 10 + 011 ignored
  await mkdir(join(wtA, '.flow'))
  const wtAHead = git('-C', wtA, 'rev-parse', 'HEAD')
  await writeFile(join(wtA, '.flow/test-report-9.md'), `Tested SHA: ${wtAHead}\nResult: FAIL\n## Cases\nOld fail\n`)
  await writeFile(join(wtA, '.flow/test-report-10.md'), `Tested SHA: ${wtAHead}\nResult: PASS\n## Cases\nAll good\n`)
  await writeFile(join(wtA, '.flow/test-report-011.md'), '')

  // wt-symlink: symlinked .flow pointing to wt-2/.flow -> must be rejected as unavailable
  await symlink(join(wt2, '.flow'), join(wtSymlink, '.flow'))

  const ui = await createUiServer({ cwd: wt2, port: 0, pollIntervalMs: 0 })
  t.after(() => ui.close())

  const listRes = await launchRequest(ui, '/api/worktrees')
  assert.equal(listRes.status, 200)
  assert.equal(listRes.json.repo.name, 'alpha-main')

  // Verify natural collator sort: alpha-main, wt-2, wt-10, wt-a, wt-symlink
  assert.deepEqual(
    listRes.json.worktrees.map(w => w.name),
    ['alpha-main', 'wt-2', 'wt-10', 'wt-a', 'wt-symlink']
  )

  const byName = name => listRes.json.worktrees.find(w => w.name === name)

  assert.equal(byName('alpha-main').isMain, true)
  assert.equal(byName('alpha-main').phase, 'no plan')
  assert.equal(byName('alpha-main').needsAttention, false)

  assert.equal(byName('wt-2').isMain, false)
  assert.equal(byName('wt-2').phase, 'building')
  assert.equal(byName('wt-2').phaseLabel, 'Building')
  assert.equal(byName('wt-2').ticket, 'AND-2')
  assert.equal(byName('wt-2').round, 1)
  assert.equal(byName('wt-2').baseBranch, 'main')
  assert.equal(byName('wt-2').needsAttention, false)

  assert.equal(byName('wt-10').phase, 'review-pass')
  assert.equal(byName('wt-10').phaseLabel, 'Review passed')
  assert.equal(byName('wt-10').reviewVerdict, 'PASS')
  assert.equal(byName('wt-10').reviewCount, 2)
  assert.equal(byName('wt-10').needsAttention, false)

  assert.equal(byName('wt-a').detached, true)
  assert.equal(byName('wt-a').branch, null)
  assert.equal(byName('wt-a').phase, 'no plan')
  assert.equal(byName('wt-a').testerResult, 'PASS')
  assert.equal(byName('wt-a').testReportCount, 2)

  // Symlinked .flow must never leak wt-2's building plan
  assert.equal(byName('wt-symlink').hasFlow, false)
  assert.equal(byName('wt-symlink').phase, 'unavailable')
  assert.equal(byName('wt-symlink').phaseLabel, 'Unavailable')
  assert.equal(byName('wt-symlink').needsAttention, true)

  const symPlan = await launchRequest(ui, `/api/worktrees/${byName('wt-symlink').id}/plan`)
  assert.equal(symPlan.status, 200)
  assert.equal(symPlan.json.exists, false)
  assert.equal(symPlan.json.invalid, true)
  assert.equal(symPlan.json.markdown, '')

  // Plan detail endpoint on wt-2
  const planRes = await launchRequest(ui, `/api/worktrees/${byName('wt-2').id}/plan`)
  assert.equal(planRes.status, 200)
  assert.equal(planRes.json.exists, true)
  assert.equal(planRes.json.metadata.status, 'building')
  assert.equal(planRes.json.metadata.ticket, 'AND-2')
  assert.equal(planRes.json.metadata.round, 1)
  assert.equal(planRes.json.metadata.baseBranch, 'main')
  assert.match(planRes.json.markdown, /Ship feature two/)

  // Reviews detail endpoint on wt-10
  const wt10Id = byName('wt-10').id
  const misnamed = join(wt10, '.flow/review-2.md')
  await writeFile(misnamed, makeReview(wt10Head, 'PASS', 'Reviewer'))
  const revList = await launchRequest(ui, `/api/worktrees/${wt10Id}/reviews`)
  assert.equal(revList.status, 200)
  assert.equal(revList.json.latest, 'review-r10.md')
  assert.deepEqual(
    revList.json.rounds.map(r => [r.name, r.round, r.verdict, r.isLatest]),
    [
      ['review-r10.md', 10, 'PASS', true],
      ['review-r9.md', 9, 'CHANGES', false]
    ]
  )

  await rm(misnamed)

  const r10Detail = await launchRequest(ui, `/api/worktrees/${wt10Id}/reviews/review-r10.md`)
  assert.equal(r10Detail.status, 200)
  assert.equal(r10Detail.json.verdict, 'PASS')
  assert.equal(r10Detail.json.reviewType, 'Reviewer')
  assert.equal(r10Detail.json.freshness, 'current')

  const badRevName = await launchRequest(ui, `/api/worktrees/${wt10Id}/reviews/review-r011.md`)
  assert.equal(badRevName.status, 400)

  // Advancing HEAD on wt-10 makes review-r10 outdated -> review-outdated
  const newWt10Head = commitEmpty(wt10, 'post-review fix')
  assert.notEqual(newWt10Head, wt10Head)

  let refreshed = (await launchRequest(ui, '/api/worktrees')).json.worktrees.find(w => w.id === wt10Id)
  assert.equal(refreshed.phase, 'review-outdated')
  assert.equal(refreshed.phaseLabel, 'Review outdated')
  assert.equal(refreshed.reviewVerdict, 'PASS (outdated)')
  assert.equal(refreshed.needsAttention, true)

  // Malformed review reports -> review-unverified
  for (const invalidBody of [
    makeReview(newWt10Head, 'CHANGES'),
    makeReview(newWt10Head.slice(0, 8), 'PASS'),
    makeReview('f'.repeat(40), 'PASS'),
    `## Premature heading\n` + makeReview(newWt10Head, 'PASS'),
    `Blocking findings:\nReviewed SHA: ${newWt10Head}\nVerdict: PASS\n`
  ]) {
    await writeFile(join(wt10, '.flow/review-r10.md'), invalidBody)
    refreshed = (await launchRequest(ui, '/api/worktrees')).json.worktrees.find(w => w.id === wt10Id)
    assert.equal(refreshed.phase, 'review-unverified')
    assert.equal(refreshed.phaseLabel, 'Review unverified')
  }

  // Tester outdated & unverified transitions on wt-a
  const wtAId = byName('wt-a').id
  const newWtAHead = commitEmpty(wtA, 'advance wt-a')
  let wtAState = (await launchRequest(ui, '/api/worktrees')).json.worktrees.find(w => w.id === wtAId)
  assert.equal(wtAState.testerResult, 'PASS (outdated)')

  await writeFile(join(wtA, '.flow/test-report-10.md'), `Tested SHA: ${newWtAHead}\nResult: FAIL\n## Cases\nBroken\n`)
  wtAState = (await launchRequest(ui, '/api/worktrees')).json.worktrees.find(w => w.id === wtAId)
  assert.equal(wtAState.testerResult, 'FAIL')
  assert.equal(wtAState.needsAttention, true)

  // Incomplete >16KiB tester header before ## must become unverified
  await writeFile(
    join(wtA, '.flow/test-report-10.md'),
    `Tested SHA: ${newWtAHead}\nResult: PASS\n` + 'x'.repeat(17000) + '\n## Cases\n'
  )
  wtAState = (await launchRequest(ui, '/api/worktrees')).json.worktrees.find(w => w.id === wtAId)
  assert.equal(wtAState.testerResult, 'unverified')

  const testDetail = await launchRequest(ui, `/api/worktrees/${wtAId}/tests/test-report-9.md`)
  assert.equal(testDetail.status, 200)
  assert.equal(testDetail.json.number, 9)

  // Deleting a linked worktree directory without `git worktree prune` marks it unavailable gracefully
  const wtGone = join(root, 'wt-gone')
  git('-C', mainRepo, 'worktree', 'add', '-qb', 'feat/gone', wtGone)
  await rm(wtGone, { recursive: true, force: true })
  const withGone = (await launchRequest(ui, '/api/worktrees')).json.worktrees.find(w => w.name === 'wt-gone')
  assert.equal(withGone.phase, 'unavailable')
  assert.equal(withGone.needsAttention, true)

  // Unborn repository (no initial commit yet) works cleanly without crashing
  const unbornRepo = join(root, 'unborn-repo')
  git('init', '-q', '-b', 'main', unbornRepo)
  const unbornUi = await createUiServer({ cwd: unbornRepo, port: 0, pollIntervalMs: 0 })
  t.after(() => unbornUi.close())
  const unbornList = await launchRequest(unbornUi, '/api/worktrees')
  assert.equal(unbornList.status, 200)
  assert.equal(unbornList.json.worktrees.length, 1)
  assert.equal(unbornList.json.worktrees[0].branch, 'main')
  assert.equal(unbornList.json.worktrees[0].headSha, null)

  // Unsupported platform opener returns false cleanly without throwing
  assert.equal(openBrowser('http://127.0.0.1:4173', 'freebsd'), false)
})

test('path-traversal, symlink-escape, and media-type protection on .flow/test/ assets', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mergecraft-ui-assets-')))
  t.after(() => rm(root, { recursive: true, force: true }))

  const repo = join(root, 'asset-repo')
  const outsideDir = join(root, 'outside')
  await mkdir(outsideDir)
  const outsidePng = join(outsideDir, 'secret.png')
  await writeFile(outsidePng, TINY_PNG)

  git('init', '-q', '-b', 'main', repo)
  commitEmpty(repo, 'init')

  const testDir = join(repo, '.flow', 'test')
  await mkdir(join(testDir, 'nested'), { recursive: true })
  await writeFile(join(repo, '.flow', 'plan.md'), 'Status: built\n')
  await writeFile(join(testDir, 'shot.png'), TINY_PNG)
  await writeFile(join(testDir, 'nested', 'mobile.webp'), TINY_PNG)
  await writeFile(join(testDir, 'vector.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
  await writeFile(join(testDir, 'notes.txt'), 'private notes')
  await writeFile(join(testDir, 'page.html'), '<h1>xss</h1>')
  await symlink(outsidePng, join(testDir, 'escape.png'))
  await symlink(outsideDir, join(testDir, 'dir-link'))

  const ui = await createUiServer({ cwd: repo, port: 0, pollIntervalMs: 0 })
  t.after(() => ui.close())

  const wtId = (await launchRequest(ui, '/api/worktrees')).json.worktrees[0].id

  // Tests listing includes only safe raster files (shot.png and nested/mobile.webp), never .svg or symlinks
  const testsList = await launchRequest(ui, `/api/worktrees/${wtId}/tests`)
  assert.equal(testsList.status, 200)
  assert.deepEqual(
    testsList.json.images.map(img => img.relPath),
    ['nested/mobile.webp', 'shot.png']
  )

  // Valid raster assets stream cleanly
  const okPng = await launchRequest(ui, `/api/worktrees/${wtId}/assets/shot.png`)
  assert.equal(okPng.status, 200)
  assert.equal(okPng.headers['content-type'], 'image/png')
  assert.equal(okPng.headers['x-content-type-options'], 'nosniff')
  assert.deepEqual(okPng.buffer, TINY_PNG)

  const okWebp = await launchRequest(ui, `/api/worktrees/${wtId}/assets/nested/mobile.webp`)
  assert.equal(okWebp.status, 200)
  assert.equal(okWebp.headers['content-type'], 'image/webp')

  // Traversal, malformed URI, null-byte, backslash, symlink escapes, and disallowed extensions rejected
  const blockedCases = [
    [`/api/worktrees/${wtId}/assets/../plan.md`, [403]],
    [`/api/worktrees/${wtId}/assets/%2e%2e%2fplan.md`, [403]],
    [`/api/worktrees/${wtId}/assets/%2e%2e/plan.md`, [403]],
    [`/api/worktrees/${wtId}/assets/nested/../../plan.md`, [403]],
    [`/api/worktrees/${wtId}/assets/%00shot.png`, [400]],
    [`/api/worktrees/${wtId}/assets/nested%5cmobile.webp`, [400]],
    [`/api/worktrees/${wtId}/assets/%E0%A4%A`, [400]],
    [`/api/worktrees/${wtId}/assets/escape.png`, [403]],
    [`/api/worktrees/${wtId}/assets/dir-link/secret.png`, [403]],
    [`/api/worktrees/${wtId}/assets/vector.svg`, [415]],
    [`/api/worktrees/${wtId}/assets/notes.txt`, [415]],
    [`/api/worktrees/${wtId}/assets/page.html`, [415]],
    [`/api/worktrees/${wtId}/assets/missing.png`, [404]],
    ['/api/worktrees/deadbeef0000/assets/shot.png', [404]]
  ]

  for (const [reqPath, allowedCodes] of blockedCases) {
    const res = await launchRequest(ui, reqPath)
    assert.ok(
      allowedCodes.includes(res.status),
      `Expected ${reqPath} to return one of ${allowedCodes.join('/')}, got ${res.status}`
    )
    assert.ok(!res.text.includes('Status: built'))
    assert.ok(!res.text.includes('private notes'))
    assert.ok(!res.text.includes('<svg'))
  }

  // Replacing .flow/test itself with a symlink must be rejected with 403
  await rm(testDir, { recursive: true, force: true })
  await symlink(outsideDir, testDir)
  const symDirRes = await launchRequest(ui, `/api/worktrees/${wtId}/assets/secret.png`)
  assert.equal(symDirRes.status, 403)
})

test('role config resolution precedence, agy normalization, custom roles, and malformed overrides', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mergecraft-ui-cfg-')))
  t.after(() => rm(root, { recursive: true, force: true }))

  const mainRepo = join(root, 'cfg-repo')
  const linkedWt = join(root, 'cfg-wt')
  git('init', '-q', '-b', 'main', mainRepo)
  commitEmpty(mainRepo, 'init')
  git('-C', mainRepo, 'worktree', 'add', '-qb', 'feat/cfg', linkedWt)

  const sentinel = join(root, 'MUST_NOT_EXIST')
  const modelsConf = join(root, 'models.conf')
  await writeFile(
    modelsConf,
    [
      '# Test models.conf (pure JS parser must never execute shell syntax)',
      `LEAD_AGENT=claude`,
      `LEAD_MODEL="m-lead-default $(touch ${sentinel})"`,
      `LEAD_EFFORT=tier-a`,
      `REVIEWER_AGENT=claude`,
      `REVIEWER_MODEL=m-rev-default # inline comment`,
      `REVIEWER_EFFORT=tier-b`,
      `BUILDER_AGENT=codex`,
      `BUILDER_MODEL='m-build-default'`,
      `BUILDER_EFFORT=tier-c`,
      `TESTER_AGENT=agy`,
      `TESTER_MODEL=m-test-default`,
      `TESTER_EFFORT=tier-d`,
      `SCRIBE_AGENT=antigravity`,
      `SCRIBE_MODEL=org/m-scribe`,
      `SCRIBE_EFFORT=tier-e`
    ].join('\n')
  )

  const globalGitConfig = join(root, 'global.gitconfig')
  await writeFile(
    globalGitConfig,
    '[mergecraft]\n\tbuilder = codex/m-global/e-global\n\treviewer = codex/m-rev-global/e-rev-global\n'
  )

  const isolatedEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('MERGECRAFT_'))),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: globalGitConfig,
    MERGECRAFT_TESTER: 'agy/org/m-env/e-env',
    MERGECRAFT_REVIEWER: '' // empty env must fall through to git config
  }

  git('-C', mainRepo, 'config', '--local', 'mergecraft.builder', 'claude/m-local/e-local')
  git('-C', mainRepo, 'config', 'extensions.worktreeConfig', 'true')
  git('-C', linkedWt, 'config', '--worktree', 'mergecraft.builder', 'agy/vendor/m-wt/e-wt')

  const ui = await createUiServer({
    cwd: mainRepo,
    port: 0,
    modelsConfPath: modelsConf,
    env: isolatedEnv,
    pollIntervalMs: 0
  })
  t.after(() => ui.close())

  const wts = (await launchRequest(ui, '/api/worktrees')).json.worktrees
  const mainId = wts.find(w => w.isMain).id
  const linkedId = wts.find(w => !w.isMain).id

  const linkedCfg = (await launchRequest(ui, `/api/worktrees/${linkedId}/config`)).json
  assert.equal(linkedCfg.modelsConfPath, modelsConf)
  assert.deepEqual(
    linkedCfg.roles.map(r => r.role),
    ['lead', 'builder', 'tester', 'reviewer', 'scribe']
  )

  const roleIn = (cfg, name) => cfg.roles.find(r => r.role === name)

  // Lead comes from models.conf with literal string (no shell execution!)
  assert.equal(roleIn(linkedCfg, 'lead').source, 'models.conf')
  assert.equal(roleIn(linkedCfg, 'lead').agent, 'claude')
  assert.equal(roleIn(linkedCfg, 'lead').cliBin, 'claude')
  assert.ok(roleIn(linkedCfg, 'lead').model.includes('$(touch'))
  await assert.rejects(realpath(sentinel))

  // Builder in linkedWt comes from git:worktree (agy -> antigravity, cliBin agy, slash in model)
  assert.deepEqual(roleIn(linkedCfg, 'builder'), {
    role: 'builder',
    agent: 'antigravity',
    cliBin: 'agy',
    model: 'vendor/m-wt',
    effort: 'e-wt',
    source: 'git:worktree',
    sourceDetail: 'git: worktree',
    error: null
  })

  // Builder in mainRepo comes from git:local
  const mainCfg = (await launchRequest(ui, `/api/worktrees/${mainId}/config`)).json
  assert.equal(roleIn(mainCfg, 'builder').source, 'git:local')
  assert.equal(roleIn(mainCfg, 'builder').model, 'm-local')

  // Reviewer had MERGECRAFT_REVIEWER="" so it fell through to git:global
  assert.equal(roleIn(linkedCfg, 'reviewer').source, 'git:global')
  assert.equal(roleIn(linkedCfg, 'reviewer').model, 'm-rev-global')

  // Tester overridden by MERGECRAFT_TESTER env
  assert.deepEqual(roleIn(linkedCfg, 'tester'), {
    role: 'tester',
    agent: 'antigravity',
    cliBin: 'agy',
    model: 'org/m-env',
    effort: 'e-env',
    source: 'env',
    sourceDetail: 'env: MERGECRAFT_TESTER',
    error: null
  })

  // Custom role scribe from models.conf
  assert.equal(roleIn(linkedCfg, 'scribe').agent, 'antigravity')
  assert.equal(roleIn(linkedCfg, 'scribe').cliBin, 'agy')
  assert.equal(roleIn(linkedCfg, 'scribe').model, 'org/m-scribe')

  // Malformed git override returns structured role error with HTTP 200
  git('-C', linkedWt, 'config', '--worktree', 'mergecraft.scribe', 'unknowncli/m-bad/e-bad')
  git('-C', linkedWt, 'config', '--worktree', 'mergecraft.lead', 'missing-parts')
  const errCfgRes = await launchRequest(ui, `/api/worktrees/${linkedId}/config`)
  assert.equal(errCfgRes.status, 200)
  assert.match(roleIn(errCfgRes.json, 'scribe').error, /Unknown agent 'unknowncli'/)
  assert.match(roleIn(errCfgRes.json, 'lead').error, /must be <agent>\/<model>\/<effort>/)
})

test('XSS-safe Markdown rendering neutralizes HTML and unsafe schemes while rendering GFM', () => {
  const malicious = [
    '# Heading <script>alert(1)</script>',
    '',
    'Paragraph with <img src=x onerror=alert(1)> and [bad](javascript:alert(1)) and [bad2](JaVaScRiPt:evil()) and [file](file:///etc/passwd).',
    '',
    '![badimg](data:text/html,<script>alert(1)</script>)',
    '',
    '- [x] Checked task',
    '- [ ] Pending task with `inline <script>tag</script>`',
    '',
    '| Check | Command | Payload |',
    '| :--- | :---: | ---: |',
    '| 1 | `zsh -n "$f" || exit 1` | <img src=x onerror=alert(1)> \\| escaped |',
    '',
    '```js" onclick="alert(1)',
    'const x = "<script>nope</script>";',
    '```',
    '',
    '> Quoted [safe](https://example.com/docs) and ![shot](.flow/test/shot.png)'
  ].join('\n')

  const html = renderMarkdown(malicious, { assetBaseUrl: '/api/worktrees/abcdef012345/assets' })
  assert.equal(sanitizeUrl('javascript:alert(1)'), null)
  assert.equal(sanitizeUrl('data:text/html,<h1>x</h1>', { forImage: true }), null)
  assert.equal(sanitizeUrl('file:///etc/passwd'), null)
  assert.equal(sanitizeUrl('https://example.com/ok'), 'https://example.com/ok')

  // Must not contain any executable HTML tags, event handlers on real tags, or dangerous URI schemes
  const realTags = html.match(/<[^>]+>/g) || []
  assert.ok(realTags.length > 0)
  for (const tag of realTags) {
    assert.ok(!/^<\/?script\b/i.test(tag), `Unexpected script tag: ${tag}`)
    assert.ok(!/\bon[a-z]+\s*=/i.test(tag), `Unexpected event handler in tag: ${tag}`)
    assert.ok(!/\sstyle\s*=/i.test(tag), `Unexpected inline style in tag: ${tag}`)
  }
  assert.ok(!/<script/i.test(html))
  assert.ok(!/javascript:/i.test(html))
  assert.ok(!/data:text\/html/i.test(html))
  assert.ok(!/file:\/\//i.test(html))

  // Must preserve escaped literals and render clean GFM structures
  assert.match(html, /<h1 class="md-h md-h1">Heading &lt;script&gt;alert\(1\)&lt;\/script&gt;<\/h1>/)
  assert.match(html, /<input type="checkbox" class="md-checkbox" disabled checked>/)
  assert.match(html, /<input type="checkbox" class="md-checkbox" disabled>/)
  assert.match(html, /<table class="md-table">/)
  assert.match(html, /<td class="align-center"><code class="md-code">zsh -n &quot;\$f&quot; \|\| exit 1<\/code><\/td>/)
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt; \| escaped/)
  assert.match(html, /<a class="md-link" href="https:\/\/example\.com\/docs" target="_blank" rel="noopener noreferrer">safe<\/a>/)
  assert.match(html, /<img class="md-img" src="\/api\/worktrees\/abcdef012345\/assets\/shot\.png" alt="shot" loading="lazy">/)
})

test('flow Markdown renders report-relative raster evidence through the worktree asset route', () => {
  const assetBaseUrl = '/api/worktrees/abcdef012345/assets'
  for (const prefix of ['test/', './test/', '.flow/test/', './.flow/test/']) {
    const markdown = `[Evidence](${prefix}nested/Run%201.PNG) ![Screenshot](${prefix}shot.webp)`
    const html = renderMarkdown(markdown, { assetBaseUrl })
    assert.ok(html.includes(`href="${assetBaseUrl}/nested/Run%201.PNG"`), html)
    assert.ok(html.includes(`src="${assetBaseUrl}/shot.webp"`), html)
    assert.doesNotMatch(renderMarkdown(markdown), /<(a|img)\b/)
  }

  for (const url of ['test/../plan.md', './test/%2e%2e/shot.png', 'test/nested%2fshot.png',
    'test/details.log', './test/vector.svg', 'notes/shot.png']) {
    assert.doesNotMatch(renderMarkdown(`[Evidence](${url}) ![Screenshot](${url})`, { assetBaseUrl }), /<(a|img)\b/)
  }
  const other = renderMarkdown('[Anchor](#screenshots) [External](https://example.com/) ![Static](/static/shot.png)', { assetBaseUrl })
  assert.match(other, /href="#screenshots"/)
  assert.match(other, /href="https:\/\/example\.com\/"/)
  assert.match(other, /src="\/static\/shot\.png"/)
})

test('SSE /api/events streams ready and live .flow/ change notifications and closes cleanly', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mergecraft-ui-sse-')))
  t.after(() => rm(root, { recursive: true, force: true }))

  const repo = join(root, 'sse-repo')
  git('init', '-q', '-b', 'main', repo)
  commitEmpty(repo, 'init')
  await mkdir(join(repo, '.flow'))
  const planPath = join(repo, '.flow', 'plan.md')
  await writeFile(planPath, 'Status: planned\n')

  const ui = await createUiServer({
    cwd: repo,
    port: 0,
    debounceMs: 30,
    pollIntervalMs: 150
  })
  t.after(() => ui.close())

  let sseRes
  let rawStream = ''
  let onChunk = null

  await new Promise((resolveReady, rejectReady) => {
    const req = http.get(
      {
        host: '127.0.0.1',
        port: ui.port,
        path: `/api/repos/${ui.repo.id}/events`,
        headers: { Host: `127.0.0.1:${ui.port}` }
      },
      res => {
        sseRes = res
        assert.equal(res.statusCode, 200)
        assert.equal(res.headers['content-type'], 'text/event-stream; charset=utf-8')
        res.setEncoding('utf8')
        res.on('data', chunk => {
          rawStream += chunk
          if (rawStream.includes('event: ready\n')) {
            resolveReady()
          }
          if (onChunk) onChunk()
        })
      }
    )
    req.on('error', rejectReady)
  })

  const changeArrived = new Promise((resolveChange, rejectChange) => {
    const timer = setTimeout(() => rejectChange(new Error(`Timed out waiting for SSE change: ${rawStream}`)), 4000)
    onChunk = () => {
      if (rawStream.includes('event: change\n')) {
        clearTimeout(timer)
        resolveChange()
      }
    }
  })

  await writeFile(planPath, 'Status: building\n')
  await changeArrived

  const after = await launchRequest(ui, '/api/worktrees')
  assert.equal(after.json.worktrees[0].phase, 'building')

  // Closing the server must terminate active SSE connections promptly
  await ui.close()
  sseRes.destroy()
})

// A terminated test worker can skip node:test's after hooks.
async function cleanupCli(t, root, stop) {
  const original = await lstat(root, { bigint: true })
  async function cleanup() {
    await stop()
    await removeFixture(root, original)
  }
  let pending
  let interrupted = false
  async function finish() {
    await (pending ??= cleanup())
    if (interrupted) await releaseHome()
  }
  async function interrupt(signal) {
    interrupted = true
    try {
      await finish()
    } catch (err) {
      console.error('CLI cleanup failed', err)
    }
    process.exit(signal === 'SIGINT' ? 130 : 143)
  }
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', interrupt)
  t.after(async () => {
    try {
      await finish()
    } finally {
      process.off('SIGINT', interrupt)
      process.off('SIGTERM', interrupt)
    }
  })
  return () => assert.ok(!pending, 'CLI test is shutting down')
}

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    if (err.code === 'ESRCH') return false
    throw err
  }
}

async function waitFor(check, message, timeout = 3000) {
  const deadline = Date.now() + timeout
  while (!check()) {
    if (Date.now() >= deadline) assert.fail(message())
    await delay(20)
  }
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  test(`CLI interruption by ${signal} stops the worker and its server only`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'mergecraft-interrupt-'))
    const env = { ...process.env, TMPDIR: root, MERGECRAFT_INTERRUPT_TEST: '1' }
    delete env.NODE_TEST_CONTEXT
    let sentinel, runner
    await cleanupCli(t, root, async () => {
      sentinel?.stdin.end()
      // Rescue only the private group created by this run, after checking for leaks.
      const group = runner?.pid && -runner.pid
      if (group && alive(group)) {
        try {
          process.kill(group, 'SIGTERM')
        } catch (err) {
          if (err.code !== 'ESRCH') throw err
        }
      }
      await waitFor(() => (!group || !alive(group)) && (!sentinel?.pid || !alive(sentinel.pid)),
        () => `Unresolved processes for ${root}`)
    })
    sentinel = spawn(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'])
    runner = spawn(process.execPath, [
      '--test', '--test-reporter=tap', '--test-name-pattern', '^CLI validation,', fileURLToPath(import.meta.url)
    ], { env, detached: true })
    let output = ''
    for (const stream of [runner.stdout, runner.stderr]) stream.on('data', chunk => { output += chunk })
    await Promise.all([once(sentinel, 'spawn'), once(runner, 'spawn')])

    const ready = /CLI ready (\d+) (\d+) (\d+) (mergecraft-fixture-home-\w{6})/
    await waitFor(() => ready.test(output) || !alive(runner.pid), () => output, 15000)
    assert.match(output, ready)
    const match = output.match(ready)
    const [, worker, server, port] = match.map(Number)
    const home = join(root, match[4])
    if (signal === 'SIGTERM') {
      await rename(home, join(root, 'original'))
      await mkdir(home)
      await writeFile(join(home, 'marker'), 'replacement')
    }
    assert.ok(alive(worker) && alive(server))
    const probe = () => httpRequest(port, '/static/mergecraft-logo.svg', { signal: AbortSignal.timeout(3000) })
    assert.equal((await probe()).status, 200)
    t.diagnostic(`runner=${runner.pid} worker=${worker} server=${server} port=${port} sentinel=${sentinel.pid}`)
    const exited = once(runner, 'exit', { signal: AbortSignal.timeout(5000) })
    assert.ok(runner.kill(signal))
    const [code, reason] = await exited
    assert.ok(reason === signal || code > 0, output)
    await waitFor(() => !alive(worker) && !alive(server),
      () => `After ${signal}: worker alive=${alive(worker)}, server alive=${alive(server)}`)
    await assert.rejects(probe(), { code: 'ECONNREFUSED' })
    if (signal === 'SIGTERM') {
      assert.equal(await readFile(join(home, 'marker'), 'utf8'), 'replacement')
      t.diagnostic(`Preserved replacement at ${home} after worker shutdown`)
    } else {
      await assert.rejects(lstat(home), { code: 'ENOENT' })
    }
    sentinel.stdin.write('ping')
    const [reply] = await once(sentinel.stdout, 'data', { signal: AbortSignal.timeout(3000) })
    assert.equal(reply.toString(), 'ping')
  })
}

test('CLI validation, EADDRINUSE error, checkout launch, and disposable HOME copy and symlink installs', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mergecraft-ui-cli-')))
  let active
  const checkRunning = await cleanupCli(t, root, async () => {
    if (active) await stopCli(active)
  })

  function startCli(binPath, args, { cwd, env }) {
    checkRunning()
    const child = spawn('zsh', [binPath, ...args], {
      cwd, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000, killSignal: 'SIGKILL'
    })
    let error
    child.on('error', err => { error = err })
    const closed = new Promise(resolve => child.once('close', code => {
      active = undefined
      resolve({ code, error })
    }))
    active = { child, closed }
    return active
  }

  async function stopCli({ child, closed }) {
    child.kill('SIGTERM')
    const timer = setTimeout(() => child.kill('SIGKILL'), 2000)
    const result = await Promise.race([closed, delay(4000, null, { ref: false })])
    clearTimeout(timer)
    assert.ok(result, `CLI ${child.pid} did not close, retained ${root}`)
    if (result.error) throw result.error
    return result.code
  }

  async function runCliSync(binPath, args, options) {
    const { child, closed } = startCli(binPath, args, options)
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', d => { stdout += d })
    child.stderr.on('data', d => { stderr += d })
    const { code, error } = await closed
    if (error) throw error
    return { code, stdout, stderr }
  }

  const repo = join(root, 'cli-repo')
  const nonGit = join(root, 'not-a-repo')
  await mkdir(nonGit)
  git('init', '-q', '-b', 'main', repo)
  commitEmpty(repo, 'init')

  // Invalid CLI flags fail fast before starting a server
  for (const badArgs of [
    ['ui', '--port', 'abc'],
    ['ui', '--port', '-1'],
    ['ui', '--port', '70000'],
    ['ui', '--port='],
    ['ui', '--port'],
    ['ui', '--unknown'],
    ['ui', 'positional']
  ]) {
    const res = await runCliSync(BIN_MERGECRAFT, badArgs, { cwd: repo })
    assert.notEqual(res.code, 0, `Expected failure for ${badArgs.join(' ')}`)
    assert.equal(res.stdout, '')
    assert.ok(res.stderr.length > 0)
  }

  // Outside a Git repository exits non-zero
  const outsideRes = await runCliSync(BIN_MERGECRAFT, ['ui', '--port', '0', '--no-open'], { cwd: nonGit })
  assert.notEqual(outsideRes.code, 0)
  assert.match(outsideRes.stderr, /not inside a Git repository/i)

  // EADDRINUSE fails fast with clear port message (D1)
  const blocker = createServer()
  await new Promise(r => blocker.listen(0, '127.0.0.1', r))
  t.after(() => blocker.close())
  const busyPort = blocker.address().port

  const busyRes = await runCliSync(BIN_MERGECRAFT, ['ui', '--port', String(busyPort), '--no-open'], { cwd: repo })
  assert.notEqual(busyRes.code, 0)
  assert.match(busyRes.stderr, /already in use/i)

  // Helper to spawn CLI server, wait for listening line, verify HTTP 200, and terminate cleanly
  async function verifyLiveCli(binPath, env) {
    const cli = startCli(binPath, ['ui', '--port', '0', '--no-open'], { cwd: repo, env })
    const { child, closed } = cli
    let stdout = ''
    let stderr = ''
    child.stderr.on('data', d => {
      stderr += d.toString('utf8')
    })

    const port = await new Promise((resolvePort, rejectPort) => {
      const timer = setTimeout(() => {
        rejectPort(new Error(`CLI startup timed out. stdout=${stdout} stderr=${stderr}`))
      }, 5000)

      child.stdout.on('data', d => {
        stdout += d.toString('utf8')
        const match = /http:\/\/127\.0\.0\.1:(\d+)/.exec(stdout)
        if (match) {
          clearTimeout(timer)
          resolvePort(Number.parseInt(match[1], 10))
        }
      })

      closed.then(({ code, error }) => {
        clearTimeout(timer)
        rejectPort(error ?? new Error(`CLI exited prematurely (${code}): ${stderr}`))
      })
    })

    assert.ok(port > 0)
    if (process.env.MERGECRAFT_INTERRUPT_TEST === '1') {
      console.log(`CLI ready ${process.pid} ${child.pid} ${port} ${basename(fixtureHome)}`)
      await closed
      assert.fail('CLI exited before interruption')
    }
    const logo = await httpRequest(port, '/static/mergecraft-logo.svg')
    assert.equal(logo.status, 200)
    const guides = await httpRequest(port, '/api/guides')
    assert.ok(guides.json.guides.some(guide => guide.name === 'lead.md'))
    const bootstrap = await httpRequest(port, '/api/repos')
    const prefix = `/api/repos/${bootstrap.json.launchId}`
    const apiRes = await httpRequest(port, prefix + '/worktrees')
    assert.equal(apiRes.status, 200)
    assert.equal(apiRes.json.repo.name, 'cli-repo')

    const wtId = apiRes.json.worktrees[0].id
    const cfgRes = await httpRequest(port, `${prefix}/worktrees/${wtId}/config`)
    assert.equal(cfgRes.status, 200)
    assert.ok(cfgRes.json.roles.length >= 4)

    assert.equal(await stopCli(cli), 0)
  }

  // 1. Direct repo checkout in disposable empty HOME (falls back to repo models.conf)
  const bareHome = join(root, 'bare-home')
  await mkdir(bareHome)
  const cleanEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('MERGECRAFT_'))),
    HOME: bareHome,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(root, 'empty.gitconfig')
  }
  await verifyLiveCli(BIN_MERGECRAFT, cleanEnv)
  await verifyLiveCli(join(REPO_ROOT, 'bin', 'ass3m'), cleanEnv)

  // 2. Disposable HOME `--copy` install via install.sh (uses ~/.local/bin/mergecraft -> ~/.orca/mergecraft/ui/server.mjs)
  const copyHome = join(root, 'copy-home')
  await mkdir(copyHome)
  const installEnv = { ...cleanEnv, HOME: copyHome }
  const installRes = await runCliSync(INSTALL_SH, ['--copy'], { cwd: root, env: installEnv })
  assert.equal(installRes.code, 0, installRes.stderr)

  const installedBin = join(copyHome, '.local', 'bin', 'mergecraft')
  await verifyLiveCli(join(copyHome, '.local', 'bin', 'ass3m'), installEnv)
  const copyStatus = await runCliSync(installedBin, ['status'], { cwd: root, env: installEnv })
  assert.notEqual(copyStatus.code, 0)
  assert.match(copyStatus.stderr, /run it from the repo/)

  const linkHome = join(root, 'link-home')
  await mkdir(linkHome)
  const linkEnv = { ...cleanEnv, HOME: linkHome }
  const linkInstall = await runCliSync(INSTALL_SH, [], { cwd: root, env: linkEnv })
  assert.equal(linkInstall.code, 0, linkInstall.stderr)
  await verifyLiveCli(join(linkHome, '.local', 'bin', 'mergecraft'), linkEnv)
  const linkStatus = await runCliSync(join(linkHome, '.local', 'bin', 'ass3m'), ['status'], { cwd: root, env: linkEnv })
  assert.equal(linkStatus.code, 0, linkStatus.stderr)
})

async function controlFixture(t, { bare = false, liveDefaults = false } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mergecraft-control-')))
  const home = join(root, 'home')
  const repo = join(root, 'repo')
  const runtime = join(root, 'app')
  const modelsConfPath = join(liveDefaults ? runtime : home, 'models.conf')
  const guidesDir = join(root, 'guides')
  await mkdir(home)
  await mkdir(guidesDir)
  let ui
  t.after(async () => {
    await ui?.close()
    await rm(root, { recursive: true, force: true })
  })
  const env = isolatedGitEnv(home)
  const tools = join(root, 'bin')
  await mkdir(tools)
  await writeFile(join(tools, 'orca'), `#!/bin/sh
if [ "$1" = plugin ] && [ "$2" = list ]; then
  printf '%s\\n' '{"ok":true,"result":{"plugins":[{"pluginKey":"local.ass3m","status":"running","needsReconsent":false}]}}'
else
  printf '%s\\n' 'orca fixture'
fi
`, { mode: 0o755 })
  env.PATH = `${tools}:${env.PATH}`
  const fixtureGit = (...args) => execFileSync('git', args, { encoding: 'utf8', env }).trim()
  fixtureGit('init', '-q', '-b', 'main', repo)
  fixtureGit('-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'initial', '--allow-empty')
  const commonRepo = bare ? join(root, 'repo.git') : repo
  const cwd = bare ? join(root, 'linked-main') : repo
  if (bare) {
    fixtureGit('clone', '-q', '--bare', repo, commonRepo)
    fixtureGit('-C', commonRepo, 'worktree', 'add', '-q', cwd, 'main')
  }
  let start = createUiServer
  if (liveDefaults) {
    const uiDir = join(runtime, 'ui')
    await cp(join(REPO_ROOT, 'mergecraft', 'ui'), uiDir, { recursive: true })
    start = (await import(pathToFileURL(join(uiDir, 'server.mjs')).href)).createUiServer
  }
  await writeFile(modelsConfPath, '# Keep this comment\nBUILDER_AGENT=codex\nBUILDER_MODEL=default\nBUILDER_EFFORT=medium\nEXTRA=value\n')
  ui = await start({ cwd, port: 0, modelsConfPath: liveDefaults ? undefined : modelsConfPath, guidesDir, env, pollIntervalMs: 0 })
  const html = await launchRequest(ui, '/')
  const token = /name="mc-csrf" content="([a-f0-9]{64})"/.exec(html.text)?.[1]
  assert.ok(token)
  const request = (path, method = 'GET', payload, headers) => launchRequest(ui, path, {
    method,
    headers: { Origin: ui.url, 'X-Mergecraft-Token': token, 'Content-Type': 'application/json', ...headers },
    body: payload === undefined ? undefined : JSON.stringify(payload)
  })
  return { root, home, repo: commonRepo, cwd, modelsConfPath, guidesDir, fixtureGit, request, ui }
}

async function repositoryFixtures(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mergecraft-repositories-')))
  const home = join(root, 'home')
  const tools = join(root, 'bin')
  const inventory = join(root, 'inventory.json')
  const orca = join(tools, 'orca')
  await mkdir(home)
  await mkdir(tools)
  const env = { ...isolatedGitEnv(home), PATH: `${tools}:${process.env.PATH}`, FIXTURE_INVENTORY: inventory }
  await writeFile(orca, `#!/bin/sh
if [ "$*" = 'repo list --environment local --json' ]; then
  exec cat "$FIXTURE_INVENTORY"
fi
exit 1
`, { mode: 0o755 })
  const a = join(root, 'A')
  const b = join(root, 'B')
  git('init', '-q', '-b', 'main', a)
  const tip = commitEmpty(a)
  git('clone', '-q', '--no-local', a, b)
  git('-C', b, 'remote', 'remove', 'origin')
  const row = (path, id = path, extra = {}) => ({ path, id, displayName: 'Same name', kind: 'git', ...extra })
  const register = (repos = [row(a), row(b)]) => writeFile(inventory, JSON.stringify({ ok: true, result: { repos } }))
  await register()
  t.after(() => rm(root, { recursive: true, force: true }))
  return { root, home, a, b, tip, env, orca, inventory, row, register }
}

test('T1 inventory keeps the linked launch repository first and lists each eligible repository once', async t => {
  const { root, a, b, env, orca, inventory, row, register } = await repositoryFixtures(t)
  const linked = join(root, 'linked')
  const alias = join(root, 'alias')
  const nested = join(b, 'nested')
  git('-C', a, 'worktree', 'add', '-qb', 'linked', linked)
  await symlink(b, alias)
  await mkdir(nested)
  await register([
    row(nested), row(join(root, 'missing')), null, row(linked, 'folder', { kind: 'folder' }),
    row(linked, 'remote', { environment: 'ssh' }), row(b), row(alias)
  ])
  const ui = await createUiServer({ cwd: linked, env, port: 0 })
  t.after(() => ui.close())
  const listing = await httpRequest(ui.port, '/api/repos')
  assert.equal(listing.status, 200)
  const { launchId, repos } = listing.json
  assert.deepEqual(repos.map(repo => repo.root), [a, b])
  assert.equal(launchId, repos[0].id)
  assert.deepEqual(Object.keys(repos[1]).sort(), ['id', 'label', 'root'])
  assert.equal(repos[1].label, 'Same name')
  assert.equal((await httpRequest(ui.port, '/api/repos', { method: 'HEAD' })).text, '')

  for (const body of ['{bad json', '{"ok":false}', '{"ok":true,"result":{"repos":[]}}']) {
    await writeFile(inventory, body)
    assert.deepEqual((await httpRequest(ui.port, '/api/repos')).json.repos, [repos[0]])
  }
  await register([row(b)])
  assert.deepEqual((await httpRequest(ui.port, '/api/repos')).json.repos, repos)
  await writeFile(orca, '#!/bin/sh\nexec sleep 20\n')
  const started = Date.now()
  assert.deepEqual((await httpRequest(ui.port, '/api/repos')).json.repos, [repos[0]])
  assert.ok(Date.now() - started < 5000, 'hung Orca inventory must be bounded')
})

test('T1 launch works without Orca for separate Git storage and a bare-backed checkout', async t => {
  const { root, a, env } = await repositoryFixtures(t)
  const tools = join(root, 'git-only')
  await mkdir(tools)
  const gitPath = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
  await symlink(gitPath, join(tools, 'git'))
  const separate = join(root, 'separate')
  const bare = join(root, 'storage.git')
  const attached = join(root, 'attached')
  git('init', '-q', '-b', 'main', '--separate-git-dir', join(root, 'separate.git'), separate)
  git('clone', '-q', '--bare', a, bare)
  git('-C', bare, 'worktree', 'add', '-q', attached, 'main')
  for (const cwd of [separate, attached]) {
    const ui = await createUiServer({ cwd, env: { ...env, PATH: tools }, port: 0 })
    try {
      const result = await httpRequest(ui.port, '/api/repos')
      assert.equal(result.status, 200)
      assert.deepEqual(result.json.repos.map(repo => repo.root), [cwd])
      const listed = await launchRequest(ui, '/api/worktrees')
      assert.equal(listed.status, 200)
      assert.equal(listed.json.worktrees[0].path, cwd)
    } finally {
      await ui.close()
    }
  }
})

test('T2 scoped reads and evidence stay in the selected repository for GET and HEAD', async t => {
  const { a, b, env } = await repositoryFixtures(t)
  const markers = ['alpha', 'beta']
  for (const [index, path] of [a, b].entries()) {
    const marker = markers[index]
    git('-C', path, 'branch', marker)
    git('-C', path, 'config', '--local', 'mergecraft.builder', `codex/${marker}/high`)
    await mkdir(join(path, '.flow', 'test'), { recursive: true })
    await writeFile(join(path, '.flow', 'plan.md'), `# ${marker}\n\nStatus: planned\n`)
    await writeFile(join(path, '.flow', 'review-r1.md'), `# ${marker} review\n`)
    await writeFile(join(path, '.flow', 'test-report-1.md'), `# ${marker} test\n`)
    await writeFile(join(path, '.flow', 'test', 'shot.png'), Buffer.concat([TINY_PNG, Buffer.from(marker)]))
  }
  const ui = await createUiServer({ cwd: a, env, port: 0 })
  t.after(() => ui.close())
  const { repos } = (await httpRequest(ui.port, '/api/repos')).json
  const worktreeIds = await Promise.all(repos.map(async ({ id }, index) => {
    const prefix = `/api/repos/${id}`
    const marker = markers[index]
    const request = (suffix, method = 'GET') => httpRequest(ui.port, prefix + suffix, { method })
    const list = await request('/worktrees')
    assert.equal(list.status, 200)
    const worktreeId = list.json.worktrees[0].id
    const wt = `/worktrees/${worktreeId}`
    const paths = ['/worktrees', '/doctor', `/config?worktreeId=${worktreeId}`, ...[
      'plan', 'reviews', 'reviews/review-r1.md', 'tests', 'tests/test-report-1.md', 'config',
      'assets/shot.png'
    ].map(resource => `${wt}/${resource}`)]
    const results = await Promise.all(paths.map(path => request(path)))
    const heads = await Promise.all(paths.map(path => request(path, 'HEAD')))
    for (const result of results) assert.equal(result.status, 200, result.text)
    for (const head of heads) assert.deepEqual([head.status, head.buffer.length], [200, 0])
    assert.deepEqual(results[1].json.mergedBranches.branches.map(branch => branch.name), [marker])
    for (const cfg of [results[2], results[8]]) assert.equal(cfg.json.roles.find(role => role.role === 'builder').model, marker)
    for (const document of [results[3], results[5], results[7]]) assert.match(document.json.markdown, new RegExp(marker))
    assert.equal(results[6].json.images[0].url, prefix + wt + '/assets/shot.png')
    assert.equal(results[9].buffer.subarray(TINY_PNG.length).toString(), marker)
    assert.equal((await request(`/config?worktreeId=${worktreeId}&worktreeId=${worktreeId}`)).status, 400)
    assert.equal((await request(`${wt}/assets/%2e%2e/shot.png`)).status, 403)
    return worktreeId
  }))
  const foreign = `/api/repos/${repos[1].id}/worktrees/${worktreeIds[0]}/plan`
  assert.equal((await httpRequest(ui.port, foreign)).status, 404)
  assert.equal((await httpRequest(ui.port, '/api/worktrees')).status, 404)
  assert.equal((await httpRequest(ui.port, '/api/guides')).status, 200)
})

async function openEvents(ui, id) {
  const events = new EventEmitter()
  const frames = []
  const response = await new Promise((resolve, reject) => {
    const req = http.get({ host: ui.host, port: ui.port, path: `/api/repos/${id}/events`, agent: false }, resolve)
    req.on('error', reject)
    req.setTimeout(4000, () => req.destroy(new Error('SSE connection timed out')))
  })
  response.socket.setTimeout(0)
  assert.equal(response.statusCode, 200)
  let buffer = ''
  response.setEncoding('utf8')
  response.on('data', chunk => {
    buffer += chunk
    let separator
    while ((separator = buffer.indexOf('\n\n')) !== -1) {
      const frame = buffer.slice(0, separator)
      buffer = buffer.slice(separator + 2)
      frames.push(frame)
      events.emit('frame')
    }
  })
  async function waitFor(event, reason = '', after = 0) {
    const signal = AbortSignal.timeout(4000)
    while (!frames.slice(after).some(frame => frame.startsWith(`event: ${event}\n`) && frame.includes(reason))) {
      await once(events, 'frame', { signal })
    }
  }
  return { frames, waitFor, close: () => response.destroy(), response }
}

test('T3 ready, changes, capacity and reconnect are isolated across repository streams', async t => {
  const { a, b, env } = await repositoryFixtures(t)
  for (const root of [a, b]) {
    await mkdir(join(root, '.flow'))
    await writeFile(join(root, '.flow', 'plan.md'), 'Status: planned\n')
  }
  const ui = await createUiServer({ cwd: a, env, port: 0, debounceMs: 15, pollIntervalMs: 80 })
  t.after(() => ui.close())
  const { repos: [repoA, repoB] } = (await httpRequest(ui.port, '/api/repos')).json
  const aEvents = await openEvents(ui, repoA.id)
  const bEvents = await openEvents(ui, repoB.id)
  const bPeer = await openEvents(ui, repoB.id)
  await Promise.all([aEvents, bEvents, bPeer].map(stream => stream.waitFor('ready')))
  await writeFile(join(b, '.flow', 'plan.md'), 'Status: building\n')
  await Promise.all([bEvents, bPeer].map(stream => stream.waitFor('change')))
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(aEvents.frames.some(frame => frame.startsWith('event: change')), false)

  const beforeB = bEvents.frames.length
  const beforePeer = bPeer.frames.length
  await writeFile(join(a, '.flow', 'plan.md'), 'Status: built\n')
  await aEvents.waitFor('change')
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(bEvents.frames.length, beforeB)
  assert.equal(bPeer.frames.length, beforePeer)

  const write = await httpRequest(ui.port, `/api/repos/${repoB.id}/config`, {
    method: 'PUT',
    headers: { Origin: ui.url, 'X-Mergecraft-Token': ui.csrfToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ scope: 'local', role: 'builder', agent: 'codex', model: 'beta', effort: 'high' })
  })
  assert.equal(write.status, 200)
  await Promise.all([bEvents, bPeer].map(stream => stream.waitFor('change', 'config:put')))
  assert.equal(aEvents.frames.some(frame => frame.includes('config:put')), false)

  const extra = await Promise.all(Array.from({ length: 29 }, (_, index) => openEvents(ui, index % 2 ? repoA.id : repoB.id)))
  assert.equal((await httpRequest(ui.port, `/api/repos/${repoB.id}/events`)).status, 503)
  assert.equal((await httpRequest(ui.port, `/api/repos/${repoB.id}/events`, { method: 'HEAD' })).status, 200)
  const end = once(aEvents.response, 'end', { signal: AbortSignal.timeout(4000) })
  for (const stream of [bEvents, bPeer, ...extra]) stream.close()

  // Disconnect a newly opened stream without waiting for its initial ready frame.
  const abandoned = await openEvents(ui, repoB.id)
  abandoned.close()
  const reconnected = await openEvents(ui, repoB.id)
  await reconnected.waitFor('ready')
  await writeFile(join(b, '.flow', 'plan.md'), 'Status: built\n')
  await reconnected.waitFor('change')
  await ui.close()
  await end
})

test('T4 repository-scoped writes change only their verified fixture destination', async t => {
  const { root, home, a, b, tip, env, inventory, row, register } = await repositoryFixtures(t)
  const modelsConfPath = join(home, 'models.conf')
  await writeFile(modelsConfPath, 'BUILDER_AGENT=codex\nBUILDER_MODEL=shared\nBUILDER_EFFORT=high\n')
  for (const path of [a, b]) git('-C', path, 'branch', 'fixture-only', tip)
  const ui = await createUiServer({
    cwd: a, modelsConfPath, port: 0,
    env: { ...env, GIT_DIR: join(a, '.git'), GIT_WORK_TREE: a, GIT_COMMON_DIR: join(a, '.git') }
  })
  t.after(() => ui.close())
  const { repos: [repoA, repoB] } = (await httpRequest(ui.port, '/api/repos')).json
  const prefix = `/api/repos/${repoB.id}`
  const originHeaders = { Origin: ui.url, 'X-Mergecraft-Token': ui.csrfToken, 'Content-Type': 'application/json' }
  const send = (method, route, data) => httpRequest(ui.port, route, {
    method, headers: originHeaders, body: JSON.stringify(data)
  })
  const snapshot = async path => ({
    config: await readFile(join(path, '.git', 'config'), 'utf8'),
    refs: git('-C', path, 'show-ref', '--heads')
  })
  const all = async () => Promise.all([snapshot(a), snapshot(b), readFile(modelsConfPath, 'utf8')])
  const original = await all()
  const save = { scope: 'local', role: 'builder', agent: 'codex', model: 'fixture-b', effort: 'high' }
  const clear = { scope: 'local', role: 'builder' }
  const remove = { branch: 'fixture-only', headSha: tip, confirmed: true }
  const wtA = (await httpRequest(ui.port, `/api/repos/${repoA.id}/worktrees`)).json.worktrees[0].id

  for (const [method, route, body, status] of [
    ['PUT', '/api/config', save, 404],
    ['DELETE', `/api/repos/${'0'.repeat(32)}/config`, clear, 404],
    ['PUT', prefix + '/config', { ...save, repoId: repoA.id }, 400],
    ['DELETE', prefix + '/config', { ...clear, worktreeId: wtA }, 404],
    ['PUT', prefix + '/config', { ...save, scope: 'worktree' }, 400],
    ['POST', prefix + '/hygiene/delete-branch', { ...remove, path: a }, 400],
    ['POST', prefix + '/hygiene/delete-branch?repo=' + repoA.id, remove, 400]
  ]) {
    assert.equal((await send(method, route, body)).status, status, `${method} ${route}`)
    assert.deepEqual(await all(), original)
  }
  await register([row(a)])
  assert.equal((await send('PUT', prefix + '/config', { ...save, scope: 'models.conf' })).status, 409)
  assert.deepEqual(await all(), original)
  await writeFile(inventory, '{unavailable')
  assert.equal((await send('POST', prefix + '/hygiene/delete-branch', remove)).status, 409)
  assert.deepEqual(await all(), original)
  await register()
  const cfg = await send('PUT', prefix + '/config', save)
  assert.equal(cfg.status, 200, cfg.text)
  assert.equal(cfg.json.config.modelsConfPath, modelsConfPath)
  assert.equal(git('-C', b, 'config', '--local', '--get', 'mergecraft.builder'), 'codex/fixture-b/high')
  assert.deepEqual(await snapshot(a), original[0])
  assert.equal((await send('DELETE', prefix + '/config', clear)).status, 200)
  assert.deepEqual(await all(), original)
  assert.equal((await send('POST', prefix + '/hygiene/delete-branch', remove)).status, 200)
  assert.deepEqual(await snapshot(a), original[0])
  assert.equal(git('-C', b, 'branch', '--list', 'fixture-only'), '')

  await rename(b, join(root, 'original-B'))
  git('clone', '-q', '--no-local', a, b)
  const replacement = await all()
  assert.equal((await send('PUT', prefix + '/config', save)).status, 409)
  assert.deepEqual(await all(), replacement)
  const freshList = await httpRequest(ui.port, '/api/repos')
  assert.equal(freshList.json.launchId, repoA.id)
  assert.equal(freshList.json.repos[1].root, b)
  assert.notEqual(freshList.json.repos[1].id, repoB.id)
  assert.equal((await send('DELETE', prefix + '/config', clear)).status, 404)
  assert.deepEqual(await all(), replacement)
})

test('role writes reject invalid requests and persist with CLI-compatible scope precedence', async t => {
  const { root, repo, fixtureGit, request, ui } = await controlFixture(t)
  const worktree = join(root, 'worktree')
  fixtureGit('-C', repo, 'worktree', 'add', '-qb', 'feat/worktree', worktree)
  const dashboard = await request('/api/worktrees')
  const worktreeId = dashboard.json.worktrees.find(wt => wt.path === worktree).id
  const payload = { role: 'builder', agent: 'codex', model: 'org/build-v2', effort: 'high', worktreeId }
  const put = (scope, overrides) => request('/api/config', 'PUT', { ...payload, scope, ...overrides })

  for (const [headers, status] of [
    [{ Host: 'example.org' }, 403],
    [{ Origin: ui.url.replace('127.0.0.1', 'localhost') }, 403],
    [{ Origin: '' }, 403],
    [{ 'X-Mergecraft-Token': 'wrong' }, 403],
    [{ 'Content-Type': 'text/plain' }, 415]
  ]) {
    assert.equal((await request('/api/config', 'PUT', { ...payload, scope: 'local' }, headers)).status, status)
  }
  assert.equal((await put('invalid')).status, 400)
  assert.equal((await put('worktree', { role: '../builder' })).status, 400)
  assert.equal((await put('worktree', { agent: 'other' })).status, 400)
  assert.equal((await put('worktree', { effort: 'invalid' })).status, 400)
  assert.equal((await put('worktree', { model: 'id;other' })).status, 400)
  assert.equal((await put('worktree', { worktreeId: '' })).status, 400)
  assert.equal((await put('worktree', { worktreeId: 'fedcba987654' })).status, 404)
  assert.equal((await put('global', { model: 'machine' })).status, 200)
  assert.equal((await put('local', { model: 'repository' })).status, 200)
  assert.equal((await put('worktree')).status, 200)
  assert.equal(fixtureGit('-C', repo, 'config', '--local', '--bool', '--get', 'extensions.worktreeConfig'), 'true')
  assert.equal(fixtureGit('-C', worktree, 'config', '--show-scope', '--get', 'mergecraft.builder'), 'worktree\tcodex/org/build-v2/high')
  assert.equal(fixtureGit('-C', repo, 'config', '--get', 'mergecraft.builder'), 'codex/repository/high')
  let result = await request(`/api/config?worktreeId=${worktreeId}`)
  assert.equal(result.json.roles.find(role => role.role === 'builder').source, 'git:worktree')
  assert.equal((await request('/api/config', 'DELETE', { scope: 'worktree', role: 'builder', worktreeId })).status, 200)
  assert.equal(fixtureGit('-C', worktree, 'config', '--get', 'mergecraft.builder'), 'codex/repository/high')
  assert.equal((await request('/api/config', 'DELETE', { scope: 'local', role: 'builder', worktreeId })).status, 200)
  assert.equal(fixtureGit('-C', worktree, 'config', '--get', 'mergecraft.builder'), 'codex/machine/high')
  result = await request('/api/config', 'DELETE', { scope: 'global', role: 'builder', worktreeId })
  assert.equal(result.json.config.roles.find(role => role.role === 'builder').source, 'models.conf')

  await rename(worktree, join(root, 'moved'))
  fixtureGit('init', '-q', '-b', 'main', worktree)
  assert.equal((await put('local')).status, 409)
})

test('worktree role saves refuse to enable config when a shared Git setting needs migration', async t => {
  for (const bare of [true, false]) {
    await t.test(bare ? 'shared core.bare' : 'shared core.worktree', async t => {
      const { root, repo, cwd, fixtureGit, request } = await controlFixture(t, { bare })
      const otherWorktree = join(root, 'other')
      fixtureGit('-C', cwd, 'worktree', 'add', '-qb', 'other', otherWorktree)
      if (!bare) fixtureGit('-C', repo, 'config', '--local', 'core.worktree', repo)

      const gitDir = bare ? repo : join(repo, '.git')
      const sharedConfig = join(gitDir, 'config')
      const configBefore = await readFile(sharedConfig)
      const refsBefore = fixtureGit('-C', repo, 'show-ref')
      const worktreeConfig = fixtureGit('-C', otherWorktree, 'rev-parse', '--path-format=absolute', '--git-path', 'config.worktree')
      for (const path of [cwd, otherWorktree]) assert.equal(fixtureGit('-C', path, 'status', '--porcelain'), '')

      const dashboard = await request('/api/worktrees')
      assert.equal(dashboard.status, 200)
      const worktreeId = dashboard.json.worktrees.find(wt => wt.path === otherWorktree).id
      const update = { scope: 'worktree', worktreeId, role: 'builder', agent: 'codex', model: 'fixture', effort: 'high' }
      const result = await request('/api/config', 'PUT', update)
      assert.equal(result.status, 409, 'Worktree save should refuse automatic enablement')
      assert.match(result.json.error, bare ? /core\.bare.*manually/ : /core\.worktree.*manually/)
      assert.deepEqual(await readFile(sharedConfig), configBefore)
      await assert.rejects(readFile(worktreeConfig), { code: 'ENOENT' })
      assert.equal(fixtureGit('-C', repo, 'show-ref'), refsBefore)
      for (const path of [cwd, otherWorktree]) assert.equal(fixtureGit('-C', path, 'status', '--porcelain'), '')

      if (bare) {
        fixtureGit('-C', repo, 'config', '--file', join(repo, 'config.worktree'), 'core.bare', 'true')
        fixtureGit('-C', repo, 'config', '--local', '--unset', 'core.bare')
        fixtureGit('-C', repo, 'config', '--local', 'extensions.worktreeConfig', 'true')
        const migratedConfig = await readFile(sharedConfig)
        const saved = await request('/api/config', 'PUT', update)
        assert.equal(saved.status, 200, saved.text)
        assert.equal(fixtureGit('-C', otherWorktree, 'config', '--show-scope', '--get', 'mergecraft.builder'), 'worktree\tcodex/fixture/high')
        assert.deepEqual(await readFile(sharedConfig), migratedConfig)
        assert.equal(fixtureGit('-C', repo, 'show-ref'), refsBefore)
        for (const path of [cwd, otherWorktree]) assert.equal(fixtureGit('-C', path, 'status', '--porcelain'), '')
      }
    })
  }
})

test('models.conf updates the effective assignment while preserving unrelated bytes and Lead defaults', async t => {
  const { modelsConfPath, request } = await controlFixture(t)
  const original = '# defaults\r\nBUILDER_AGENT=codex\r\nBUILDER_MODEL=original\r\nBUILDER_MODEL="last" # keep\r\nBUILDER_EFFORT=medium\r\nEXTRA=value\r\n'
  await writeFile(modelsConfPath, original)
  const config = await request('/api/config')
  const update = {
    scope: 'models.conf', expectedModelsConfPath: config.json.modelsConfPath,
    role: 'builder', agent: 'codex', model: 'org/build-v3', effort: 'medium'
  }
  assert.equal((await request('/api/config', 'PUT', { ...update, role: 'lead' })).status, 403)
  const saved = await request('/api/config', 'PUT', update)
  assert.equal(saved.status, 200)
  assert.equal(saved.json.config.roles.find(role => role.role === 'builder').model, 'org/build-v3')
  assert.equal(await readFile(modelsConfPath, 'utf8'), original.replace('"last"', 'org/build-v3'))
})

test('T4 Worktree clear is empty when only the Repository scope is configured', async t => {
  const { repo, fixtureGit, request } = await controlFixture(t)
  fixtureGit('-C', repo, 'config', '--local', 'mergecraft.builder', 'codex/repository/high')
  const before = await readFile(join(repo, '.git', 'config'))
  const dashboard = await request('/api/worktrees')
  const worktreeId = dashboard.json.worktrees[0].id

  const response = await request('/api/config', 'DELETE', { scope: 'worktree', role: 'builder', worktreeId })
  assert.equal(response.status, 200, response.text)
  assert.deepEqual(await readFile(join(repo, '.git', 'config')), before)
  const builder = response.json.config.roles.find(role => role.role === 'builder')
  assert.equal(builder.scopes.worktree.present, false)
  assert.equal(builder.scopes.local.raw, 'codex/repository/high')
})

test('T4 shared models.conf follows live loads and requires the displayed destination on save', async t => {
  const { root, home, modelsConfPath, request } = await controlFixture(t, { liveDefaults: true })
  const fallback = await readFile(modelsConfPath, 'utf8')
  const installedDir = join(home, '.orca')
  await mkdir(installedDir)
  const activeInstall = join(installedDir, 'mergecraft')
  const first = join(root, 'install-one')
  const second = join(root, 'install-two')
  const firstConf = join(first, 'models.conf')
  const secondConf = join(second, 'models.conf')
  const firstContents = fallback.replace('MODEL=default', 'MODEL=first')
  const secondContents = fallback.replace('MODEL=default', 'MODEL=second')
  await mkdir(first)
  await mkdir(second)
  await writeFile(firstConf, firstContents)
  await writeFile(secondConf, secondContents)

  const load = async (path = '/api/config') => {
    const response = await request(path)
    assert.equal(response.status, 200, response.text)
    return response.json
  }
  const save = (expectedModelsConfPath) => request('/api/config', 'PUT', {
    scope: 'models.conf', expectedModelsConfPath,
    role: 'builder', agent: 'codex', model: 'saved', effort: 'medium'
  })
  const original = await load()
  assert.equal(original.modelsConfPath, modelsConfPath)
  await symlink(first, activeInstall)
  const installed = await load()
  assert.equal(installed.modelsConfPath, firstConf)
  assert.equal(installed.roles.find(role => role.role === 'builder').model, 'first')
  assert.equal((await save(original.modelsConfPath)).status, 409)
  assert.equal(await readFile(modelsConfPath, 'utf8'), fallback)

  const replacement = join(installedDir, 'replacement')
  await symlink(second, replacement)
  await rename(replacement, activeInstall)
  const stale = await save(installed.modelsConfPath)
  assert.equal(stale.status, 409)
  assert.match(stale.json.error, /reload/i)
  assert.equal(await readFile(firstConf, 'utf8'), firstContents)
  assert.equal(await readFile(secondConf, 'utf8'), secondContents)

  const current = await load()
  assert.equal(current.modelsConfPath, secondConf)
  const dashboard = await request('/api/worktrees')
  const detail = await load(`/api/worktrees/${dashboard.json.worktrees[0].id}/config`)
  assert.equal(detail.modelsConfPath, secondConf)
  assert.equal((await save(undefined)).status, 409)
  assert.equal(await readFile(secondConf, 'utf8'), secondContents)
  const saved = await save(current.modelsConfPath)
  assert.equal(saved.status, 200, saved.text)
  assert.equal(saved.json.config.modelsConfPath, secondConf)
  assert.equal(await readFile(secondConf, 'utf8'), secondContents.replace('MODEL=second', 'MODEL=saved'))
  assert.equal(await readFile(firstConf, 'utf8'), firstContents)
  await rm(activeInstall)
  assert.equal((await load()).modelsConfPath, modelsConfPath)
  assert.equal((await save(current.modelsConfPath)).status, 409)
  assert.equal(await readFile(modelsConfPath, 'utf8'), fallback)
})

test('Guides serves only bundled guide names and refuses symlinked documents', async t => {
  const { guidesDir, root, request } = await controlFixture(t)
  await writeFile(join(guidesDir, 'lead.md'), '# Lead\n\nUse the plan.')
  await writeFile(join(guidesDir, 'private.md'), '# Private')
  await writeFile(join(root, 'outside.md'), '# Outside')
  await symlink(join(root, 'outside.md'), join(guidesDir, 'tester.md'))
  const index = await request('/api/guides')
  assert.deepEqual(index.json.guides.map(guide => guide.name), ['lead.md'])
  assert.match((await request('/api/guides/lead.md')).json.markdown, /Use the plan/)
  assert.equal((await request('/api/guides/private.md')).status, 404)
  assert.equal((await request('/api/guides/tester.md')).status, 403)
  assert.equal((await request('/api/guides/%2e%2e%2foutside.md')).status, 403)
  assert.equal((await request('/api/guides/lead.md', 'PUT', {})).status, 405)
})

test('Doctor only deletes a confirmed, unchanged, merged branch with no checkout', async t => {
  const { fixtureGit, repo, root, request } = await controlFixture(t)
  const gitAt = (dir, ...args) => fixtureGit('-C', dir, ...args)
  const tip = gitAt(repo, 'rev-parse', 'HEAD')
  gitAt(repo, 'branch', 'merged')
  gitAt(repo, 'worktree', 'add', '-qb', 'checked-out', join(root, 'checked'))
  gitAt(repo, 'worktree', 'add', '-qb', 'unmerged', join(root, 'unmerged'))
  gitAt(join(root, 'unmerged'), '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'ahead', '--allow-empty')
  const unmergedTip = gitAt(join(root, 'unmerged'), 'rev-parse', 'HEAD')
  gitAt(repo, 'worktree', 'remove', join(root, 'unmerged'))
  const doctor = (await request('/api/doctor')).json
  assert.deepEqual(doctor.installLinks.slice(0, 2).map(link => link.label), [
    '~/.local/bin/ass3m', '~/.local/bin/mergecraft'
  ])
  assert.ok(doctor.installLinks.some(link => link.status === 'missing'))
  assert.ok(doctor.clis.some(cli => cli.name === 'git' && cli.found))
  assert.equal(doctor.plugin.valid, true)
  assert.equal(doctor.plugin.id, 'ass3m')
  assert.equal(doctor.plugin.hostStatus, 'running')
  assert.deepEqual(doctor.mergedBranches.branches.map(branch => [branch.name, branch.checkedOut]), [
    ['checked-out', true], ['merged', false]
  ])

  const removeBranch = (payload) => request('/api/hygiene/delete-branch', 'POST', payload)
  assert.equal((await removeBranch({ branch: 'merged' })).status, 400)
  const confirmation = { branch: 'merged', headSha: tip, confirmed: true }
  assert.equal((await removeBranch({ ...confirmation, headSha: unmergedTip })).status, 409)
  assert.equal((await removeBranch({ ...confirmation, branch: 'checked-out' })).status, 409)
  assert.equal((await removeBranch({ ...confirmation, branch: 'unmerged', headSha: unmergedTip })).status, 409)
  assert.equal((await removeBranch({ ...confirmation, branch: 'main' })).status, 400)
  assert.equal(gitAt(repo, 'branch', '--list', 'merged'), 'merged')
  assert.equal((await removeBranch(confirmation)).status, 200)
  assert.equal(gitAt(repo, 'branch', '--list', 'merged'), '')
  assert.equal(gitAt(repo, 'branch', '--list', 'checked-out', 'unmerged'), '+ checked-out\n  unmerged')
})

test('Doctor skips unrelated root plugin manifests and prefers a running installed tracker copy (K2)', async t => {
  const { root, repo, request } = await controlFixture(t)
  // Write an unrelated plugin's root manifest in the fixture repo; Doctor should skip it and still find ASS3M's manifest.
  await writeFile(join(repo, 'orca-plugin.json'), JSON.stringify({
    manifestVersion: 2, id: 'other-plugin', name: 'Other', version: '1.0.0', main: 'index.mjs'
  }))
  const tools = join(root, 'bin')
  await writeFile(join(tools, 'orca'), `#!/bin/sh
if [ "$1" = plugin ] && [ "$2" = list ]; then
  printf '%s\\n' '{"ok":true,"result":{"plugins":[{"pluginKey":"local.ass3m","status":"disabled","needsReconsent":false},{"pluginKey":"andiez02dev.ass3m","status":"running","needsReconsent":false}]}}'
else
  printf '%s\\n' 'orca fixture'
fi
`, { mode: 0o755 })
  const doctor = (await request('/api/doctor')).json
  assert.equal(doctor.plugin.found, true)
  assert.equal(doctor.plugin.valid, true)
  assert.equal(doctor.plugin.id, 'ass3m')
  assert.equal(doctor.plugin.hostStatus, 'running')
})
