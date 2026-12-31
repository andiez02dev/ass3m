import { execFileSync } from 'node:child_process';
import { constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, closeSync,
  readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export function resolveFrom(worktree, name) {
  const root = resolve(worktree);
  const dependency = join(root, 'node_modules', name);
  const missing = () => new Error(`Missing usable dependency node_modules/${name} in ${root}`);
  if (!existsSync(dependency)) throw missing();
  let entry;
  try {
    entry = createRequire(join(root, 'package.json')).resolve(name);
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    throw missing();
  }
  const local = realpathSync(dependency);
  if (entry !== local && !entry.startsWith(local + sep)) throw missing();
  return entry;
}

export function load(worktree, name) {
  return createRequire(import.meta.url)(resolveFrom(worktree, name));
}

function validateRun(run) {
  if (typeof run !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(run)) {
    throw new Error('Invalid run id: use 1–64 letters, digits, dots, underscores or hyphens, starting with a letter or digit');
  }
}

function flowDir(worktree, ...parts) {
  let dir = join(worktree, '.flow');
  if (!existsSync(dir) || !lstatSync(dir).isDirectory()) {
    throw new Error('The worktree must have a .flow directory');
  }
  for (const part of parts) {
    dir = join(dir, part);
    try {
      mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    if (!lstatSync(dir).isDirectory()) throw new Error(`Expected a directory: ${dir}`);
  }
  return dir;
}

export function evidenceDir(worktree, run) {
  validateRun(run);
  return flowDir(resolve(worktree), 'test', 'evidence', run);
}

export async function launch({ worktree, run, headless = true }) {
  const puppeteer = load(worktree, 'puppeteer');
  const dir = evidenceDir(worktree, run);
  const config = JSON.parse(readFileSync(new URL('./playwright-cli.json', import.meta.url), 'utf8'));
  const { channel, args } = config.browser.launchOptions;
  const browser = await puppeteer.launch({ channel, args, headless });
  try {
    return { browser, page: await browser.newPage(), dir };
  } catch (error) {
    await browser.close().catch(() => {});
    throw error;
  }
}

function storageState(text) {
  let state;
  try {
    state = JSON.parse(text);
  } catch {
    throw new Error('Expected storage state JSON with cookies and origins arrays');
  }
  if (!Array.isArray(state?.cookies) || !Array.isArray(state?.origins)) {
    throw new Error('Expected storage state JSON with cookies and origins arrays');
  }
  return state;
}

export async function applySeed(page, file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let state;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error('Seed must be a regular file');
    if (stat.mode & 0o077) throw new Error('Seed must be inaccessible to group or other users (0600)');
    state = storageState(readFileSync(fd, 'utf8'));
  } finally {
    closeSync(fd);
  }
  if (state.cookies.length) await page.setCookie(...state.cookies);
  await page.evaluateOnNewDocument((origins) => {
    for (const origin of origins) {
      if (location.origin === origin.origin) {
        for (const { name, value } of origin.localStorage) localStorage.setItem(name, value);
      }
    }
  }, state.origins);
}

function seedCommand([command, run, ...extra]) {
  if (!['seed', 'clean'].includes(command) || extra.length) {
    throw new Error('Usage: node harness.mjs <seed|clean> <run>');
  }
  validateRun(run);
  const cwd = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trimEnd();
  const worktree = realpathSync(cwd);
  const dir = join(worktree, '.flow/test/seed');
  const file = join(dir, `${run}.json`);
  if (command === 'clean') {
    const directory = lstatSync(dir, { throwIfNoEntry: false });
    if (!directory) return;
    if (!directory.isDirectory() || dir !== realpathSync(dir) || (directory.mode & 0o077)) {
      throw new Error('Seed directory must be private (0700) and within the worktree');
    }
    const seed = lstatSync(file, { throwIfNoEntry: false });
    if (!seed) return;
    if (!seed.isFile() || seed.uid !== process.getuid() || seed.nlink !== 1 || (seed.mode & 0o077)) {
      throw new Error('Seed must be an owned, private regular file (0600) without links');
    }
    const tracked = execFileSync('git', ['ls-files', '--', file], { cwd: worktree, encoding: 'utf8' });
    if (tracked) throw new Error('Refusing to remove a tracked file');
    rmSync(file, { force: true });
    return;
  }
  try {
    execFileSync('git', ['check-ignore', '-q', '--', file], { cwd: worktree, stdio: 'ignore' });
  } catch {
    throw new Error('Git ignore rules must exclude the seed file');
  }
  const state = storageState(readFileSync(0, 'utf8'));
  flowDir(worktree, 'test', 'seed');
  if (lstatSync(dir).mode & 0o077) throw new Error('Seed directory must be private (0700)');
  const fd = openSync(file, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(state) + '\n');
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    rmSync(file, { force: true });
    throw error;
  }
  console.log(file);
}

if (process.argv[1] && existsSync(process.argv[1]) && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  try {
    seedCommand(process.argv.slice(2));
  } catch (error) {
    console.error(`harness: ${error.message}`);
    process.exitCode = 1;
  }
}
