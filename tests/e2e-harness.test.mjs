import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, statSync, realpathSync, chmodSync, existsSync, readFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const harness = new URL('../agents/mergecraft/e2e/harness.mjs', import.meta.url);

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mergecraft-e2e-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const worktree = join(root, 'worktree');
  mkdirSync(join(worktree, '.flow'), { recursive: true });
  return { root, worktree };
}

test('dependencies resolve from the requested worktree, with no walk-up', async (t) => {
  const { load, resolveFrom } = await import(harness);
  const { root, worktree } = fixture(t);
  for (const [dir, value] of [[root, 'parent'], [worktree, 'local']]) {
    const dependency = join(dir, 'node_modules', 'driver');
    mkdirSync(dependency, { recursive: true });
    writeFileSync(join(dependency, 'index.js'), `module.exports = '${value}';`);
  }
  assert.equal(resolveFrom(worktree, 'driver'), join(worktree, 'node_modules/driver/index.js'));
  assert.equal(load(worktree, 'driver'), 'local');
  rmSync(join(worktree, 'node_modules/driver'), { recursive: true });
  assert.throws(() => load(worktree, 'driver'), /missing.*node_modules.*driver/i);
});

test('evidence stays under the worktree and rejects unsafe run names', async (t) => {
  const { evidenceDir } = await import(harness);
  const { worktree } = fixture(t);
  const dir = evidenceDir(worktree, 't1.recheck-2_ok');
  assert.equal(dir, join(worktree, '.flow/test/evidence/t1.recheck-2_ok'));
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  for (const run of ['../escape', '-', '.hidden', 'a/b', 'x'.repeat(65), 't1\n', '']) {
    assert.throws(() => evidenceDir(worktree, run), /invalid run id/i);
  }
});

test('seed CLI validates stdin, creates a private file once, and cleans it', (t) => {
  const { worktree } = fixture(t);
  execFileSync('git', ['init', '-q'], { cwd: worktree });
  const exclude = join(worktree, '.git/info/exclude');
  writeFileSync(exclude, '/.flow/\n');
  const sub = join(worktree, 'sub');
  mkdirSync(sub);
  const invoke = (cmd, input) => spawnSync(process.execPath, [fileURLToPath(harness), cmd, 't1'], {
    cwd: sub, input, encoding: 'utf8',
  });
  const state = '{"cookies":[],"origins":[]}';
  const seed = join(worktree, '.flow/test/seed/t1.json');
  for (const bad of ['secret', '{"cookies":[]}', '{"cookies":[],"origins":null}']) {
    const result = invoke('seed', bad);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /storage state/i);
    assert.ok(!result.stderr.includes(bad));
    assert.ok(!existsSync(seed));
  }
  writeFileSync(exclude, '!/.flow/\n');
  assert.match(invoke('seed', state).stderr, /git ignore/i);
  assert.ok(!existsSync(seed));
  writeFileSync(exclude, '/.flow/\n');
  const result = invoke('seed', state);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), seed);
  assert.equal(statSync(seed).mode & 0o777, 0o600);
  assert.equal(statSync(join(seed, '..')).mode & 0o777, 0o700);
  assert.equal(invoke('seed', '{"cookies":[{}],"origins":[]}').status, 1);
  assert.equal(readFileSync(seed, 'utf8').trim(), state);
  chmodSync(seed, 0o644);
  assert.equal(invoke('clean').status, 1);
  assert.equal(readFileSync(seed, 'utf8').trim(), state);
  chmodSync(seed, 0o600);
  chmodSync(join(seed, '..'), 0o755);
  assert.equal(invoke('clean').status, 1);
  assert.ok(existsSync(seed));
  chmodSync(join(seed, '..'), 0o700);
  writeFileSync(exclude, '!/.flow/\n');
  execFileSync('git', ['add', '--', seed], { cwd: worktree });
  assert.equal(invoke('clean').status, 1);
  assert.ok(existsSync(seed));
  execFileSync('git', ['rm', '--cached', '--', seed], { cwd: worktree });
  const cleaned = invoke('clean');
  assert.equal(cleaned.status, 0, cleaned.stderr);
  assert.equal(invoke('clean').status, 0);
  assert.ok(!existsSync(seed));
  writeFileSync(exclude, '/.flow/\n');
  const foreign = join(sub, 't1.json');
  writeFileSync(foreign, state, { mode: 0o600 });
  symlinkSync(foreign, seed);
  assert.equal(invoke('clean').status, 1);
  assert.ok(existsSync(seed));
  rmSync(join(seed, '..'), { recursive: true });
  symlinkSync(sub, join(seed, '..'));
  assert.equal(invoke('seed', state).status, 1);
  assert.equal(invoke('clean').status, 1);
  assert.equal(readFileSync(foreign, 'utf8'), state);
});

test('applySeed refuses exposed files and installs cookies and origin-scoped storage', async (t) => {
  const { applySeed } = await import(harness);
  const { worktree } = fixture(t);
  const file = join(worktree, 'seed.json');
  const cookie = { name: 'session', value: 'fixture', domain: 'localhost', path: '/' };
  const origins = [
    { origin: 'http://localhost:3000', localStorage: [{ name: 'auth', value: 'fixture' }] },
    { origin: 'http://localhost:8000', localStorage: [{ name: 'api', value: 'fixture' }] },
  ];
  writeFileSync(file, JSON.stringify({ cookies: [cookie], origins }));
  chmodSync(file, 0o644);
  const calls = [];
  const page = {
    setCookie: (...cookies) => calls.push(cookies),
    evaluateOnNewDocument: (...script) => calls.push(script),
  };
  await assert.rejects(() => applySeed(page, file), /group or other/i);
  assert.deepEqual(calls, []);
  chmodSync(file, 0o600);
  await applySeed(page, file);
  assert.deepEqual(calls[0], [cookie]);
  const [script, data] = calls[1];
  for (const [origin, expected] of [
    ['http://localhost:3000', [['auth', 'fixture']]],
    ['http://localhost:8000', [['api', 'fixture']]],
    ['http://127.0.0.1:3000', []],
  ]) {
    const writes = [];
    runInNewContext(`(${script})(data)`, {
      data, location: { origin }, localStorage: { setItem: (...args) => writes.push(args) },
    });
    assert.deepEqual(writes, expected);
  }
});

test('launch uses the worktree Puppeteer with the Chrome and fake-media defaults', async (t) => {
  const { launch } = await import(harness);
  const { worktree } = fixture(t);
  const dependency = join(worktree, 'node_modules/puppeteer');
  mkdirSync(dependency, { recursive: true });
  writeFileSync(join(dependency, 'index.js'), `
    exports.launch = async (options) => ({
      newPage: async () => ({ options }),
      close: async () => {},
    });
  `);
  const { browser, page, dir } = await launch({ worktree, run: 't2' });
  t.after(() => browser.close());
  assert.equal(dir, join(worktree, '.flow/test/evidence/t2'));
  assert.equal(page.options.channel, 'chrome');
  assert.equal(page.options.headless, true);
  assert.ok(page.options.args.includes('--use-fake-device-for-media-stream'));
  assert.ok(page.options.args.some(arg => arg.startsWith('--host-resolver-rules=')));
});
