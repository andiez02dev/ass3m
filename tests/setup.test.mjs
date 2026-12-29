import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { chmod, cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function cleanEnv(home, pathDirs, extra = {}) {
  const env = {
    HOME: home,
    PATH: pathDirs.join(':'),
    LANG: 'en_US.UTF-8',
    ...extra
  }
  delete env.CLAUDE_CONFIG_DIR
  delete env.CODEX_HOME
  delete env.XDG_CONFIG_HOME
  delete env.XDG_STATE_HOME
  delete env.XDG_DATA_HOME
  delete env.XDG_CACHE_HOME
  return env
}

async function makeTempHome(t, prefix = 'ass3m-setup-') {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function exportPackage(t, dirName = 'ASS3M Plugin Package') {
  const base = await makeTempHome(t, 'ass3m-pkg-')
  const pkg = join(base, dirName)
  await mkdir(pkg, { recursive: true })
  const skip = new Set(['.git', '.flow', 'node_modules'])
  for (const name of await readdir(REPO_ROOT)) {
    if (skip.has(name)) continue
    await cp(join(REPO_ROOT, name), join(pkg, name), { recursive: true })
  }
  return pkg
}

async function makeToolBin(dir, name, body) {
  const file = join(dir, name)
  await writeFile(file, body, { mode: 0o755 })
  return file
}

test('S1: tool checks report missing tools and never run a placeholder python3 or install.sh when zsh/python3 fails', async t => {
  const { createSetup } = await import('../plugins/ass3m-tracker/setup.mjs')
  const home = await makeTempHome(t)
  const fakeBin = await makeTempHome(t, 'ass3m-bin-')
  const marker = join(home, 'ran-placeholder-python')
  const installRan = join(home, 'ran-install')

  // Case 1: placeholder /usr/bin/python3 (xcode-select -p fails) -> never executed, install.sh never started.
  const pkg = await exportPackage(t, 'pkg-s1')
  await writeFile(join(pkg, 'install.sh'), `#!/bin/zsh\necho ran > ${JSON.stringify(installRan)}\nexit 0\n`, { mode: 0o755 })
  const calls = []
  const fakeExec = async (cmd, args) => {
    calls.push([cmd, ...args])
    if (cmd === '/usr/bin/xcode-select' || cmd === 'xcode-select') {
      const err = new Error('xcode-select: error: unable to get active developer directory')
      err.code = 2
      throw err
    }
    if (cmd === '/usr/bin/python3') {
      await writeFile(marker, 'should not happen')
      throw new Error('placeholder python3 executed!')
    }
    if (cmd === '/bin/zsh') return { stdout: 'zsh 5.9\n', stderr: '' }
    throw Object.assign(new Error('not found'), { code: 'ENOENT' })
  }
  const setup1 = createSetup({
    packageRoot: pkg,
    home,
    platform: 'darwin',
    env: cleanEnv(home, [fakeBin]),
    findExecutable: async name => {
      if (name === 'zsh') return '/bin/zsh'
      if (name === 'python3') return '/usr/bin/python3'
      if (name === 'git') return '/usr/bin/git'
      return null
    },
    execFile: fakeExec
  })
  const res1 = await setup1.handle({ action: 'check' })
  assert.equal(res1.ok, true)
  assert.equal(res1.setup.state, 'tools-missing')
  assert.equal(res1.setup.installed, false)
  assert.equal(res1.setup.blockedTools, true)
  const pyTool = res1.setup.tools.find(item => item.id === 'python3')
  const gitTool = res1.setup.tools.find(item => item.id === 'git')
  const claudeTool = res1.setup.tools.find(item => item.id === 'claude')
  const codexTool = res1.setup.tools.find(item => item.id === 'codex')
  const skillTool = res1.setup.tools.find(item => item.id === 'orchestration')
  assert.equal(pyTool.ok, false)
  assert.equal(pyTool.xcodeInstall, true)
  assert.equal(gitTool.ok, false)
  assert.equal(gitTool.xcodeInstall, true)
  assert.equal(claudeTool.ok, false)
  assert.equal(codexTool.ok, false)
  assert.equal(skillTool.ok, false)
  assert.match(skillTool.command, /orca skills install --skill orchestration --skill orca-cli/)
  assert.equal(calls.some(c => c[0] === '/usr/bin/python3'), false, 'placeholder python3 must never be executed')
  assert.equal(calls.some(c => c[0] === '/usr/bin/git'), false, 'placeholder git must never be executed')
  await assert.rejects(readFile(marker), { code: 'ENOENT' })
  await assert.rejects(readFile(installRan), { code: 'ENOENT' })

  // Case 2: zsh missing on an installed copy -> install.sh still never starts.
  await mkdir(join(home, '.local/bin'), { recursive: true })
  await makeToolBin(join(home, '.local/bin'), 'ass3m', '#!/bin/zsh\nexit 0\n')
  const setup2 = createSetup({
    packageRoot: pkg,
    home,
    platform: 'darwin',
    env: cleanEnv(home, [fakeBin]),
    findExecutable: async () => null,
    execFile: fakeExec
  })
  const res2 = await setup2.handle({ action: 'check' })
  assert.equal(res2.setup.state, 'tools-missing')
  assert.equal(res2.setup.installed, true)
  assert.equal(res2.setup.blockedTools, true)
  assert.equal(res2.setup.tools.find(item => item.id === 'zsh').ok, false)
  await assert.rejects(readFile(installRan), { code: 'ENOENT' })
})

test('S1: absent xcode-select lets Python and Git run their version checks', async t => {
  const { createSetup } = await import('../plugins/ass3m-tracker/setup.mjs')
  const home = await makeTempHome(t)
  const executables = { zsh: '/bin/zsh', python3: '/usr/bin/python3', git: '/usr/bin/git' }
  const setup = createSetup({
    home,
    platform: 'darwin',
    env: cleanEnv(home, ['/usr/bin', '/bin']),
    findExecutable: async name => executables[name] ?? null,
    execFile: async (cmd, args) => {
      if (cmd === '/usr/bin/xcode-select') {
        throw Object.assign(new Error('spawn /usr/bin/xcode-select ENOENT'), { code: 'ENOENT' })
      }
      if (cmd === '/bin/zsh' && args.includes('--dry-run')) return { stdout: '{"state":"missing"}' }
      assert.ok(Object.values(executables).includes(cmd))
      assert.deepEqual(args, ['--version'])
      return { stdout: 'version' }
    }
  })
  const preview = await setup.check()
  assert.equal(preview.state, 'missing')
  for (const id of ['python3', 'git']) {
    const tool = preview.tools.find(item => item.id === id)
    assert.equal(tool.ok, true)
    assert.equal(tool.xcodeInstall, false)
  }
})

test('S2: installer results map to page states including missing VERSION, kept skill, dead link, and terminal interruptions', async t => {
  const { createSetup } = await import('../plugins/ass3m-tracker/setup.mjs')
  const pkg = await exportPackage(t, 'ASS3M S2 Package')
  const sysPath = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']

  // 1. Update with no VERSION file + kept personal skill.
  const h1 = await makeTempHome(t)
  await mkdir(join(h1, '.claude/skills/tdd'), { recursive: true })
  await writeFile(join(h1, '.claude/skills/tdd/SKILL.md'), 'personal tdd\n')
  const s1 = createSetup({ packageRoot: pkg, home: h1, platform: 'darwin', env: cleanEnv(h1, sysPath) })
  const preview1 = await s1.handle({ action: 'check' })
  assert.equal(preview1.setup.state, 'missing')
  assert.deepEqual(preview1.setup.kept, [join(h1, '.claude/skills/tdd')])
  const inst1 = await s1.handle({ action: 'install', previewId: preview1.setup.previewId })
  assert.equal(inst1.ok, true)
  assert.equal(inst1.setup.state, 'ready')
  assert.equal(inst1.setup.installedVersion, (await readFile(join(pkg, 'ass3m/VERSION'), 'utf8')).trim())
  // Simulate an older copy install without VERSION file and an older script.
  await rm(join(h1, '.orca/ass3m/runtime/VERSION'))
  const upd1 = await s1.handle({ action: 'check' })
  assert.equal(upd1.setup.state, 'update')
  assert.equal(upd1.setup.installedVersion, null)

  // 2. Linked install (live and dead checkout).
  const h2 = await makeTempHome(t)
  const linkedCo = await exportPackage(t, 'linked-co-s2')
  await execFileAsync('/bin/zsh', [join(linkedCo, 'install.sh')], { env: cleanEnv(h2, sysPath) })
  const s2 = createSetup({ packageRoot: pkg, home: h2, platform: 'darwin', env: cleanEnv(h2, sysPath) })
  const linkedRes = await s2.handle({ action: 'check' })
  assert.equal(linkedRes.setup.state, 'linked')
  assert.equal(linkedRes.setup.deadLinks.length, 0)
  assert.ok(linkedRes.setup.checkout.includes('linked-co-s2'))
  await rm(linkedCo, { recursive: true, force: true })
  const deadRes = await s2.handle({ action: 'check' })
  assert.equal(deadRes.setup.state, 'linked')
  assert.ok(deadRes.setup.deadLinks.length > 0)

  // 3. Interrupted terminal commands use the package only when safe to resume there.
  const h3 = await makeTempHome(t)
  await mkdir(join(h3, '.ass3m-install/tmp1'), { recursive: true })
  const pendingBase = { name: '.agents/ass3m', run: '20261225120000-' + 'a'.repeat(32), work: 'tmp1', before: null, after: [1, 2, 'b'.repeat(64)] }
  await writeFile(join(h3, '.ass3m-install/state.json'), JSON.stringify({
    version: 4, owned: {}, backups: {}, restored: {}, pending: { ...pendingBase, args: [] }
  }))
  const s3 = createSetup({ packageRoot: pkg, home: h3, platform: 'darwin', env: cleanEnv(h3, sysPath) })
  const intLink = await s3.handle({ action: 'check' })
  assert.equal(intLink.setup.state, 'interrupted-terminal')
  assert.equal(intLink.setup.fromCheckout, true)
  assert.equal(intLink.setup.resumeCommand, './install.sh')
  assert.equal(intLink.setup.resumeCommand.includes(pkg), false)

  const backupId = '20261225120002-' + 'b'.repeat(32)
  for (const args of [['--copy'], ['--uninstall'], ['--restore', backupId], ['--replace-instructions', '--copy']]) {
    await writeFile(join(h3, '.ass3m-install/state.json'), JSON.stringify({
      version: 4, owned: {}, backups: {}, restored: {}, pending: { ...pendingBase, args }
    }))
    const { setup } = await s3.handle({ action: 'check' })
    assert.equal(setup.state, 'interrupted-terminal')
    assert.equal(setup.fromCheckout, false, args.join(' '))
    assert.equal(setup.resumeCommand, `'${pkg}/install.sh' ${args.join(' ')}`)
  }

  // 4. A guide conflict stays blocked, with or without the installed command.
  await writeFile(join(h1, '.agents/ass3m/lead.md'), 'user guide\n')
  for (const installed of [true, false]) {
    if (!installed) await rm(join(h1, '.local/bin/ass3m'))
    const { setup } = await s1.handle({ action: 'check' })
    assert.equal(setup.state, 'blocked')
    assert.equal(setup.installed, installed)
    assert.match(setup.error, /\.agents\/ass3m/)
  }

  // 5. Non-macOS platform returns unsupported.
  const sLinux = createSetup({ packageRoot: pkg, home: h1, platform: 'linux', env: cleanEnv(h1, sysPath) })
  const linuxRes = await sLinux.handle({ action: 'check' })
  assert.equal(linuxRes.setup.state, 'unsupported')
})

test('S2: New remains available for installed copies when Setup is blocked or tools are missing', async t => {
  const pkg = await exportPackage(t, 'pkg-s2-view')
  await writeFile(join(pkg, 'package.json'), '{"type":"module"}')
  const { isSetupBlocking } = await import(pathToFileURL(join(pkg, 'plugins/ass3m-tracker/setup-page.js')))
  for (const state of ['blocked', 'tools-missing']) {
    assert.equal(isSetupBlocking({ state, installed: false }), true, state)
    assert.equal(isSetupBlocking({ state, installed: true }), false, state)
  }
})

test('S3: check never writes; invalid and stale input are refused; New and Setup share the worker lock', async t => {
  const { createSetup } = await import('../plugins/ass3m-tracker/setup.mjs')
  const { default: activate, deactivate } = await import('../plugins/ass3m-tracker/worker.mjs')
  const pkg1 = await exportPackage(t, 'pkg-s3-a')
  const pkg2 = await exportPackage(t, 'pkg-s3-b')
  const home = await makeTempHome(t)
  const sysPath = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']
  const setup1 = createSetup({ packageRoot: pkg1, home, platform: 'darwin', env: cleanEnv(home, sysPath) })

  // check never writes.
  const p1 = await setup1.handle({ action: 'check' })
  assert.equal(p1.setup.state, 'missing')
  assert.deepEqual(await readdir(home), [])

  // Unknown input refused.
  assert.equal((await setup1.handle({ action: 'bogus' })).ok, false)
  assert.equal((await setup1.handle({ action: 'install', previewId: p1.setup.previewId, extra: 1 })).ok, false)
  assert.equal((await setup1.handle({ action: 'remove', previewId: p1.setup.previewId })).ok, false)

  // Stale preview ID after HOME changes (same version).
  await mkdir(join(home, '.claude/skills/tdd'), { recursive: true })
  await writeFile(join(home, '.claude/skills/tdd/SKILL.md'), 'changed home\n')
  const staleHome = await setup1.handle({ action: 'install', previewId: p1.setup.previewId })
  assert.equal(staleHome.ok, false)
  assert.equal(staleHome.stale, true)
  assert.ok(staleHome.setup.previewId !== p1.setup.previewId)

  // Stale preview ID after package path changes (same version).
  const p2 = await setup1.handle({ action: 'check' })
  const setup2 = createSetup({ packageRoot: pkg2, home, platform: 'darwin', env: cleanEnv(home, sysPath) })
  const stalePkg = await setup2.handle({ action: 'install', previewId: p2.setup.previewId })
  assert.equal(stalePkg.ok, false)
  assert.equal(stalePkg.stale, true)

  // Hold New at the host boundary through the real worker's handlers.
  const repo = await makeTempHome(t, 's3-repo-')
  execFileSync('git', ['init', '-q', '-b', 'main', repo])
  execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init', '--allow-empty'])
  const storage = new Map()
  const handlers = new Map()
  const projects = { projects: [{ id: 'p1', name: 'r', kind: 'git', hostId: 'local', path: repo }] }
  let holdProjects
  const orca = {
    host: {
      call: async (method, params) => {
        if (method === 'project.list') return holdProjects || projects
        if (method === 'workspace.list') return { workspaces: [], truncated: false }
        if (method === 'storage.get') return { value: storage.get(params.key) ?? null }
        if (method === 'storage.set') { storage.set(params.key, params.value); return { ok: true } }
        if (method === 'storage.delete') { storage.delete(params.key); return { ok: true } }
        return {}
      }
    },
    panels: { handle: (name, fn) => handlers.set(name, fn), post() {} },
    commands: { register() {} },
    events: { on() {} },
    log() {}
  }
  const spawnEnoent = async () => {
    throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT', syscall: 'spawn ass3m' })
  }
  const previousEnv = process.env
  process.env = cleanEnv(home, sysPath)
  t.after(() => {
    deactivate()
    process.env = previousEnv
  })
  await activate(orca, async () => {}, spawnEnoent)
  const newAction = handlers.get('tracker.action')
  const setupAction = handlers.get('tracker.setup')
  const newInput = { kind: 'new', projectId: 'p1', name: 'AND-99-test', base: '' }
  const { setup: beforeInstall } = await setupAction({ action: 'check' })
  const installInput = { action: 'install', previewId: beforeInstall.previewId }
  let releaseProjects
  holdProjects = new Promise(resolve => { releaseProjects = resolve })
  const pendingNew = newAction(newInput)
  let busySetup
  try {
    busySetup = await setupAction(installInput)
  } finally {
    holdProjects = null
    releaseProjects(projects)
  }
  const missingRes = await pendingNew
  assert.equal(busySetup.ok, false)
  assert.match(busySetup.message, /already in progress/i)
  assert.equal(missingRes.ok, false)
  assert.equal(missingRes.missingRuntime, true)

  // Hold Setup while it checks a preview, including on platforms where it cannot install.
  const pendingInstall = setupAction({ ...installInput, previewId: 'stale' })
  const busyNew = await newAction(newInput)
  const staleInstall = await pendingInstall
  assert.equal(busyNew.ok, false)
  assert.match(busyNew.message, /already in progress/i)
  assert.equal(staleInstall.stale, true)

  // With the command installed, ENOENT represents a missing cwd/project folder instead.
  await mkdir(join(home, '.local/bin'), { recursive: true })
  await makeToolBin(join(home, '.local/bin'), 'ass3m', '#!/bin/zsh\nexit 0\n')
  const cwdMissingRes = await newAction({ ...newInput, name: 'AND-98-test' })
  assert.equal(cwdMissingRes.ok, false)
  assert.equal(cwdMissingRes.missingRuntime, undefined)
})

test('S4: from an exported package in a path with spaces, check, install, then ass3m new with a stub orca', async t => {
  const { createSetup } = await import('../plugins/ass3m-tracker/setup.mjs')
  const pkg = await exportPackage(t, 'Orca Plugins With Spaces')
  const home = await makeTempHome(t, 'ass3m home ')
  const repo = await makeTempHome(t, 'ass3m-repo-')
  const wt = join(repo, '.worktree-first')
  execFileSync('git', ['init', '-q', '-b', 'main', repo])
  execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init', '--allow-empty'])
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '-b', 'first', wt])
  const stubBin = await makeTempHome(t, 'stub-orca-')
  const orcaLog = join(stubBin, 'orca.log')
  await makeToolBin(stubBin, 'orca', `#!/bin/sh
echo "$@" >> ${JSON.stringify(orcaLog)}
if [ "$1" = worktree ] && [ "$2" = create ]; then
  printf '{"ok":true,"result":{"worktree":{"path":%s}}}\n' ${JSON.stringify(JSON.stringify(wt))}
elif [ "$1" = terminal ] && [ "$2" = create ]; then
  printf '{"ok":true,"result":{"handle":"term-lead"}}\n'
elif [ "$1" = terminal ] && [ "$2" = split ]; then
  printf '{"ok":true,"result":{"handle":"term-builder"}}\n'
elif [ "$1" = plugin ] && [ "$2" = list ]; then
  printf '{"ok":true,"result":{"plugins":[{"pluginKey":"andiez02dev.ass3m","status":"running","needsReconsent":false}]}}\n'
else
  printf '{"ok":true}\n'
fi
`)
  const env = cleanEnv(home, [join(home, '.local/bin'), stubBin, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'])
  const setup = createSetup({ packageRoot: pkg, home, platform: 'darwin', env })
  const pre = await setup.handle({ action: 'check' })
  assert.equal(pre.setup.state, 'missing')
  const inst = await setup.handle({ action: 'install', previewId: pre.setup.previewId })
  assert.equal(inst.ok, true, inst.message)
  assert.equal(inst.setup.state, 'ready')
  assert.deepEqual(inst.missingRoles, [])
  const { stdout } = await execFileAsync(join(home, '.local/bin/ass3m'), ['new', 'first', '-r', repo], { cwd: repo, env })
  assert.match(stdout, /tracker=plugin/)
  const logged = await readFile(orcaLog, 'utf8')
  assert.ok(logged.includes('--append-system-prompt-file') && logged.includes('.agents/ass3m/lead.md'), logged)
})

test('S5: timed-out install leads to Resume setup; timed-out Remove leads to Finish removing', async t => {
  const { createSetup } = await import('../plugins/ass3m-tracker/setup.mjs')
  const pkg = await exportPackage(t, 'pkg-s5')
  const home = await makeTempHome(t)
  const sysPath = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']

  // Pause the installer after it saves a pending entry, within the process the worker times out.
  const scriptPath = join(pkg, 'install.sh')
  const original = await readFile(scriptPath, 'utf8')
  const point = "        finish(state['pending'])\n    if action"
  assert.equal(original.split(point).length, 2)
  await writeFile(scriptPath, original.replace(point,
    "        if name == os.environ.get('SLOW_ENTRY'):\n            import time\n            time.sleep(30)\n" + point))
  const makeSetup = (entry) => createSetup({
    packageRoot: pkg, home, platform: 'darwin',
    env: cleanEnv(home, sysPath, entry ? { SLOW_ENTRY: entry } : {}),
    timeoutMs: 2500
  })
  const setup = makeSetup()
  const slowInstall = makeSetup('.agents/ass3m')
  const beforeInstall = await slowInstall.check()
  const stoppedInstall = await slowInstall.handle({ action: 'install', previewId: beforeInstall.previewId })
  assert.equal(stoppedInstall.ok, false)
  assert.equal(stoppedInstall.setup.state, 'interrupted-install')
  const resumed = await setup.handle({ action: 'resume', previewId: stoppedInstall.setup.previewId })
  assert.equal(resumed.ok, true, resumed.message)
  assert.equal(resumed.setup.state, 'ready')

  const slowRemove = makeSetup('.orca/ass3m/runtime')
  const beforeRemove = await slowRemove.check()
  const stoppedRemove = await slowRemove.handle({ action: 'remove', previewId: beforeRemove.previewId, confirmed: true })
  assert.equal(stoppedRemove.ok, false)
  assert.equal(stoppedRemove.removed, false)
  assert.equal(stoppedRemove.setup.state, 'interrupted-remove')
  await assert.rejects(lstat(join(home, '.local/bin/ass3m')), { code: 'ENOENT' })
  const finished = await setup.handle({ action: 'remove', previewId: stoppedRemove.setup.previewId, confirmed: true })
  assert.equal(finished.ok, true, finished.message)
  assert.equal(finished.setup.state, 'missing')
  assert.equal(stoppedInstall.message, 'Setup stopped before it finished.')
  assert.equal(stoppedRemove.message, 'Remove stopped before it finished.')
})

test('S6: Remove saves custom models.conf, reports kept edited skill, handles backup failure, and role check ignores worker git config', async t => {
  const { createSetup } = await import('../plugins/ass3m-tracker/setup.mjs')
  const pkg = await exportPackage(t, 'pkg-s6')
  const sysPath = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']

  // 1. Role check ignores a git config override in the worker's folder (packageRoot).
  const hRole = await makeTempHome(t)
  execFileSync('git', ['init', '-q', '-b', 'main', pkg])
  execFileSync('git', ['-C', pkg, 'config', '--local', 'ass3m.tester', 'claude/local-override/high'])
  const sRole = createSetup({ packageRoot: pkg, home: hRole, platform: 'darwin', env: cleanEnv(hRole, sysPath) })
  const preRole = await sRole.handle({ action: 'check' })
  await sRole.handle({ action: 'install', previewId: preRole.setup.previewId })
  // Remove TESTER_* from live models.conf and trigger an update so post-install role check runs.
  const liveModels = (await readFile(join(hRole, '.orca/ass3m/models.conf'), 'utf8'))
    .split('\n').filter(line => !line.startsWith('TESTER_')).join('\n')
  await writeFile(join(hRole, '.orca/ass3m/models.conf'), liveModels)
  await writeFile(join(pkg, 'ass3m/track.sh'), (await readFile(join(pkg, 'ass3m/track.sh'), 'utf8')) + '\n# bump\n')
  const preUpd = await sRole.handle({ action: 'check' })
  assert.equal(preUpd.setup.state, 'update')
  const updRes = await sRole.handle({ action: 'install', previewId: preUpd.setup.previewId })
  assert.equal(updRes.ok, true)
  assert.ok(updRes.missingRoles.some(r => r.role === 'tester' && r.lines.some(l => l.startsWith('TESTER_AGENT='))), updRes.missingRoles)

  // 2. Remove with custom models.conf + edited skill -> saves models.conf, lists kept skill.
  const hRem = await makeTempHome(t)
  const sRem = createSetup({ packageRoot: pkg, home: hRem, platform: 'darwin', env: cleanEnv(hRem, sysPath) })
  const pRem = await sRem.handle({ action: 'check' })
  await sRem.handle({ action: 'install', previewId: pRem.setup.previewId })
  await writeFile(join(hRem, '.orca/ass3m/models.conf'), (await readFile(join(hRem, '.orca/ass3m/models.conf'), 'utf8')) + '\n# custom s6\n')
  await writeFile(join(hRem, '.agents/skills/tdd/SKILL.md'), 'edited tdd skill\n')
  await rm(join(hRem, '.claude/skills/tdd'), { recursive: true })
  const readyRem = await sRem.handle({ action: 'check' })
  const remRes = await sRem.handle({ action: 'remove', previewId: readyRem.setup.previewId, confirmed: true })
  assert.equal(remRes.removed, true)
  assert.ok(remRes.savedModelsPath && (await readFile(remRes.savedModelsPath, 'utf8')).includes('# custom s6'))
  assert.deepEqual(remRes.keptFiles, [join(hRem, '.agents/skills/tdd')])

  // 3. When saving models.conf fails (read-only backups dir), Remove says nothing was removed.
  const hFail = await makeTempHome(t)
  const sFail = createSetup({ packageRoot: pkg, home: hFail, platform: 'darwin', env: cleanEnv(hFail, sysPath) })
  const pFail = await sFail.handle({ action: 'check' })
  await sFail.handle({ action: 'install', previewId: pFail.setup.previewId })
  await writeFile(join(hFail, '.orca/ass3m/models.conf'), '# custom fail\n')
  await mkdir(join(hFail, '.ass3m-backups'), { mode: 0o500 })
  try {
    const readyFail = await sFail.handle({ action: 'check' })
    const failRes = await sFail.handle({ action: 'remove', previewId: readyFail.setup.previewId, confirmed: true })
    assert.equal(failRes.ok, false, JSON.stringify(failRes))
    assert.equal(failRes.removed, false, JSON.stringify(failRes))
    assert.match(failRes.message, /nothing was removed/i)
  } finally {
    await chmod(join(hFail, '.ass3m-backups'), 0o700)
  }
})

test('S7: Setup and Remove recover between installer entries', async t => {
  const { createSetup } = await import('../plugins/ass3m-tracker/setup.mjs')
  const pkg = await exportPackage(t, 'pkg-s7')
  const script = join(pkg, 'install.sh')
  const sysPath = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']
  const original = await readFile(script, 'utf8')
  const point = "        finish(state['pending'])\n    if action"
  assert.equal(original.split(point).length, 2)
  await writeFile(script, original.replace(point,
    "        finish(state['pending'])\n        if name == os.environ.get('STOP_AFTER'):\n            import time\n            time.sleep(30)\n    if action"))

  const makeSetup = (home, entry) => createSetup({
    packageRoot: pkg, home, platform: 'darwin',
    env: cleanEnv(home, sysPath, entry ? { STOP_AFTER: entry } : {}),
    ...(entry && { timeoutMs: 4000 })
  })
  const act = async (setup, action) => setup.handle({
    action, previewId: (await setup.check()).previewId, ...(action === 'remove' && { confirmed: true })
  })
  const receipt = async home => JSON.parse(await readFile(join(home, '.ass3m-install/state.json'), 'utf8'))
  const assertPartial = (preview, partial) => {
    assert.equal(preview.state, 'missing')
    assert.equal(preview.partial, partial)
  }

  await t.test('a stopped first install can be removed', async t => {
    const home = await makeTempHome(t)
    const setup = makeSetup(home)
    const stopped = await act(makeSetup(home, '.orca/ass3m/runtime'), 'install')
    assert.equal(stopped.ok, false)
    assert.equal((await receipt(home)).pending, null)
    assert.ok((await lstat(join(home, '.orca/ass3m/runtime'))).isDirectory())
    await assert.rejects(lstat(join(home, '.local/bin/ass3m')), { code: 'ENOENT' })
    assertPartial(stopped.setup, true)
    const removed = await act(setup, 'remove')
    assert.equal(removed.ok, true, removed.message)
    assertPartial(removed.setup, false)
  })

  for (const retry of ['remove', 'install']) {
    await t.test(`a stopped Remove can finish with ${retry}`, async t => {
      const home = await makeTempHome(t)
      const setup = makeSetup(home)
      const installed = await act(setup, 'install')
      assert.equal(installed.setup.state, 'ready', installed.message)
      const skill = join(home, '.claude/skills/tdd/SKILL.md')
      await writeFile(skill, 'personal tdd\n')
      const stopped = await act(makeSetup(home, '.local/bin/ass3m'), 'remove')
      assert.equal(stopped.ok, false)
      assert.equal(stopped.removed, false)
      assert.equal(stopped.message, 'Remove stopped before it finished.')
      assert.equal((await receipt(home)).pending, null)
      await assert.rejects(lstat(join(home, '.local/bin/ass3m')), { code: 'ENOENT' })
      assert.ok((await lstat(join(home, '.orca/ass3m/runtime'))).isDirectory())
      assertPartial(stopped.setup, true)

      const result = await act(setup, retry)
      assert.equal(result.ok, true, result.message)
      assert.equal(await readFile(skill, 'utf8'), 'personal tdd\n')
      if (retry === 'install') {
        assert.equal(result.setup.state, 'ready')
      } else {
        assert.equal(result.removed, true)
        assertPartial(result.setup, false)
        await assert.rejects(lstat(join(home, '.orca/ass3m/runtime')), { code: 'ENOENT' })
      }
    })
  }

  await t.test('only a runtime with changed model settings remains', async t => {
    const home = await makeTempHome(t)
    const setup = makeSetup(home)
    const installed = await act(setup, 'install')
    assert.equal(installed.setup.state, 'ready', installed.message)
    for (const name of Object.keys((await receipt(home)).owned)) {
      if (name !== '.orca/ass3m/runtime') await rm(join(home, name), { recursive: true })
    }
    const settings = '# personal model settings\n'
    await writeFile(join(home, '.orca/ass3m/models.conf'), settings)
    assertPartial(await setup.check(), true)
    const removed = await act(setup, 'remove')
    assert.equal(removed.ok, true, removed.message)
    assert.equal(await readFile(removed.savedModelsPath, 'utf8'), settings)
    assertPartial(removed.setup, false)
  })

  await t.test('a kept runtime from another version says how to remove it', async t => {
    const home = await makeTempHome(t)
    const setup = makeSetup(home)
    await act(setup, 'install')
    const runtime = join(home, '.orca/ass3m/runtime')
    await writeFile(join(runtime, 'models.conf'), '# personal model settings\n')
    await writeFile(join(runtime, 'track.sh'), '# another version\n')
    await rm(join(home, '.local/bin/ass3m'))
    assertPartial(await setup.check(), true)
    const kept = await act(setup, 'remove')
    assert.equal(kept.ok, true, kept.message)
    assert.deepEqual(kept.keptFiles, [runtime])
    assert.equal(kept.updateBeforeRemove, true)
    assertPartial(kept.setup, false)
    assert.equal((await act(setup, 'install')).setup.state, 'ready')
    assert.equal((await act(setup, 'remove')).updateBeforeRemove, false)
    await assert.rejects(lstat(runtime), { code: 'ENOENT' })
  })

  await t.test('a clean home has no partial Remove', async t => {
    const home = await makeTempHome(t)
    assertPartial(await makeSetup(home).check(), false)
    assert.deepEqual(await readdir(home), [])
  })

  await t.test('terminal instructions are kept without a partial Remove', async t => {
    const home = await makeTempHome(t)
    await execFileAsync('/bin/zsh', [script, '--copy'], { cwd: home, env: cleanEnv(home, sysPath) })
    const removed = await act(makeSetup(home), 'remove')
    assert.equal(removed.ok, true, removed.message)
    assertPartial(removed.setup, false)
    assert.ok((await lstat(join(home, '.agents/AGENTS.md'))).isFile())
  })

  await t.test('a runtime protected by personal instructions is kept without a partial Remove', async t => {
    const home = await makeTempHome(t)
    const setup = makeSetup(home)
    const installed = await act(setup, 'install')
    assert.equal(installed.setup.state, 'ready', installed.message)
    const version = join(home, '.orca/ass3m/runtime/VERSION')
    const instructions = join(home, '.claude/CLAUDE.md')
    await symlink(version, instructions)
    await rm(join(home, '.local/bin/ass3m'))
    assertPartial(await setup.check(), true)
    const removed = await act(setup, 'remove')
    assert.equal(removed.ok, true, removed.message)
    assertPartial(removed.setup, false)
    assert.equal(removed.updateBeforeRemove, false)
    assert.equal(await readFile(instructions, 'utf8'), await readFile(version, 'utf8'))
  })
})

class PageNode {
  constructor(tag) { this.tag = tag; this.childNodes = []; this.dataset = {}; this.attributes = {}; this.listeners = {} }
  append(...nodes) { this.childNodes.push(...nodes) }
  prepend(...nodes) { this.childNodes.unshift(...nodes) }
  replaceChildren(...nodes) { this.childNodes = nodes }
  setAttribute(name, value) { this.attributes[name] = String(value) }
  getAttribute(name) { return this.attributes[name] ?? null }
  removeAttribute(name) { delete this.attributes[name] }
  addEventListener(type, listener) { this.listeners[type] = listener }
  contains() { return false }
  querySelector() { return null }
  querySelectorAll() { return [] }
  get textContent() { return this.childNodes.map(node => node.textContent ?? String(node)).join('') }
  set textContent(value) { this.childNodes = [String(value)] }
  get buttons() { return this.childNodes.flatMap(node => node.tag === 'button' ? [node] : node.buttons ?? []) }
}

test('S8: the Setup page offers Finish removing only for a partial copy and keeps the saved settings path', async t => {
  const pkg = await exportPackage(t, 'pkg-s8')
  await writeFile(join(pkg, 'package.json'), '{"type":"module"}')
  const nodes = new Map()
  const card = { packageVersion: '0.0.0', tools: [], changes: [], kept: [] }
  const partial = { ...card, state: 'missing', partial: true, previewId: 'partial-1' }
  const saved = '/demo/.ass3m-backups/run/models.conf'
  const requests = []
  const replies = [
    { ok: true, setup: { ...card, state: 'tools-missing', installed: false, blockedTools: true, previewId: 'tools' } },
    { ok: true, setup: partial },
    { ok: false, removed: false, savedModelsPath: saved, keptFiles: [], message: 'Remove stopped before it finished.', setup: { ...partial, previewId: 'partial-2' } },
    { ok: true, removed: true, savedModelsPath: null, keptFiles: ['/demo/.orca/ass3m'], updateBeforeRemove: true, message: 'Removed. Some files were kept.', setup: { ...card, state: 'missing', partial: false, previewId: 'clean' } }
  ]
  const globals = {
    HTMLInputElement: class {},
    document: {
      activeElement: null,
      createElement: tag => new PageNode(tag),
      createElementNS: (_, tag) => new PageNode(tag),
      createDocumentFragment: () => new PageNode('fragment'),
      querySelector: id => nodes.get(id) ?? nodes.set(id, new PageNode(id)).get(id)
    },
    orca: {
      document: { get: async () => {} },
      plugin: {
        on() {},
        async request(method, input) {
          if (method === 'tracker.get') return { rows: [] }
          requests.push(input)
          return replies.shift()
        }
      }
    }
  }
  for (const [name, value] of Object.entries(globals)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { value, configurable: true })
    t.after(() => before ? Object.defineProperty(globalThis, name, before) : delete globalThis[name])
  }
  const page = () => nodes.get('#tracker')
  const labels = () => page().buttons.map(node => node.textContent).filter(label => /Set up|removing|Check/.test(label))
  const press = async label => {
    page().buttons.find(node => node.textContent === label).listeners.click()
    await new Promise(done => setImmediate(done))
  }

  await import(pathToFileURL(join(pkg, 'plugins/ass3m-tracker/view.js')))
  await new Promise(done => setImmediate(done))
  assert.deepEqual(labels(), ['Set up ASS3M', 'Check again'])
  assert.equal(page().buttons.find(node => node.textContent === 'Set up ASS3M').disabled, true)
  assert.doesNotMatch(page().textContent, /stopped before it finished/)

  await press('Check again')
  assert.deepEqual(labels(), ['Set up ASS3M', 'Finish removing', 'Check again'])
  assert.match(page().textContent, /An earlier Setup or Remove stopped before it finished/)
  assert.match(page().textContent, /Choose Set up ASS3M or Finish removing\./)

  await press('Finish removing')
  assert.deepEqual(requests.at(-1), { action: 'remove', previewId: 'partial-1', confirmed: true })
  assert.ok(page().textContent.includes(saved))
  assert.deepEqual(labels(), ['Set up ASS3M', 'Finish removing', 'Check again'])

  await press('Finish removing')
  assert.deepEqual(requests.at(-1), { action: 'remove', previewId: 'partial-2', confirmed: true })
  assert.ok(page().textContent.includes(saved))
  assert.match(page().textContent, /To remove it too, press Set up ASS3M, then Remove\./)
  assert.deepEqual(labels(), ['Set up ASS3M', 'Check again'])
  assert.match(page().textContent, /Nothing changes until you press Set up ASS3M\./)
})

test('Legacy installs stay read-only and direct Setup users to terminal migration', async t => {
  const { createSetup } = await import('../plugins/ass3m-tracker/setup.mjs')
  const home = await makeTempHome(t)
  const setup = createSetup({ home, platform: 'darwin', env: cleanEnv(home, ['/usr/bin', '/bin']) })
  const before = await setup.check()
  await mkdir(join(home, '.mergecraft-install'))
  const legacy = await setup.check()
  assert.equal(legacy.state, 'legacy')
  assert.match(legacy.message, /\.mergecraft-install\/state\.json/)
  assert.doesNotMatch(legacy.message, /--migrate/)
  assert.equal((await setup.handle({ action: 'install', previewId: before.previewId })).stale, true)
  for (const action of ['install', 'resume', 'remove']) {
    assert.equal((await setup.handle({ action, previewId: legacy.previewId,
      ...(action === 'remove' && { confirmed: true }) })).ok, false)
  }
  assert.deepEqual(await readdir(home), ['.mergecraft-install'])
  const path = join(home, '.mergecraft-install/state.json')
  const removed = { version: 3, owned: {}, restored: {}, backups: {}, pending: null }
  for (const change of [{ pending: { args: ['--uninstall'] } }, { owned: { unknown: [] } }, { version: 4 }]) {
    await writeFile(path, JSON.stringify({ ...removed, ...change }))
    assert.equal((await setup.check()).state, 'legacy')
  }
  await writeFile(path, JSON.stringify(removed))
  const preview = await setup.check()
  assert.equal(preview.state, 'missing')
  const installed = await setup.handle({ action: 'install', previewId: preview.previewId })
  assert.equal(installed.setup.state, 'ready')
  assert.equal(await readFile(path, 'utf8'), JSON.stringify(removed))
})

test('Setup verifies migration records without rounding large inode numbers', async t => {
  const { createHash } = await import('node:crypto')
  const { createSetup } = await import('../plugins/ass3m-tracker/setup.mjs')
  const home = await makeTempHome(t)
  const setup = createSetup({ home, platform: 'darwin', env: cleanEnv(home, ['/usr/bin', '/bin']) })
  const file = join(home, '.ass3m-install/migration.intent')
  await mkdir(dirname(file))
  const payload = '{"id":"20260101120000-0123456789abcdef0123456789abcdef","index":0,"parents":{".":[1,9007199254740993]},"phase":"forward","source":"/fixed"}'
  const digest = createHash('sha256').update(payload).digest('hex')
  const raw = `{"checksum":"${digest}",${payload.slice(1)}`
  await writeFile(file, raw)
  assert.match((await setup.check()).message, /--migrate/)
  await writeFile(file, raw.replace('9007199254740993', '9007199254740992'))
  assert.match((await setup.check()).message, /damaged/i)
})

if (process.env.ASS3M_TEST_V070) {
  test('v0.7.0 Setup Remove preserves personal entries through native Setup and rollback history', async t => {
    const release = process.env.ASS3M_TEST_V070
    const legacy = await import(pathToFileURL(join(release, 'plugins/mergecraft-tracker/setup.mjs')))
    const { createSetup } = await import('../plugins/ass3m-tracker/setup.mjs')
    const { migrationNotice } = await import('../ass3m/ui/config.mjs')
    for (const [terminal, rollback, edit] of [[true, false, false], [false, true, false], [true, true, true]]) {
      const home = await makeTempHome(t)
      const env = cleanEnv(home, ['/usr/bin', '/bin'])
      const opts = { home, platform: 'darwin', env }
      const old = legacy.createSetup(opts)
      const current = createSetup(opts)
      async function apply(setup, action) {
        const { previewId } = await setup.check()
        const result = await setup.handle({ action, previewId, ...(action === 'remove' && { confirmed: true }) })
        assert.equal(result.ok, true, result.message)
      }
      if (terminal) await execFileAsync(join(release, 'install.sh'), ['--copy'], { env })
      else await apply(old, 'install')
      assert.match((await current.check()).message, /--migrate/)
      if (rollback) {
        const file = join(REPO_ROOT, 'install.sh')
        const { stdout } = await execFileAsync(file, ['--migrate'], { env })
        await execFileAsync(file, ['--rollback-migration', stdout.split(' ')[1]], { env })
      }
      const skill = join(home, '.claude/skills/tdd/SKILL.md')
      if (edit) await writeFile(skill, 'my edit')
      await apply(old, 'remove')
      const path = join(home, '.mergecraft-install/state.json')
      const before = await readFile(path, 'utf8')
      const journal = join(home, '.ass3m-install/migration.json')
      const history = rollback && await readFile(journal, 'utf8')
      const common = join(home, '.agents/AGENTS.md')
      if (terminal) {
        await writeFile(common + '.new', 'personal')
        await rename(common + '.new', common)
      }
      assert.equal(await migrationNotice(home), null)
      assert.equal((await current.check()).state, 'missing')
      await apply(current, 'install')
      if (terminal) {
        await writeFile(common, 'in place')
        await rm(join(home, '.codex/AGENTS.md'))
        await writeFile(common + '.new', 'updated')
        await rename(common + '.new', common)
      }
      if (edit) await symlink(join(home, 'my-note'), join(dirname(skill), 'note'))
      assert.equal(await migrationNotice(home), null)
      assert.equal((await current.check()).state, 'ready')
      assert.equal(await readFile(path, 'utf8'), before)
      if (rollback) assert.equal(await readFile(journal, 'utf8'), history)
      if (edit) assert.equal(await readFile(skill, 'utf8'), 'my edit')
      const native = JSON.parse(await readFile(join(home, '.ass3m-install/state.json'), 'utf8'))
      for (const name of Object.keys(JSON.parse(before).owned)) assert.equal(native.owned[name], undefined)
      if (terminal && !edit) {
        await execFileAsync(join(REPO_ROOT, 'install.sh'), ['--copy', '--replace-instructions'], { env })
        assert.equal((await current.check()).state, 'ready')
        assert.equal(await migrationNotice(home), null)
        assert.equal(await readFile(common, 'utf8'), await readFile(join(REPO_ROOT, 'agents/AGENTS.md'), 'utf8'))
      }
      await apply(current, 'remove')
      if (terminal && edit) assert.equal(await readFile(common, 'utf8'), 'updated')
      if (edit) assert.equal(await readFile(skill, 'utf8'), 'my edit')
    }
  })
}
