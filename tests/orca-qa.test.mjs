import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { lstat, mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import test from 'node:test'

const exec = promisify(execFile)
const cli = fileURLToPath(new URL('./orca-qa/qa.zsh', import.meta.url))
const hash = 'a'.repeat(64)

async function fixture(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'ass3m-qa-test-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const env = { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, GIT_CONFIG_NOSYSTEM: '1' }
  const git = (...args) => exec('git', args, { cwd: dir, env })
  await git('init', '-q')
  await git('config', 'user.name', 'Fixture')
  await git('config', 'user.email', 'fixture@example.invalid')
  await git('commit', '--allow-empty', '-qm', 'Fixture')
  await mkdir(join(dir, '.flow/test/evidence'), { recursive: true })
  await git('config', 'core.excludesFile', '/dev/null')
  await writeFile(join(dir, '.git/info/exclude'), '.flow/\n')
  const sha = (await git('rev-parse', 'HEAD')).stdout.trim()
  const call = (...args) => exec('zsh', ['-f', '-c', `
    source "$1"; shift
    desktop_preflight() { return 0; }
    live_record() { return 42; }
    qa_main "$@"
  `, 'qa-test', cli, ...args], { cwd: dir, env, timeout: 10000 })
  return { dir, call, sha }
}

async function readyFixture(dir, sha) {
  const evidence = join(dir, '.flow/test/evidence/trial')
  await mkdir(evidence)
  const files = {
    state: 'ready\n', 'owner.lock': '', 'case.lock': '', 'action.lock': '',
    'app-identity': '123 fake\n', 'runtime-id': 'fixture\n', deadlines: '999999999\n0\n', 'runner-sha': `${sha}\n`,
  }
  await Promise.all(Object.entries(files).map(([name, contents]) => writeFile(join(evidence, name), contents)))
  return evidence
}

test('S1: only one prepare acquires an ID and a later refusal leaves its evidence intact', async t => {
  const { call, dir, sha } = await fixture(t)
  const prepare = () => call('prepare', 'trial', '--candidate', sha, '--hash', hash)
  const results = await Promise.allSettled([prepare(), prepare()])
  const acquired = results.filter(({ reason }) => reason?.stdout === 'acquired trial\n')
  assert.equal(acquired.length, 1)
  assert.equal(acquired[0].reason.code, 42)
  const state = join(dir, '.flow/test/evidence/trial/state')
  const previous = await readFile(state, 'utf8')
  await assert.rejects(prepare(), error => error.code === 2 && !error.stdout)
  assert.equal(await readFile(state, 'utf8'), previous)
})

test('S1: report measures actual delivery from handoff and blocks an empty run', async t => {
  const { call, dir, sha } = await fixture(t)
  await readyFixture(dir, sha)
  await call('mark', 'trial', 'handoff', '--at', '2026-12-29T16:58:50+07:00')
  assert.match((await call('report', 'trial')).stdout, /elapsed so far/)
  await call('mark', 'trial', 'report-sent', '--at', '2026-12-29T17:12:12+07:00')
  const { stdout, stderr } = await call('report', 'trial')
  assert.equal(stderr, '')
  assert.match(stdout, /Total \(AND-38: 802 s\): 802 s/)
  assert.match(stdout, /Result: BLOCKED/)
})

test('S1: rejects invalid pins, missing approval, long limits and symlinked evidence', async t => {
  const { call, dir, sha } = await fixture(t)
  const evidence = await readyFixture(dir, sha)
  await symlink(evidence, join(evidence, '..', 'alias'))
  const folder = join(dir, '.flow/package')
  await mkdir(folder)
  await symlink(evidence, join(folder, 'escape'))
  for (const args of [
    ['prepare', 'new', '--candidate', sha, '--hash', 'bad'],
    ['prepare', 'new', '--candidate', sha.slice(0, 12), '--hash', hash],
    ['prepare', 'new', '--candidate', folder, '--hash', hash],
    ['start', 'trial'],
    ['start', 'trial', '--approval', 'fixture', '--total-max', '1501'],
    ['report', 'alias'],
  ]) {
    await assert.rejects(call(...args), error => error.code === 2 && !error.stdout)
  }
  await assert.rejects(lstat(join(evidence, '..', 'new')), { code: 'ENOENT' })
  await writeFile(join(evidence, 'selection'), 'isolation\n')
  await writeFile(join(evidence, 'isolation.result'), 'PASS\n\n')
  await writeFile(join(evidence, 'isolation.evidence'), 'fixture\n')
  await writeFile(join(evidence, 'live-matched'), '')
  await writeFile(join(evidence, 'state'), 'unresolved\n')
  const { stdout, stderr } = await call('report', 'trial')
  assert.equal(stderr, '')
  assert.ok(stdout.includes(`\`${join(evidence, 'isolation.evidence')}\``))
  assert.match(stdout, /Result: BLOCKED/)
})

test('S1: an acquired prepare keeps the original failure if cleanup cannot prove absence', async t => {
  const { dir, sha } = await fixture(t)
  const command = `
    source "$1"; shift
    desktop_preflight() { return 0; }
    live_record() { return 0; }
    mktemp() { command mktemp -d "$PWD/.flow/private.XXXXXX"; }
    root_identity() { print 'fixture-identity'; }
    verify_root() { [[ $root == "$PWD/.flow/private."?????? && -d $root && ! -L $root ]]; }
    fetch_orca() { return 74; }
    ps() { return 1; }
    qa_main "$@"
  `
  await assert.rejects(exec('zsh', ['-f', '-c', command, 'qa-test', cli, 'prepare', 'trial', '--candidate', sha, '--hash', hash],
    { cwd: dir }), error => error.code === 74 && error.stdout === 'acquired trial\n')
  const evidence = join(dir, '.flow/test/evidence/trial')
  assert.equal(await readFile(join(evidence, 'state'), 'utf8'), 'unresolved\n')
  const [root] = (await readFile(join(evidence, 'root'), 'utf8')).split('\n')
  assert.ok((await lstat(root)).isDirectory())
  assert.match(await readFile(join(evidence, 'cleanup.txt'), 'utf8'), /Unresolved preparation cleanup/)
})

test('S2: hidden upgrade records blocked setup and prerequisite without a retry', async t => {
  const { dir, sha } = await fixture(t)
  const evidence = await readyFixture(dir, sha)
  await assert.rejects(exec('zsh', ['-f', '-c', `
    source "$1"; shift
    desktop_preflight() { return 0; }
    read_root() { root=$PWD; }
    private_cli() { print '{"ok":true}'; }
    check_runtime() { return 0; }
    qa_main "$@"
  `, 'qa-test', cli, 'run', 'trial', 'upgrade'], { cwd: dir }), error => error.code === 3)
  assert.match(await readFile(join(evidence, 'setup.result'), 'utf8'), /^BLOCKED\n.*window/i)
  assert.match(await readFile(join(evidence, 'upgrade.result'), 'utf8'), /^BLOCKED\nneeds setup/)
})

test('S2: waits for Settings, sends one Off click and reads back the changed value', async t => {
  const { dir, sha } = await fixture(t)
  const evidence = await readyFixture(dir, sha)
  await writeFile(join(evidence, 'visible.time'), '1\n')
  const command = `
    source "$1"; shift
    desktop_preflight() { return 0; }
    read_root() { root=$PWD; }
    verify_root() { return 0; }
    process_match() { return 0; }
    private_cli() { print '{"ok":true,"result":{"app":{"running":true,"pid":123},"runtime":{"reachable":true,"state":"ready","appVersion":"1.4.324","runtimeId":"fixture"}}}'; }
    screen_cli() {
      local tree='App=com.stablyai.orca (pid 123)'
      case $1 in
        list-windows) print '{"ok":true,"result":{"app":{"pid":123},"windows":[{"id":7,"isMinimized":false,"isOffscreen":false}]}}' ;;
        get-app-state)
          if [[ -e $E/settings-hotkey.json && -s $E/settings-hotkey.json ]]; then
            if [[ -e $E/settings-rendered ]]; then
              tree+=$'\n1 radio group Update behavior\n2 radio button (settable) Off, Value: '
              if [[ -s $E/delivered ]]; then tree+=1; else tree+=0; fi
            else
              : > "$E/settings-rendered"
            fi
          fi
          jq -cn --arg txt "$tree" '{ok:true,result:{snapshot:{treeText:$txt}}}' ;;
        click)
          [[ $3 == 2 && -e $E/settings-rendered ]] || return 2
          print sent >> "$E/delivered"
          print '{"ok":true,"result":{"action":{"delivery":"background"}}}' ;;
        hotkey) print '{"ok":true,"result":{"action":{"delivery":"background"}}}' ;;
      esac
    }
    qa_main "$@"
  `
  await exec('zsh', ['-f', '-c', command, 'qa-test', cli, 'run', 'trial', 'isolation'], { cwd: dir, timeout: 10000 })
  assert.equal(await readFile(join(evidence, 'delivered'), 'utf8'), 'sent\n')
  assert.match(await readFile(join(evidence, 'updates-off.json'), 'utf8'), /Off, Value: 1/)
  assert.match(await readFile(join(evidence, 'isolation.result'), 'utf8'), /^PASS\n/)
  await assert.rejects(exec('zsh', ['-f', '-c', command, 'qa-test', cli, 'run', 'trial', 'isolation'], { cwd: dir }))
  assert.equal(await readFile(join(evidence, 'delivered'), 'utf8'), 'sent\n')
})

for (const outcome of [
  'rollback', 'baseline task AX replay', 'task view still loading', 'candidate retains legacy heading',
  'duplicate Setup', 'wrong hash', 'wrong source', 'wrong panel',
  'wrong HOME', 'shell outside service', 'profile not open', 'writable tab without PTY', 'worktree port failure',
  'lsof transient', 'lsof persistent', 'lsof replaced', 'lsof diagnostic', 'lsof empty',
  'lsof partial row', 'lsof missed lead', 'lsof forbidden write', 'lsof incomplete retry', 'lsof deadline',
  'lsof replaced after retry',
  'lsof empty name', 'lsof name before descriptor', 'lsof repeated name',
  'lsof pipe', 'lsof pipe only', 'lsof pipe duplicate type', 'lsof pipe missing type', 'lsof pipe stale type', 'lsof pipe wrong access',
  'lsof empty regular file', 'lsof empty unknown type', 'lsof unnamed details', 'lsof unnamed hostile', 'lsof pipe nul type',
  'lsof nul in name',
  'lsof npolicy', 'lsof npolicy only', 'lsof npolicy no profile', 'lsof npolicy duplicate type',
  'lsof npolicy stale type', 'lsof npolicy wrong access', 'lsof npolicy named write',
]) {
test(`S2: checks the panel approval and upgrade effects for ${outcome}`, async t => {
  const { dir, sha } = await fixture(t)
  const evidence = await readyFixture(dir, sha)
  const fake = {
    'old/mergecraft/VERSION': '0.6.0', 'new/mergecraft/VERSION': '0.7.0',
    'old/orca-plugin.json': '{"id":"ass3m","version":"0.6.0"}', 'new/orca-plugin.json': '{"id":"ass3m","version":"0.7.0"}',
    'home/.agents/skills/tdd/SKILL.md': 'personal skill', 'home/.agents/AGENTS.md': 'personal rules',
    'home/.claude/CLAUDE.md': 'personal instructions', 'home/.mergecraft-backups/20200101000000-abcdef/note': 'old backup',
    'demo-t1/.flow/plan.md': 'demo', 'home/.local/state/mergecraft/ASS3M/ASS3M Tracker': '',
    'home/.local/state/mergecraft/ASS3M/.gitignore': '*',
    'home/.orca/mergecraft/models.conf': 'LEAD_EFFORT=low\nBUILDER_EFFORT=low\nTESTER_EFFORT=low\nREVIEWER_EFFORT=low\n',
    'home/.local/bin/ass3m': '#!/bin/sh\nprintf "%s\\n" "lead fixture"\n', 'profile/.fixture': '',
  }
  for (const [name, contents] of Object.entries(fake)) {
    const file = join(dir, '.flow/root', name)
    await mkdir(join(file, '..'), { recursive: true })
    await writeFile(file, contents, { mode: name.endsWith('/ass3m') ? 0o700 : 0o600 })
  }
  await writeFile(join(evidence, 'visible.time'), '1\n')
  await writeFile(join(evidence, 'package'), `${sha}\n0.7.0\n${hash}\n`)
  await writeFile(join(evidence, 'app-identity'), '123 501 Tue Dec 29 10:01:36 2026 app\n')
  const command = `
    source "$1"; shift
    fixture_outcome=$1; shift
    desktop_preflight() { return 0; }
    read_root() { root=$PWD/.flow/root; }
    verify_root() { return 0; }
    process_match() { return 0; }
    process_list() {
      local parent=124
      [[ $fixture_outcome != 'shell outside service' ]] || parent=1
      print -rl '123 1 501 Tue Dec 29 10:01:36 2026 app' '124 1 501 Tue Dec 29 10:01:36 2026 service' "125 $parent 501 Tue Dec 29 10:01:36 2026 terminal"
      if [[ $fixture_outcome == lsof* ]]; then
        if [[ ! -e $E/lsof-attempts || $fixture_outcome == 'lsof persistent' ]]; then
          print '126 124 501 Tue Dec 29 10:01:36 2026 child'
        elif [[ $fixture_outcome == 'lsof replaced' ]]; then
          print '126 1 501 Tue Dec 29 10:01:37 2026 foreign'
        elif [[ $fixture_outcome == 'lsof replaced after retry' && $(wc -l < "$E/lsof-attempts") -eq 2 ]]; then
          print '126 1 501 Tue Dec 29 10:01:37 2026 foreign'
        fi
      fi
      return 0
    }
    real_home() { print -r -- "$root/outside-home"; }
    functions[fixture_clock_now]=$functions[clock_now]
    clock_now() {
      if [[ $fixture_outcome == 'lsof deadline' && -e $E/lsof-attempts ]]; then
        print 1000000000
      else
        fixture_clock_now
      fi
    }
    service_names() { print fixture; }
    service_info() { print -rl 'pid = 124' "HOME => $root/home" 'ORCA_DISABLE_MACOS_LOGIN_SHELL => 1'; }
    port_gate() { [[ $1 != worktree || $fixture_outcome != 'worktree port failure' ]]; }
    host_command() {
      if [[ $1 == /usr/sbin/lsof ]]; then
        local path_to_file=$root/profile/.fixture
        [[ $fixture_outcome != 'profile not open' ]] || path_to_file=$root/demo/README.md
        local first=0
        [[ -e $E/lsof-attempts ]] || first=1
        print -r -- "$4" >> "$E/lsof-attempts"
        if [[ $fixture_outcome == lsof* ]] && (( first )); then
          [[ ,$4, == *,126,* ]] || return 98
          [[ $fixture_outcome != 'lsof empty' ]] || return 1
          [[ $fixture_outcome != 'lsof missed lead' ]] || { print -rl p124 f3 ar "n$path_to_file" p125 f3 ar "n$path_to_file"; return 1; }
          [[ $fixture_outcome != 'lsof diagnostic' ]] || print -ru2 -- 'lsof: resource error with private filename'
          [[ $fixture_outcome != 'lsof partial row' ]] || { print -rl p123 f3 ar "n$path_to_file" p124 f3; return 1; }
          if [[ $fixture_outcome == 'lsof forbidden write' ]]; then
            print -rl p123 f3 au tREG "n$root/outside-home/private-name"
            return 1
          fi
          if [[ $fixture_outcome == ('lsof pipe'*|'lsof npolicy'*|'lsof empty regular file'|'lsof empty unknown type') ]]; then
            [[ $fixture_outcome != 'lsof npolicy no profile' ]] || path_to_file=$root/demo/README.md
            print -rl p123 f3 ar tREG "n$path_to_file" p124
            [[ $fixture_outcome != 'lsof pipe stale type' ]] || print -rl f3 'a ' tPIPE nfixture
            [[ $fixture_outcome != 'lsof npolicy stale type' ]] || print -rl f3 'a ' tNPOLICY nfixture
            print f4
            if [[ $fixture_outcome == ('lsof pipe wrong access'|'lsof npolicy wrong access'|'lsof npolicy named write') ]]; then print au; else print 'a '; fi
            case $fixture_outcome in
              'lsof pipe missing type'|'lsof pipe stale type'|'lsof npolicy stale type') ;;
              'lsof empty regular file') print tREG ;;
              'lsof empty unknown type') print tNET_42 ;;
              'lsof pipe nul type') printf 'tPIPE\\000NulPrivate\n' ;;
              'lsof pipe duplicate type') print -rl tREG tPIPE ;;
              'lsof npolicy duplicate type') print -rl tNPOLICY tREG ;;
              'lsof npolicy'*) print tNPOLICY ;;
              *) print tPIPE ;;
            esac
            if [[ $fixture_outcome == 'lsof npolicy named write' ]]; then
              print -r -- "n$root/outside-home/private-name"
            else
              print n
            fi
            [[ $fixture_outcome == ('lsof pipe only'|'lsof npolicy only') ]] || print -rl f5 ar tREG nfixture
            print -rl p125 f5 ar tREG nfixture p126 f6 ar tREG nfixture
            return 0
          fi
          if [[ $fixture_outcome == 'lsof '*name* ]]; then
            print -rl p123 f3 ar "n$path_to_file" p124
            [[ $fixture_outcome != 'lsof name before descriptor' ]] || print nprivate-file-name
            if [[ $fixture_outcome == 'lsof empty name' ]]; then
              print -rl fcwd 'a ' n
            elif [[ $fixture_outcome == 'lsof repeated name' ]]; then
              print -rl f3 ar nfixture nprivate-file-name
            elif [[ $fixture_outcome == 'lsof unnamed details' ]]; then
              print -rl f20 'a ' tNET_42 n f21 'a ' tnet_42 n f22 au tNEXUS n f23 'a ' 't  42' n
              print -rl f24 'a ' 't*037' n f25 'a ' 't%privateTypeMarker' n f26 'a ' tPIPE tREG n
              print -rl f27 'a ' tREG f28 'a ' tFIFO n
            elif [[ $fixture_outcome == 'lsof unnamed hostile' ]]; then
              print -rl f20 'a ' 't/a/fileToken' n f21 'a ' tLongPrivateTypeMarker n
              print -rl f22 'a ' $'tTAB\\tPrivate' n f23 'a ' $'tCR\\rPrivate' n
              print -rl f24 'a ' 't???' n f25 'a ' 'tx.25' n
              print -rl f26 'a ' 't 42 ' n
              print -rl f27 ar tREG 'nNamePrivate'
            fi
            print -rl f4 ar nfixture p125 f5 ar nfixture p126 f6 ar
            if [[ $fixture_outcome == 'lsof nul in name' ]]; then
              printf 'nfixture\\000NulPrivate\n'
            else
              print nfixture
            fi
            return 0
          fi
          print -rl p123 f3 ar "n$path_to_file" p124 f3 ar "n$path_to_file" p125 f3 ar "n$path_to_file"
          return 1
        fi
        [[ ,$4, != *,126,* ]] || return 98
        print -rl p123 f3 ar "n$path_to_file" p124 f3 ar "n$path_to_file"
        [[ $fixture_outcome == 'lsof incomplete retry' ]] || print -rl p125 f3 ar "n$path_to_file"
        return 0
      else
        "$@"
      fi
    }
    private_cli() {
      local v h verb=$2 preview_path grant
      [[ $1 != plugin ]] || : > "$E/plugin-touched"
      case "$1:$verb" in
        status:*) print '{"ok":true,"result":{"app":{"running":true,"pid":123},"runtime":{"reachable":true,"state":"ready","appVersion":"1.4.324","runtimeId":"fixture"}}}' ;;
        terminal:create)
          [[ $3 == --worktree && $4 == "path:$root/demo-t1" && $5 == --command ]] || return 97
          local shell_home=$root/home
          [[ $fixture_outcome != 'wrong HOME' ]] || shell_home=$root/unexpected-home
          mkdir -p "$root/tmp"
          print "HOME=$shell_home PID=125" > "$root/tmp/home-worktree"
          print '{"ok":true,"result":{"terminal":{"handle":"term_fixture","ptyId":null,"writable":false,"connected":false,"preview":"private-output-must-not-be-saved"}}}' ;;
        terminal:list)
          if [[ $fixture_outcome == 'writable tab without PTY' ]]; then
            print '{"ok":true,"result":{"terminals":[{"handle":"term_fixture","writable":true,"ptyId":null}]}}'
          else
            print '{"ok":true,"result":{"terminals":[{"writable":true,"ptyId":"fresh"}]}}'
          fi ;;
        plugin:inspect)
          v=$(<"$3/mergecraft/VERSION")
          h=$OLD_HASH; [[ $v == 0.6.0 ]] || h='${hash}'
          jq -cn --arg v "$v" --arg h "$h" '{ok:true,result:{contentHash:$h,plugin:{pluginKey:"local.ass3m",version:$v}}}' ;;
        plugin:install|plugin:update)
          v=$(<"$root/plugin/mergecraft/VERSION")
          h=$OLD_HASH; [[ $v == 0.6.0 ]] || h='${hash}'
          if [[ $5 == --approve ]]; then
            print -rl "$v" "$h" > "$root/running"
            print '{"ok":true}'
          else
            preview_path=$root/plugin grant=ASS3M
            if [[ $v == 0.7.0 ]]; then
              case $fixture_outcome in
                'wrong hash') h=$OLD_HASH ;;
                'wrong source') preview_path=$root/old ;;
                'wrong panel') grant=Foreign ;;
              esac
            fi
            jq -cn --arg v "$v" --arg h "$h" --arg p "$preview_path" --arg verb "$verb" --arg grant "$grant" '{ok:false,error:{code:"approval_required",data:{action:$verb,pluginKey:"local.ass3m",version:$v,contentIdentity:$h,source:{kind:"local-path",path:$p},update:{fromVersion:"0.6.0"},grants:{contributions:[{kind:"panels",name:$grant}]},approvalFingerprint:"ap1-abcd"}}}'
            return 1
          fi ;;
        plugin:list)
          { read -r v; read -r h; } < "$root/running"
          jq -cn --arg v "$v" --arg h "$h" --arg p "$root/plugin" '{ok:true,result:{plugins:[{pluginKey:"local.ass3m",version:$v,status:"running",source:{kind:"local-path",reference:$p,contentHash:$h},needsReconsent:false}]}}' ;;
        plugin:shot)
          while [[ $1 != --out && $# -gt 0 ]]; do shift; done
          print fixture-image > "$2"; print '{"ok":true,"result":{"errors":[]}}' ;;
        *) print '{"ok":true}' ;;
      esac
    }
    screen_cli() {
      local tree='App=com.stablyai.orca (pid 123)'
      case $1 in
        list-windows) print '{"ok":true,"result":{"app":{"pid":123},"windows":[{"id":7,"isMinimized":false,"isOffscreen":false}]}}' ;;
        get-app-state)
          if [[ ! -s $E/setup-open.json ]]; then
            tree+=$'\n1 radio group Update behavior\n2 radio button (settable) Off, Value: 1'
          elif [[ ! -e $E/setup-ready ]]; then
            tree+=$'\n4 button Set up ASS3M (disabled)'; : > "$E/setup-ready"
          elif [[ ! -s $E/setup-click.json ]]; then
            tree+=$'\n4 button Set up ASS3M'
            [[ $fixture_outcome != 'duplicate Setup' ]] || tree+=$'\n14 button Set up ASS3M'
          elif [[ ! -s $E/upgrade-open.json ]]; then
            tree+=$'\n9 text ASS3M 0.6.0\n6 button Task demo · Guest checkout demo T1'
            if [[ -s $E/before-task-click.json ]]; then
              if [[ -n $ASS3M_TEST_BASELINE_AX && $fixture_outcome == 'baseline task AX replay' ]]; then
                jq -e '.result.snapshot.treeText |= sub("^App=com[.]stablyai[.]orca [(]pid [0-9]+[)]"; "App=com.stablyai.orca (pid 123)")' "$ASS3M_TEST_BASELINE_AX"
                return
              fi
              tree+=$'\n10 heading Task · guest-checkout-demo-t1\n595 heading Guest checkout demo T1'
              if [[ $fixture_outcome != 'task view still loading' || -e $E/first-task-sample ]]; then
                tree+=$'\n635 heading ROLES\n636 text Tech Lead\n638 text Builder\n640 text QA Tester\n642 text Code Reviewer'
                tree+=$'\n645 heading STAGES\n656 toggle button Intake Past Plan present plan.md changed just now, Value: 0'
                tree+=$'\n657 toggle button Plan Past No record yet, Value: 0\n658 toggle button Build Past 0 commits since base, Value: 0'
                tree+=$'\n659 toggle button Verify Past No record yet, Value: 0\n660 toggle button Review Now No record yet, Value: 1'
                tree+=$'\n661 toggle button Ship Not yet No record yet, Value: 0'
              fi
              : > "$E/first-task-sample"
            fi
          elif [[ ! -s $E/upgrade-click.json || ! -e $E/stale-update-seen ]]; then
            tree+=$'\n9 ASS3M 0.6.0\n5 button Update ASS3M'
            [[ ! -s $E/upgrade-click.json ]] || : > "$E/stale-update-seen"
          else
            tree+=$'\n9 text ASS3M 0.7.0\n6 button Task demo · Guest checkout demo T1'
            if [[ -s $E/after-task-click.json ]]; then
              tree+=$'\n10 heading Task · guest-checkout-demo-t1\n11 heading Guest checkout demo T1\n12 container Workflow'
              tree+=$'\n13 toggle button Intake Past, Value: 0\n14 toggle button Plan Past, Value: 0\n15 toggle button Build Past, Value: 0'
              tree+=$'\n16 toggle button Verify Past, Value: 0\n17 toggle button Review Now, Value: 1\n18 toggle button Ship Not yet, Value: 0'
              [[ $fixture_outcome != 'candidate retains legacy heading' ]] || tree+=$'\n19 heading STAGES'
            fi
            [[ ! -s $E/sidebar-open.json ]] || tree+=$'\n22 text Select a worktree to see its task'
          fi
          jq -cn --arg txt "$tree" '{ok:true,result:{snapshot:{treeText:$txt}}}' ;;
        click)
          case $3 in
            4|5)
              [[ -e $E/setup-ready ]] || return 96
              print -r -- "$3" >> "$E/installer-clicks"
              head -n 1 "$root/running" > "$root/home/.orca/mergecraft/VERSION"
              mkdir -p "$root/home/.mergecraft-install"
              print '{"pending":null}' > "$root/home/.mergecraft-install/state.json" ;;
          esac
          print '{"ok":true,"result":{"action":{"delivery":"background"}}}' ;;
        hotkey|wait) print '{"ok":true,"result":{"action":{"delivery":"background"}}}' ;;
      esac
    }
    root=$PWD/.flow/root
    seed_hashes > "$PWD/.flow/test/evidence/trial/seeds.sha256" || exit
    qa_main "$@"
  `
  const result = exec('zsh', ['-f', '-c', command, 'qa-test', cli, outcome, 'run', 'trial', 'rollback'], { cwd: dir, timeout: 20000 })
  if (['rollback', 'baseline task AX replay', 'task view still loading', 'lsof transient', 'lsof pipe', 'lsof npolicy'].includes(outcome)) {
    await result
    assert.match(await readFile(join(evidence, 'setup.result'), 'utf8'), /^PASS\n/)
    assert.equal(await readFile(join(evidence, 'installer-clicks'), 'utf8'), '4\n5\n')
    assert.equal(await readFile(join(evidence, 'stale-update-seen'), 'utf8'), '')
    assert.match(await readFile(join(evidence, 'upgrade.result'), 'utf8'), /^PASS\n/)
    assert.match(await readFile(join(evidence, 'rollback.result'), 'utf8'), /^PASS\n/)
    assert.equal(await readFile(join(evidence, 'after.files'), 'utf8'), await readFile(join(evidence, 'rollback.files'), 'utf8'))
    if (outcome === 'lsof transient') {
      const scans = (await readFile(join(evidence, 'lsof-attempts'), 'utf8')).trim().split('\n')
      assert.equal(scans.length, 2)
      assert.ok(scans[0].split(',').includes('126'))
      assert.ok(!scans[1].split(',').includes('126'))
    }
  } else if (outcome === 'candidate retains legacy heading') {
    await assert.rejects(result, error => error.code === 1 && !error.killed)
    assert.match(await readFile(join(evidence, 'setup.result'), 'utf8'), /^PASS\n/)
    assert.match(await readFile(join(evidence, 'upgrade.result'), 'utf8'), /^FAIL\n/)
    await assert.rejects(lstat(join(evidence, 'T1-after.png')), { code: 'ENOENT' })
  } else if (outcome.startsWith('lsof ')) {
    await assert.rejects(result, error => error.code === 3 && !error.killed)
    await assert.rejects(lstat(join(evidence, 'plugin-touched')), { code: 'ENOENT' })
    const scans = (await readFile(join(evidence, 'lsof-attempts'), 'utf8')).trim().split('\n')
    assert.equal(scans.length, ['lsof incomplete retry', 'lsof replaced after retry'].includes(outcome) ? 2 : 1)
    const failure = await readFile(join(evidence, 'terminal-home-worktree.failure'), 'utf8')
    const problem = {
      'lsof persistent': /open-file-uninspected-pid pid=126/,
      'lsof replaced': /open-file-uninspected-pid pid=126/,
      'lsof diagnostic': /open-file-scan-diagnostic/,
      'lsof empty': /open-file-scan lsof=1/,
      'lsof partial row': /^open-file-scan-malformed reason=missing-file-name unnamed-count=1 unnamed-truncated=no .+ exit=3$/m,
      'lsof missed lead': /open-file-uninspected-pid pid=123/,
      'lsof forbidden write': /real-home-writable-file/,
      'lsof incomplete retry': /open-file-scan-incomplete/,
      'lsof deadline': /open-file-deadline-or-abort/,
      'lsof replaced after retry': /open-file-retry-scope-changed/,
      'lsof empty name': /predicate=empty-name name-length=zero name-shape=empty control=no process=selected descriptor=cwd access=unknown name-set=0 type=missing tags=f,a,n,f,a/,
      'lsof name before descriptor': /predicate=no-descriptor name-length=medium name-shape=other control=no process=selected descriptor=none access=read name-set=0 type=missing tags=n,p,n,f,a/,
      'lsof repeated name': /predicate=name-already-set name-length=medium name-shape=other control=no process=selected descriptor=numeric access=read name-set=1 type=missing tags=a,n,n,f,a/,
      'lsof pipe only': /reason=pid-without-complete-file/,
      'lsof pipe duplicate type': /reason=type-field-out-of-order-or-repeated/,
      'lsof pipe missing type': /predicate=empty-name .*descriptor=numeric access=unknown .*type=missing/,
      'lsof pipe stale type': /predicate=empty-name .*descriptor=numeric access=unknown .*type=missing/,
      'lsof pipe wrong access': /predicate=empty-name .*descriptor=numeric access=read-write .*type=PIPE/,
      'lsof npolicy only': /reason=pid-without-complete-file/,
      'lsof npolicy no profile': /^private-profile-not-open exit=3$/m,
      'lsof npolicy duplicate type': /reason=type-field-out-of-order-or-repeated/,
      'lsof npolicy stale type': /predicate=empty-name .*descriptor=numeric access=unknown .*type=missing/,
      'lsof npolicy wrong access': /predicate=empty-name .*descriptor=numeric access=read-write .*type=NPOLICY@len7/,
      'lsof npolicy named write': /^real-home-writable-file exit=3$/m,
      'lsof empty regular file': /predicate=empty-name .*descriptor=numeric access=unknown .*type=REG/,
      'lsof empty unknown type': /predicate=empty-name .*descriptor=numeric access=unknown .*type=NET_42@len6/,
      'lsof pipe nul type': /unnamed-count=1 .*unnamed=2,numeric,unknown,redacted-control@len15,malformed,empty/,
      'lsof nul in name': /^open-file-scan-malformed reason=unexpected-nul exit=3$/m,
      'lsof unnamed hostile': /unnamed-count=7 unnamed-truncated=no/,
      'lsof unnamed details': /predicate=empty-name .*type=NET_42@len6 .*unnamed-count=9 unnamed-truncated=yes/,
    }[outcome]
    assert.match(failure, problem)
    assert.doesNotMatch(failure, /PrivateTypeMarker/)
    if (outcome === 'lsof unnamed details') {
      const records = failure.match(/\bunnamed=\S+/g)
      assert.deepEqual(records, [
        'unnamed=2,numeric,unknown,NET_42@len6,valid,empty',
        'unnamed=2,numeric,unknown,net_42@len6,valid,empty',
        'unnamed=2,numeric,read-write,NEXUS@len5,valid,empty',
        'unnamed=2,numeric,unknown,42@len4@lead2@trail0,malformed,empty',
        'unnamed=2,numeric,unknown,*037@len4,malformed,empty',
        'unnamed=2,numeric,unknown,redacted-long,malformed,empty',
        'unnamed=2,numeric,unknown,PIPE@len4,repeated,empty',
        'unnamed=2,numeric,unknown,REG@len3,valid,missing',
      ])
      assert.doesNotMatch(failure, /privateTypeMarker|private-file-name|nfixture/)
    }
    if (outcome === 'lsof unnamed hostile') {
      assert.deepEqual(failure.match(/\bunnamed=\S+/g), [
        'unnamed=2,numeric,unknown,redacted-path@len12,malformed,empty',
        'unnamed=2,numeric,unknown,redacted-long,valid,empty',
        'unnamed=2,numeric,unknown,redacted-control@len11,malformed,empty',
        'unnamed=2,numeric,unknown,redacted-control@len10,malformed,empty',
        'unnamed=2,numeric,unknown,???@len3,malformed,empty',
        'unnamed=2,numeric,unknown,x.25@len4,malformed,empty',
        'unnamed=2,numeric,unknown,42@len4@lead1@trail1,malformed,empty',
      ])
    }
    assert.doesNotMatch(failure, /fileToken|LongPrivate|TAB|CRPrivate|NulPrivate|NamePrivate|[\0\t\r]/)
    if (outcome.includes('name') && outcome !== 'lsof npolicy named write') {
      assert.doesNotMatch(failure, /private-file-name|nfixture/)
      assert.match(await readFile(join(evidence, 'terminal-open-files-worktree.txt'), 'utf8'),
        /^attempt=1 lsof=0 parser=7 selected=123,124,125,126 missing=none\n$/)
    }
    assert.doesNotMatch(await readFile(join(evidence, 'terminal-open-files-worktree.txt'), 'utf8'), /private.filename|private-name/)
  } else if (outcome === 'worktree port failure') {
    await assert.rejects(result, error => error.code === 3 && !error.killed)
    assert.equal(await readFile(join(evidence, 'isolation-lost'), 'utf8'), 'Linked-worktree listener proof failed\n')
    assert.match(await readFile(join(evidence, 'setup.result'), 'utf8'), /^BLOCKED\nLinked-worktree listener proof failed\n$/)
    await assert.rejects(lstat(join(evidence, 'plugin-touched')), { code: 'ENOENT' })
  } else if (['wrong HOME', 'shell outside service', 'profile not open', 'writable tab without PTY'].includes(outcome)) {
    await assert.rejects(result, error => error.code === 3 && !error.killed)
    assert.equal(await readFile(join(evidence, 'terminal-create-worktree.json'), 'utf8'), 'true\n')
    assert.deepEqual(JSON.parse(await readFile(join(evidence, 'terminal-create-worktree-summary.json'), 'utf8')),
      { handlePresent: true, ptyPresent: false, writable: false, connected: false, worktreeMatches: null })
    const failure = await readFile(join(evidence, 'terminal-home-worktree.failure'), 'utf8')
    assert.match(failure, {
      'wrong HOME': /^shell-home-mismatch exit=3$/m,
      'shell outside service': /^shell-not-under-private-service exit=3$/m,
      'profile not open': /^private-profile-not-open exit=3$/m,
      'writable tab without PTY': /^terminal-list-result exit=1$/m,
    }[outcome])
    for (const name of ['terminal-home-worktree.txt', 'plugin-touched']) {
      await assert.rejects(lstat(join(evidence, name)), { code: 'ENOENT' })
    }
    if (outcome !== 'writable tab without PTY') {
      await assert.rejects(lstat(join(evidence, 'terminal-list-worktree.json')), { code: 'ENOENT' })
    }
    assert.match(await readFile(join(evidence, 'setup.result'), 'utf8'), /^BLOCKED\n/)
    assert.equal(await readFile(join(evidence, 'isolation-lost'), 'utf8'), 'Linked-worktree terminal HOME proof failed\n')
  } else if (outcome === 'duplicate Setup') {
    await assert.rejects(result, error => error.code === 3 && !error.killed)
    await assert.rejects(readFile(join(evidence, 'installer-clicks')), { code: 'ENOENT' })
    assert.match(await readFile(join(evidence, 'setup.result'), 'utf8'), /^BLOCKED\n/)
    assert.match(await readFile(join(evidence, 'upgrade.result'), 'utf8'), /^BLOCKED\nneeds setup/)
  } else {
    await assert.rejects(result, error => error.code === 1 && !error.killed)
    assert.equal(await readFile(join(evidence, 'installer-clicks'), 'utf8'), '4\n')
    await assert.rejects(readFile(join(evidence, 'upgrade-approved.json')), { code: 'ENOENT' })
    assert.match(await readFile(join(evidence, 'upgrade.result'), 'utf8'), /^FAIL\n/)
    assert.match(await readFile(join(evidence, 'rollback.result'), 'utf8'), /^BLOCKED\nneeds upgrade/)
  }
})
}

for (const [mode, total, exitCode, stopping, commandBudget] of [
  ['overlap', 91, 125, 66, 1],
  ['non-overlap', 110, 124, 85, 20],
  ['slow ownership', 91, 125, 66, null],
  ['contended lock', 91, 125, 66, null],
]) {
  test(`S3: visible hide deadline with ${mode}`, { skip: process.platform !== 'darwin' }, async t => {
    const { dir, sha } = await fixture(t)
    const evidence = await readyFixture(dir, sha)
    await writeFile(join(evidence, 'state'), 'prepared\n')
    await writeFile(join(evidence, 'live-before.txt'), '{"runtime":"live"}\n')
    const command = `
      source "$1"
      mode=$2
      desktop_preflight() { :; }
      read_root() { root=$PWD/.flow; }
      verify_root() { :; }
      bundle_version() { print "$ORCA_VERSION"; }
      stopped_status() { :; }
      stopped_scans() { :; }
      live_gate() { :; }
      launch_private() { launcher=51234; }
      find_app() { print -r -- "51234 $UID Tue Dec 29 10:01:36 2026 fixture-app"; }
      check_runtime() { :; }
      prove_home() { :; }
      port_gate() { :; }
      cleanup_started() { :; }
      private_cli() {
        if [[ $1 == status ]]; then
          print '{"ok":true,"result":{"app":{"pid":51234},"runtime":{"reachable":true,"state":"ready","appVersion":"1.4.324","runtimeId":"fixture"}}}'
        else
          print '{"ok":true}'
        fi
      }
      clock_now() { if [[ -s $E/clock ]]; then cat "$E/clock"; else print 1000; fi; }
      stamp() { clock_now > "$E/$1.time"; }
      tick() {
        if [[ -e $E/hidden.time ]] && (( $(clock_now) < app_deadline - APP_RESERVE )); then
          printf '%.0f\\n' "$(( app_deadline - APP_RESERVE ))" > "$E/clock"
        elif (( $(clock_now) < 1065 )); then
          print 1065 > "$E/clock"
        fi
      }
      lock() {
        if [[ $1 == action && ! -e $E/hide-lock-budget ]]; then
          printf '%.0f\\n' "$2" > "$E/hide-lock-budget"
          if [[ $mode == 'contended lock' ]]; then
            printf '%.0f\\n' "$(( $(clock_now) + $2 ))" > "$E/clock"
            return 1
          fi
        fi
      }
      unlock() { :; }
      process_list() {
        if [[ $1 == state ]]; then
          if [[ $mode == 'slow ownership' ]]; then
            local left=5
            [[ -z $command_limit ]] || left=$(( command_limit - $(clock_now) ))
            if (( left < 5 )); then
              printf '%.0f\\n' "$(( $(clock_now) + left ))" > "$E/clock"
              return 124
            fi
            printf '%.0f\\n' "$(( $(clock_now) + 5 ))" > "$E/clock"
          fi
          print -r -- "S 51234 $supervisor_pid $UID Tue Dec 29 10:01:36 2026 fixture-app"
        else
          print -r -- "$supervisor_pid 1 $UID Tue Dec 29 10:01:36 2026 fixture-supervisor"
        fi
      }
      bounded() {
        [[ $2 == osascript ]] || return 91
        printf '%.0f\\n' "$1" > "$E/hide-command-budget"
        if (( $1 < 5 )); then
          printf '%.0f\\n' "$(( $(clock_now) + $1 ))" > "$E/clock"
          return 124
        fi
        printf '%.0f\\n' "$(( $(clock_now) + 5 ))" > "$E/clock"
      }
      qa_main start trial --approval fixture --visible-max 100 --total-max "$3"
    `
    const outcome = await exec('/bin/zsh', ['-f', '-c', command, 'qa-test', cli, mode, String(total)],
      { cwd: dir, timeout: 5000 }).then(() => ({ code: 0 }), error => error)
    const stoppedAt = Number(await readFile(join(evidence, 'stopping.time'), 'utf8')) - 1000
    assert.equal(stoppedAt, stopping, `Shutdown started at ${stoppedAt}s (exit ${outcome.code})`)
    assert.equal(outcome.code, exitCode)
    assert.equal(Number(await readFile(join(evidence, 'hide-lock-budget'), 'utf8')), mode === 'non-overlap' ? 20 : 1)
    if (commandBudget === null) {
      await assert.rejects(lstat(join(evidence, 'hide-command-budget')), { code: 'ENOENT' })
    } else {
      assert.equal(Number(await readFile(join(evidence, 'hide-command-budget'), 'utf8')), commandBudget)
    }
    assert.equal(await readFile(join(evidence, 'state'), 'utf8'), 'clean\n')
  })
}

for (const [mode, exitCode, cleanup] of [
  ['busy', 124, 'unresolved'], ['released case', 124, 'clean'], ['startup', 73, 'clean'], ['INT', 130, 'clean'],
  ['TERM', 143, 'clean'], ['HUP', 143, 'clean'], ['restored terminal', 3, 'clean'],
  ['malformed open-file scan', 3, 'clean'], ['anonymous pipe open-file scan', 73, 'clean'],
  ['short visible identity', 3, 'clean'], ['short visible runtime', 3, 'clean'], ['short total runtime', 3, 'clean'],
  ['linked HOME failure tears down', 3, 'clean'],
  ['npolicy open-file scan', 73, 'clean'],
  ['hide-failure', 125, 'clean'], ['hide-unreadable', 125, 'unresolved'],
  ['private window', 3, 'clean'], ['window during terminal wait', 3, 'clean'], ['window check failure', 3, 'clean'], ['window check unavailable', 3, 'clean'],
]) {
test(`S3: ${mode} preserves the exit code and records stand-in cleanup`, { skip: process.platform !== 'darwin' }, async t => {
  const { dir, call, sha } = await fixture(t)
  const evidence = join(dir, '.flow/test/evidence/trial')
  await mkdir(evidence)
  for (const name of ['owner.lock', 'case.lock', 'action.lock']) await writeFile(join(evidence, name), '')
  await writeFile(join(evidence, 'state'), 'prepared\n')
  await writeFile(join(evidence, 'runner-sha'), `${sha}\n`)
  await writeFile(join(evidence, 'live-before.txt'), '{"pid":2,"runtime":"live"}\n')
  await writeFile(join(evidence, 'osascript'), `#!/bin/sh
case "$*" in *CGWindowListCopyWindowInfo*)
  # Arguments: -l JavaScript -e <script> <root> <pid> <seconds>
  [ "$FIXTURE_MODE" != 'window check unavailable' ] || exit 1
  [ "$6" != 0 ] || exit 0
  [ "$FIXTURE_MODE" != 'window check failure' ] || { sleep 0.3; exit 1; }
  if [ "$FIXTURE_MODE" = 'private window' ] || [ "$FIXTURE_MODE" = 'window during terminal wait' ]; then
    until [ -e "$FIXTURE_EVIDENCE/window-shown" ]; do sleep 0.05; done
    echo "2026-12-29T16:06:20.280Z pid=$6 layer=0 alpha=1 size=1920x1050 hide=confirmed"
    exit 0
  fi
  while kill -0 "$6" 2>/dev/null; do sleep 0.1; done
  exit 0 ;;
esac
printf "hide refused\\n" > "$FIXTURE_EVIDENCE/hide-attempt"
exit 1
`, { mode: 0o700 })
  const command = `
    source "$1"; shift
    fixture_mode=$1
    desktop_preflight() { return 0; }
    read_root() { root=$PWD/.flow; }
    verify_root() { return 0; }
    stopped_status() { return 0; }
    stopped_scans() { return 0; }
    bundle_version() { print 1.4.324; }
    live_gate() { return 0; }
    live_record() { cp "$E/live-before.txt" "$E/live-after.txt"; }
    port_gate() {
      [[ $fixture_mode != ('anonymous pipe open-file scan'|'npolicy open-file scan') ]] || return 73
      return 0
    }
    launch_private() {
      (exec /bin/zsh -fc 'zmodload zsh/zselect
        if [[ $1 == hide-* ]]; then trap "" TERM; else trap "exit 0" TERM; fi
        while (( SECONDS < 7 )); do zselect -t 10 || :; done' stand-in "$fixture_mode") &
      launcher=$!
      expected_command=fixture-app
    }
    ps() {
      [[ $fixture_mode != hide-unreadable || ! -e $E/hide-attempt ]] || return 1
      local state=""
      [[ $* != *stat=* ]] || state="S "
      print "\${state}1 0 0 Tue Dec 29 10:01:36 2026 init"
      print "\${state}1286 1 -2 Mon Dec 21 11:19:15 2026 nobody-daemon"
      if [[ $fixture_mode == 'restored terminal' ]]; then
        awk -v state="$state" 'BEGIN{for(i=100000;i<104000;i++) print state i, "1 501 Tue Dec 29 10:01:36 2026 foreign"}'
      fi
      print "$state$supervisor_pid 1 $UID Tue Dec 29 10:01:36 2026 fixture-supervisor"
      if [[ -n $launcher ]] && kill -0 "$launcher" 2>/dev/null; then
        print "$state$launcher $supervisor_pid $UID Tue Dec 29 10:01:36 2026 fixture-app"
        if [[ $fixture_mode == *' open-file scan' ]]; then
          print "$state""61233 $launcher $UID Tue Dec 29 10:01:36 2026 fixture-service"
          print "$state""61234 61233 $UID Tue Dec 29 10:01:36 2026 fixture-shell"
        fi
      elif [[ -n $launcher && ! -e $E/app-exit-observed ]]; then
        clock_now > "$E/app-exit-observed"
      fi
      return 0
    }
    host_command() {
      if [[ $fixture_mode == *' open-file scan' && $1 == /usr/sbin/lsof ]]; then
        if [[ $fixture_mode == 'npolicy open-file scan' ]]; then
          print -rl "p$launcher" f3 ar tREG "n$root/profile/proof" f6 'a ' tNPOLICY n
          print -rl p61233 f4 ar tREG nfixture f6 'a ' tNPOLICY n p61234 f5 ar tREG nfixture f6 'a ' tNPOLICY n
        else
          print -rl "p$launcher" f3 ar "n$root/profile/proof" p61233 f4 ar 'nfixture' p61234 f5 ar 'nfixture'
        fi
        if [[ $fixture_mode == 'malformed open-file scan' ]]; then
          print -rl fcwd 'nprivate-file-name' f6 'a ' tFSEVENTS n f7 'a ' tLINK n
        elif [[ $fixture_mode == 'anonymous pipe open-file scan' ]]; then
          print -rl f6 'a ' tPIPE n
        fi
      else
        "$@"
      fi
    }
    private_cli() {
      case "$1:$2" in
        status:*)
          if [[ -n $short_startup ]]; then
            printf '%.0f\n' "$(( command_limit - born ))" >> "$E/startup-status-limits"
            if [[ -e $E/startup-runtime-delayed ]]; then return 3; fi
            : > "$E/startup-runtime-delayed"
            print '{"ok":true,"result":{}}'
          else
            printf '{"ok":true,"result":{"app":{"running":true,"pid":%s},"runtime":{"reachable":true,"state":"ready","appVersion":"1.4.324","runtimeId":"fixture"}}}\n' "$launcher"
          fi ;;
        terminal:create)
          if [[ $fixture_mode == 'window during terminal wait' ]]; then date +%s > "$E/window-shown"; print '{"ok":true}'; return; fi
          mkdir -p "$root/tmp"
          print "HOME=$root/home PID=61234" > "$root/tmp/home-startup"
          print '{"ok":true}' ;;
        terminal:list) print '{"ok":true,"result":{"terminals":[]}}' ;;
        *) print '{"ok":true}' ;;
      esac
    }
    functions[real_clock_now]=$functions[clock_now]
    clock_now() {
      if [[ -n $short_startup ]]; then
        if [[ -e $E/startup-identity-delayed || -e $E/startup-runtime-delayed ]]; then
          print "$(( born + 29 ))"
        else
          print "$(( born + 0.25 ))"
        fi
      else
        real_clock_now
      fi
    }
    functions[real_find_app]=$functions[find_app]
    find_app() {
      if [[ -n $short_startup ]]; then
        printf '%.0f\n' "$(( command_limit - born ))" >> "$E/startup-identity-limits"
        if [[ $fixture_mode == 'short visible identity' && ! -e $E/startup-identity-delayed ]]; then
          : > "$E/startup-identity-delayed"
          return 0
        fi
      fi
      real_find_app
    }
    functions[real_tick]=$functions[tick]
    tick() {
      if [[ $fixture_mode == 'linked HOME failure tears down' && ! -e $E/linked-run-exit ]] && state_is ready; then
        (qa_main run trial setup; print -r -- "$?" > "$E/linked-run-exit")
        [[ -e $E/isolation-lost ]] || : > "$E/test-fallback-stop"
        [[ ! -e $E/test-fallback-stop ]] || : > "$E/stop-request"
      fi
      real_tick
    }
    functions[real_prove_home]=$functions[prove_home]
    if [[ $fixture_mode == 'linked HOME failure tears down' ]]; then
      disable_updates() { return 0; }
    fi
    prove_home() {
      if [[ $fixture_mode == 'linked HOME failure tears down' && $2 == worktree ]]; then
        home_proof_failed worktree shell-home-mismatch 3
      else
        real_prove_home "$@"
      fi
    }
    functions[fixture_startup_gate]=$functions[startup_gate]
    startup_gate() {
      if [[ $fixture_mode == 'short '* ]]; then
        local short_startup=1
        fixture_startup_gate
        return
      fi
      if [[ $fixture_mode == ('restored terminal'|'window during terminal wait'|*' open-file scan') ]]; then fixture_startup_gate; return; fi
      app_identity=$(row_identity "$(row_for "$(process_list)" "$launcher")")
      runtime_id=fixture
      case $fixture_mode in
        'linked HOME failure tears down')
          print -r -- "$app_identity" > "$E/app-identity"
          print -r -- "$runtime_id" > "$E/runtime-id" ;;
        startup) return 73 ;;
        'private window')
          date +%s > "$E/window-shown"
          # A slow step must be interrupted for the run to end in time.
          bounded 30 sleep 20 ;;
        'window check failure') bounded 30 sleep 20 ;;
        INT|TERM|HUP) process_match "$(<"$E/supervisor")" && kill "-$fixture_mode" "$supervisor_pid" ;;
      esac
    }
    service_names() {
      if [[ $fixture_mode == *' open-file scan' && ! -e $E/stopping.time ]]; then print fixture; return; fi
      [[ $fixture_mode != 'restored terminal' || ! -s $E/terminal-create-startup.json || -e $E/stopping.time ]] || print fixture
    }
    service_info() { print -rl 'pid = 61233' "HOME => $root/home" 'ORCA_DISABLE_MACOS_LOGIN_SHELL => 1'; }
    stop_services() { return 0; }
    clear_registrations() { return 0; }
    remove_root() { print removed > "$E/removed"; }
    APP_RESERVE=2 EXIT_RESERVE=0.5 LOCK_RESERVE=0.5 CLEANUP_MAX=1
    zmodload zsh/system zsh/zselect
    E=$PWD/.flow/test/evidence/trial
    if [[ $fixture_mode == busy ]]; then
      lock case 0 case_fd && lock action 0 action_fd || exit 91
    fi
    if [[ $fixture_mode == 'released case' ]]; then
      (
        lock case 0 case_fd || exit 91
        : > "$E/held-case"
        until [[ -e $E/app-exit.time ]]; do (( SECONDS < 5 )) || exit 91; tick; done
        : > "$E/released-case"
      ) &
      holder=$!
      until [[ -e $E/held-case ]]; do (( SECONDS < 2 )) || exit 91; tick; done
      qa_main start trial --approval fixture --hidden --total-max 4
      first=$?
      wait "$holder" || exit 91
      exit "$first"
    elif [[ $fixture_mode == 'short '* ]]; then
      APP_RESERVE=25 WINDOW_RESERVE=15 EXIT_RESERVE=5 LOCK_RESERVE=5
      if [[ $fixture_mode == 'short total runtime' ]]; then
        qa_main start trial --approval fixture --visible-max 600 --total-max 31
      else
        qa_main start trial --approval fixture --visible-max 41 --total-max 1500
      fi
    elif [[ $fixture_mode == 'linked HOME failure tears down' ]]; then
      qa_main start trial --approval fixture --visible-max 60 --total-max 60
    elif [[ $fixture_mode == hide-* ]]; then
      APP_RESERVE=3 WINDOW_RESERVE=2 EXIT_RESERVE=1 LOCK_RESERVE=0.2
      qa_main start trial --approval fixture --visible-max 4 --total-max 7
    elif [[ $fixture_mode == TERM ]]; then
      qa_main start trial --approval fixture --hidden --total-max 4
      first=$?
      qa_main stop trial || exit 91
      exit "$first"
    elif [[ $fixture_mode == window* || $fixture_mode == 'private window' ]]; then
      # Long limits, so that only the window check can end the run early.
      qa_main start trial --approval fixture --hidden --total-max 60
    else
      qa_main start trial --approval fixture --hidden --total-max 4
    fi
  `
  const outcome = await exec('zsh', ['-f', '-c', command, 'qa-test', cli, mode],
    { cwd: dir, env: { ...process.env, PATH: `${evidence}:${process.env.PATH}`, FIXTURE_EVIDENCE: evidence, FIXTURE_MODE: mode }, timeout: 10000 })
    .then(() => ({ code: 0 }), error => error)
  const record = await readFile(join(evidence, 'cleanup.txt'), 'utf8')
  assert.ok(outcome.code === exitCode && !outcome.killed, `Expected exit ${exitCode}, got ${outcome.code}\n${record}`)
  assert.equal(await readFile(join(evidence, 'state'), 'utf8'), `${cleanup}\n`, record)
  if (mode.startsWith('short ')) {
    assert.equal(await readFile(join(evidence, 'startup-identity-limits'), 'utf8'), '1\n')
    if (mode.endsWith('runtime')) {
      assert.equal(await readFile(join(evidence, 'startup-status-limits'), 'utf8'), '1\n')
    } else {
      await assert.rejects(lstat(join(evidence, 'startup-status-limits')), { code: 'ENOENT' })
    }
  }
  if (mode === 'linked HOME failure tears down') {
    assert.equal(await readFile(join(evidence, 'linked-run-exit'), 'utf8'), '3\n')
    assert.match(await readFile(join(evidence, 'setup.result'), 'utf8'), /^BLOCKED\nLinked-worktree terminal HOME proof failed\n$/)
    assert.equal(await readFile(join(evidence, 'terminal-home-worktree.failure'), 'utf8'), 'shell-home-mismatch exit=3\n')
    await assert.rejects(lstat(join(evidence, 'test-fallback-stop')), { code: 'ENOENT' })
    await assert.rejects(lstat(join(evidence, 'stop-request')), { code: 'ENOENT' })
  }
  if (mode === 'hide-unreadable') {
    assert.match(record, /limit exceeded: app ownership or exit unverified/)
    assert.doesNotMatch(record, /signal (TERM|KILL) to /)
  } else if (mode === 'window check unavailable') {
    assert.match(record, /Window check unavailable, app not started/)
    await assert.rejects(lstat(join(evidence, 'launch.time')), { code: 'ENOENT' })
  } else {
    assert.match(record, /App exit confirmed/)
  }
  const windowSeen = mode === 'private window' || mode === 'window during terminal wait'
  if (windowSeen || mode === 'window check failure') {
    const lost = await readFile(join(evidence, 'isolation-lost'), 'utf8')
    assert.match(lost, windowSeen
      ? /^Hidden run ended: private window \S+ pid=\d+ layer=0 alpha=1 size=1920x1050 hide=confirmed\n$/
      : /^Hidden run ended: window check failed\n$/)
    assert.ok(record.includes(lost.trim()))
    const { stdout } = await call('report', 'trial')
    assert.match(stdout, /^Result: BLOCKED$/m)
    assert.ok(stdout.includes(lost))
  } else if (['INT', 'TERM', 'HUP'].includes(mode)) {
    assert.match(record, /Window check: no private window seen/)
    await assert.rejects(lstat(join(evidence, 'isolation-lost')), { code: 'ENOENT' })
  }
  if (windowSeen) {
    const [shown, stopping] = await Promise.all(['window-shown', 'stopping.time'].map(name => readFile(join(evidence, name), 'utf8')))
    assert.ok(stopping - shown <= 2, `shutdown began ${stopping - shown} s after the window`)
  }
  if (mode === 'restored terminal') {
    assert.ok((await lstat(join(evidence, 'terminal-create-startup.json'))).size)
    await assert.rejects(lstat(join(evidence, 'terminal-home-startup.txt')), { code: 'ENOENT' })
  }
  if (mode === 'malformed open-file scan') {
    assert.match(await readFile(join(evidence, 'terminal-home-startup.failure'), 'utf8'),
      /^open-file-scan-malformed reason=name-without-access predicate=no-access name-length=medium name-shape=other control=no process=selected descriptor=cwd access=unset name-set=0 type=missing tags=n,f,n,f,a unnamed-count=2 unnamed-truncated=no unnamed=\d,numeric,unknown,FSEVENTS@len8,valid,empty unnamed=\d,numeric,unknown,LINK@len4,valid,empty exit=3$/m)
    const scan = await readFile(join(evidence, 'terminal-open-files-startup.txt'), 'utf8')
    assert.match(scan, /^attempt=1 lsof=0 parser=7 selected=\d+(?:,\d+){2} missing=none\n$/)
    await assert.rejects(lstat(join(evidence, 'terminal-list-startup.json')), { code: 'ENOENT' })
  }
  if (['anonymous pipe open-file scan', 'npolicy open-file scan'].includes(mode)) {
    assert.match(await readFile(join(evidence, 'terminal-home-startup.txt'), 'utf8'), /private service PID 61233/)
    assert.match(await readFile(join(evidence, 'terminal-open-files-startup.txt'), 'utf8'),
      /^attempt=1 lsof=0 parser=0 selected=\d+(?:,\d+){2} missing=none\n$/)
  }
  if (mode === 'released case') assert.ok(await lstat(join(evidence, 'released-case')))
  if (mode === 'TERM') {
    assert.equal((record.match(/signal TERM to /g) ?? []).length, 1)
    assert.match(await readFile(join(evidence, 'live-comparison'), 'utf8'), /Matched scoped live observations/)
    await assert.rejects(readFile(join(evidence, 'stop-request')))
  }
  if (mode === 'hide-failure') {
    const deadlines = (await readFile(join(evidence, 'deadlines'), 'utf8')).trim().split('\n').map(Number)
    const exitObserved = Number(await readFile(join(evidence, 'app-exit-observed'), 'utf8'))
    assert.equal(await readFile(join(evidence, 'hide-attempt'), 'utf8'), 'hide refused\n')
    assert.match(record, /signal TERM to [\s\S]+signal KILL to [\s\S]+App exit confirmed/)
    assert.equal((record.match(/signal KILL to /g) ?? []).length, 1)
    assert.ok(exitObserved <= deadlines[1], `exit observed at ${exitObserved}, after window deadline ${deadlines[1]}`)
  }
  if (cleanup === 'clean') assert.equal(await readFile(join(evidence, 'removed'), 'utf8'), 'removed\n')
  else await assert.rejects(readFile(join(evidence, 'removed')))
})
}

test('S3: only a hidden launch asks Orca to start without a window', { skip: process.platform !== 'darwin' }, async t => {
  const { dir } = await fixture(t)
  const bin = join(dir, 'Orca.app/Contents/MacOS')
  await mkdir(bin, { recursive: true })
  await mkdir(join(dir, 'log'))
  await writeFile(join(bin, 'Orca'), '#!/bin/sh\necho "$ORCA_BACKGROUND_LAUNCH|$*"\n', { mode: 0o700 })
  const launch = async hidden => {
    await exec('zsh', ['-f', '-c', 'source "$1"; root=$2 hidden=$3; launch_private; wait $launcher', 'qa-test', cli, dir, hidden], { cwd: dir })
    return readFile(join(dir, 'log/orca.log'), 'utf8')
  }
  assert.equal(await launch('1'), `1|--user-data-dir=${dir}/profile --use-mock-keychain --orca-background-open\n`)
  assert.equal(await launch('0'), `|--user-data-dir=${dir}/profile --use-mock-keychain\n`)
})

for (const afterTerm of ['zombie', 'persistent zombie', 'partial row', 'reused PID', 'live after zombie',
  'exiting name', 'another program', 'a changed command before']) {
  test(`S3: stop observes ${afterTerm}${afterTerm.endsWith('before') ? '' : ' after'} TERM`, { skip: process.platform !== 'darwin' }, async t => {
    const { dir, sha } = await fixture(t)
    const evidence = await readyFixture(dir, sha)
    await writeFile(join(evidence, 'state'), 'prepared\n')
    await writeFile(join(evidence, 'live-before.txt'), 'fixture live observation\n')
    const command = `
      source "$1"; shift
      fixture_mode=$1
      desktop_preflight() { return 0; }
      read_root() { root=$PWD/.flow; }
      verify_root() { return 0; }
      stopped_status() { return 0; }
      stopped_scans() { return 0; }
      bundle_version() { print 1.4.324; }
      live_gate() { return 0; }
      port_gate() { return 0; }
      live_record() { cp "$E/live-before.txt" "$E/live-after.txt"; }
      service_names() { return 0; }
      clear_registrations() { return 0; }
      remove_root() { : > "$E/removed"; }
      launch_private() { launcher=51234; }
      window_check() { return 0; }
      watch_windows() { return 0; }
      startup_gate() {
        app_identity=$(row_identity "$(row_for "$(process_list)" "$launcher")")
        : > "$E/stop-request"
      }
      host_command() { "$@"; }
      ps() {
        local row_state='' zombie_state=''
        if [[ $* == *stat=* ]]; then row_state='S '; zombie_state='Z '; fi
        print "\${row_state}1 0 0 Tue Dec 29 10:01:36 2026 init"
        print "\${row_state}1286 1 -2 Mon Dec 21 11:19:15 2026 nobody-daemon"
        print "\${row_state}\${supervisor_pid:-41234} 1 $UID Tue Dec 29 10:01:36 2026 fixture-supervisor"
        if [[ $fixture_mode == 'a changed command before' && -e $E/stopping.time ]]; then
          print "\${row_state}51234 $supervisor_pid $UID Tue Dec 29 10:01:37 2026 secret-program"
        elif [[ ! -e $E/term-delivered ]]; then
          print "\${row_state}51234 $supervisor_pid $UID Tue Dec 29 10:01:37 2026 fixture-app"
        else
          case $fixture_mode in
            zombie|'live after zombie')
              if [[ ! -e $E/zombie-observed ]]; then
                : > "$E/zombie-observed"
                print "\${zombie_state}51234 1 $UID Tue Dec 29 10:01:37 2026 (fixture-app)"
              elif [[ $fixture_mode == 'live after zombie' ]]; then
                print "\${row_state}51234 1 $UID Tue Dec 29 10:01:37 2026 fixture-app"
              fi ;;
            'exiting name')
              # A normal state letter: the process ended while ps was still reading the list.
              print scan >> "$E/exit-scans"
              (( $(wc -l < "$E/exit-scans") > 4 )) || print "\${row_state}51234 1 $UID Tue Dec 29 10:01:37 2026 (fixture-app)" ;;
            'another program') print "\${row_state}51234 1 $UID Tue Dec 29 10:01:37 2026 secret-program" ;;
            'persistent zombie') print "\${zombie_state}51234 1 $UID Tue Dec 29 10:01:37 2026 (fixture-app)" ;;
            'partial row') print "\${zombie_state}51234 1 $UID Tue Dec 29 10:01:37 2026 " ;;
            'reused PID') print "\${zombie_state}51234 1 $UID Tue Dec 29 10:01:39 2026 (other)" ;;
          esac
        fi
        return 0
      }
      kill() {
        [[ $1 != -0 ]] || { builtin kill "$@"; return; }
        print -r -- "$*" >> "$E/attempted-signals"
        [[ $1 == -TERM && $2 == 51234 && ! -e $E/term-delivered ]] || return 99
        : > "$E/term-delivered"
      }
      APP_RESERVE=2 EXIT_RESERVE=0.5 LOCK_RESERVE=0.5
      qa_main start trial --approval fixture --hidden --total-max 4
      print -r -- "start exit $?"
      qa_main stop trial
      print -r -- "stop exit $?"
    `
    const { stdout } = await exec('zsh', ['-f', '-c', command, 'qa-test', cli, afterTerm], { cwd: dir, timeout: 8000 })
    const record = await readFile(join(evidence, 'cleanup.txt'), 'utf8')
    if (afterTerm === 'a changed command before') {
      await assert.rejects(readFile(join(evidence, 'attempted-signals')), { code: 'ENOENT' })
    } else {
      assert.equal(await readFile(join(evidence, 'attempted-signals'), 'utf8'), '-TERM 51234\n')
    }
    assert.doesNotMatch(record, /check=.*secret-program|secret-program.*check=/)
    if (afterTerm === 'zombie' || afterTerm === 'exiting name') {
      assert.match(stdout, /^start exit 0\nstop exit 0\n$/, record)
      assert.match(record, afterTerm === 'zombie' ? /App exit awaiting reap .*state=Z/
        : /App exit in progress \(pid=51234 parent=1 uid=\d+ state=S start=Tue Dec 29 10:01:37 2026 check=exiting-name\)/)
      assert.match(record, /App exit confirmed/)
      assert.equal(await readFile(join(evidence, 'state'), 'utf8'), 'clean\n')
      assert.ok(await lstat(join(evidence, 'removed')))
    } else {
      assert.match(stdout, /^start exit 3\nstop exit 1\n$/, record)
      const problem = {
        'reused PID': /App PID identity changed/,
        'live after zombie': /App PID returned to a live state after exit/,
        'another program': /limit exceeded.* state=S .* check=other-program\)/,
        'a changed command before': /App PID identity changed \(.* check=other-program\)/,
        'persistent zombie': /limit exceeded.* \(pid=51234 parent=1 uid=\d+ state=Z start=Tue Dec 29 10:01:37 2026 check=awaiting-reap\)/,
      }[afterTerm] ?? /limit exceeded.* check=fields\)/
      assert.match(record, problem)
      assert.equal(await readFile(join(evidence, 'state'), 'utf8'), 'unresolved\n')
      await assert.rejects(lstat(join(evidence, 'removed')), { code: 'ENOENT' })
    }
  })
}

for (const mode of [
  'killed supervisor', 'inactive historical run', 'reused supervisor PID', 'reused app PID',
  'active supervisor', 'unreaped supervisor', 'unreadable scan', 'partial scan', 'malformed UID', 'nobody process in root',
  'replaced root', 'missing identity', 'held owner lock', 'held case lock',
  'exiting descendant', 'surviving descendant', 'unsettled descendant', 'reused descendant PID',
  'renamed descendant', 'service exiting by itself', 'slow service removal', 'reused service PID',
  'recycled app root exits', 'recycled service root exits',
]) {
  test(`S3: discard after ${mode} checks recorded ownership`, { skip: process.platform !== 'darwin' }, async t => {
    const { dir, call, sha } = await fixture(t)
    const evidence = await readyFixture(dir, sha)
    const root = await mkdtemp('/private/tmp/ass3m-qa.')
    const id = await lstat(root, { bigint: true })
    t.after(async () => {
      const current = await lstat(root, { bigint: true }).catch(error => {
        if (error.code !== 'ENOENT') throw error
      })
      if (current?.ino === id.ino && current.dev === id.dev && current.uid === id.uid) {
        await rm(root, { recursive: true })
      }
    })
    const inode = mode === 'replaced root' ? id.ino + 1n : id.ino
    await writeFile(join(evidence, 'root'), `${root}\n${id.dev}:${inode}:${id.uid}:700\n`)
    await writeFile(join(evidence, 'approval'), 'fixture\n')
    await writeFile(join(evidence, 'launch.time'), '1\n')
    await writeFile(join(evidence, 'supervisor'), '41234 501 Tue Dec 29 10:01:36 2026 fixture-supervisor\n')
    await writeFile(join(evidence, 'app-identity'), `51234 501 Tue Dec 29 10:01:37 2026 ${root}/fixture-app\n`)
    await writeFile(join(evidence, 'live-before.txt'), '{"pid":2,"runtime":"live"}\n2 501 Tue Dec 29 10:01:36 2026 live\n')
    await writeFile(join(evidence, 'live-before.ports'), '{"live":[[4,"0.0.0.0",6768]],"private":[]}')
    await writeFile(join(evidence, 'state'), 'unresolved\n')
    await writeFile(join(evidence, 'runner-sha'), '5c7c08541e1a368501f10d389b874b7664bb5d03\n')
    await writeFile(join(evidence, 'supervisor-exit'), '3\n')
    await writeFile(join(evidence, 'stopping.time'), '1\n')
    await writeFile(join(evidence, 'cleanup.txt'), 'Initial shutdown was unresolved.\n')
    if (mode === 'inactive historical run') await writeFile(join(evidence, 'app-exit.time'), '3\n')
    if (mode === 'missing identity') await writeFile(join(evidence, 'app-identity'), '')
    const command = `
      source "$1"; shift
      fixture_mode=$1; shift
      desktop_preflight() { return 0; }
      bundle_version() { print 1.4.324; }
      live_record() { cp "$E/live-before.txt" "$E/live-after.txt"; }
      host_command() { "$@"; }
      launchctl() {
        local label=com.stablyai.orca.terminal.$(print -rn -- "$root/profile" | shasum -a 256 | cut -c1-16).v75
        case $1 in
          list)
            print 'PID Status Label'
            [[ $fixture_mode == *service* ]] || return 0
            [[ $fixture_mode != 'recycled service root exits' || ! -e $E/signal-delivered ]] || return 0
            if [[ -e $E/service-removed ]]; then
              # The real bootout returns before the job leaves the list.
              print list >> "$E/lists-after-removal"
              (( $(wc -l < "$E/lists-after-removal") <= 3 )) && [[ $fixture_mode == slow* ]] || return 0
            fi
            print "51236 0 $label" ;;
          print) print -rl "$2 = {" "  program = $root/profile/daemon-host/host" '  pid = 51236' '}' ;;
          bootout) print -r -- "$2" >> "$E/service-removed" ;;
        esac
      }
      lsof() { print -rl p2 u501 f1 tIPv4 'n*:6768'; }
      fixture_register() { [[ $1 == -dump ]] && print 'path: /Applications/Unrelated.app (0x1)'; }
      LSREGISTER=fixture_register
      ps() {
        [[ $fixture_mode != 'unreadable scan' ]] || return 1
        local state=''
        [[ $* != *stat=* ]] || state='S '
        print "\${state}1 0 0 Tue Dec 29 10:01:36 2026 init"
        # macOS ps prints UIDs as signed integers, so nobody is -2
        print "\${state}1286 1 -2 Mon Dec 21 11:19:15 2026 nobody-daemon"
        print "\${state}2 1 501 Tue Dec 29 10:01:36 2026 live"
        print "\${state}61234 1 501 Tue Dec 29 10:01:38 2026 foreign"
        [[ $fixture_mode != 'reused supervisor PID' ]] || print "\${state}41234 1 501 Tue Dec 29 10:01:38 2026 foreign-supervisor"
        case $fixture_mode in
          'active supervisor') print "\${state}41234 1 501 Tue Dec 29 10:01:36 2026 fixture-supervisor" ;;
          'unreaped supervisor') print 'Z 41234 1 501 Tue Dec 29 10:01:36 2026 (fixture-supervisor)' ;;
          'partial scan') print "\${state}41234 1 501" ;;
          'malformed UID') print "\${state}71234 1 - Tue Dec 29 10:01:36 2026 foreign" ;;
          'nobody process in root') print "\${state}71234 1 -2 Tue Dec 29 10:01:36 2026 $root/helper" ;;
        esac
        if [[ $fixture_mode == recycled* ]]; then
          local parent=1
          if [[ ! -e $E/recycled-root-sampled && -z $state ]]; then
            : > "$E/recycled-root-sampled"
            parent=51234
            [[ $fixture_mode != *service* ]] || parent=51236
            print "$parent 1 501 Tue Dec 29 10:01:39 2026 foreign-root"
          fi
          [[ -e $E/descendant-signalled ]] || print "$state""51235 $parent 501 Tue Dec 29 10:01:40 2026 foreign-child"
          [[ $fixture_mode == *service* && ! -e $E/signal-delivered ]] &&
            print "$state""51234 1 501 Tue Dec 29 10:01:37 2026 $root/fixture-app"
          return 0
        fi
        if [[ $fixture_mode == *descendant* ]]; then
          local exiting='' unreaped='' scans=0
          if [[ -n $state ]]; then exiting='?E ' unreaped='Z '; fi
          [[ $fixture_mode != renamed* ]] || exiting=$state unreaped=$state
          if [[ -e $E/signal-delivered && ( $fixture_mode != surviving* || -e $E/descendant-signalled ) ]]; then
            print scan >> "$E/descendant-scans"
            scans=$(wc -l < "$E/descendant-scans")
          fi
          if (( ! scans )); then
            print "\${state}51235 51234 501 Tue Dec 29 10:01:38 2026 $root/helper"
          elif (( scans <= 5 )) || [[ $fixture_mode == unsettled* ]]; then
            print "\${exiting}51235 1 501 Tue Dec 29 10:01:38 2026 (helper)"
          elif [[ $fixture_mode == reused* ]]; then
            print "\${state}51235 1 501 Tue Dec 29 10:02:00 2026 foreign-reuse"
          elif (( scans <= 9 )); then
            print "\${unreaped}51235 1 501 Tue Dec 29 10:01:38 2026 <defunct>"
          fi
        fi
        if [[ $fixture_mode == *service* && ! -e $E/service-signalled ]]; then
          local service="51236 1 501 Tue Dec 29 10:01:38 2026" scans=0
          if [[ -e $E/signal-delivered && $fixture_mode != slow* ]]; then
            print scan >> "$E/service-scans"
            scans=$(wc -l < "$E/service-scans")
          fi
          if (( ! scans )); then
            print "\${state}$service $root/profile/daemon-host/host --socket $root/profile/daemon/s"
          elif [[ $fixture_mode == reused* ]]; then
            print "\${state}51236 1 501 Tue Dec 29 10:02:00 2026 foreign-reuse"
          elif (( scans <= 5 )); then
            print "\${state}$service (host)"
          fi
        fi
        if [[ ! -e $E/signal-delivered && $fixture_mode != ('inactive historical run'|'nobody process in root') ]]; then
          if [[ $fixture_mode == 'reused app PID' ]]; then
            print "\${state}51234 1 501 Tue Dec 29 10:01:39 2026 foreign-app"
          else
            print "\${state}51234 1 501 Tue Dec 29 10:01:37 2026 $root/fixture-app"
          fi
        fi
      }
      kill() {
        print -r -- "$*" >> "$E/signal-attempts"
        if [[ $1 == -TERM && $2 == 51235 && $fixture_mode == (surviving*|recycled*) ]]; then : > "$E/descendant-signalled"; return; fi
        if [[ $1 == -TERM && $2 == 51236 && $fixture_mode == slow* ]]; then : > "$E/service-signalled"; return; fi
        [[ $1 == -TERM && $2 == 51234 && $fixture_mode == ('killed supervisor'|*descendant*|*service*) ]] || return 98
        : > "$E/signal-delivered"
      }
      [[ $fixture_mode != unsettled* ]] || CLEANUP_MAX=1
      case $fixture_mode in
        'held owner lock'|'held case lock')
          zmodload zsh/system
          lock_file=owner.lock
          [[ $fixture_mode != 'held case lock' ]] || lock_file=case.lock
          zsystem flock -t 0 -f holder "$PWD/.flow/test/evidence/trial/$lock_file" || exit 90 ;;
      esac
      qa_main "$@"
    `
    const result = exec('zsh', ['-f', '-c', command, 'qa-test', cli, mode, 'discard', 'trial'], { cwd: dir, timeout: 10000 })
    const settled = {
      'exiting descendant': '-TERM 51234\n', 'renamed descendant': '-TERM 51234\n',
      'surviving descendant': '-TERM 51234\n-TERM 51235\n',
      'service exiting by itself': '-TERM 51234\n', 'slow service removal': '-TERM 51234\n-TERM 51236\n',
    }[mode]
    if (settled) {
      await result
      assert.equal(await readFile(join(evidence, 'state'), 'utf8'), 'clean\n')
      assert.equal(await readFile(join(evidence, 'signal-attempts'), 'utf8'), settled)
      if (mode.includes('service')) {
        assert.match(await readFile(join(evidence, 'service-removed'), 'utf8'), /^gui\/\d+\/com\.stablyai\.orca\.terminal\.[0-9a-f]{16}\.v75\n$/)
      }
      await assert.rejects(lstat(root), { code: 'ENOENT' })
    } else if (mode.startsWith('recycled ')) {
      await result.then(
        () => assert.fail('cleanup accepted a recycled root'),
        error => assert.ok(error.code === 3 && !error.killed),
      )
      assert.equal(await readFile(join(evidence, 'state'), 'utf8'), 'unresolved\n')
      assert.match(await readFile(join(evidence, 'cleanup.txt'), 'utf8'), /Shutdown (app|service) root identity changed/)
      await assert.rejects(lstat(join(evidence, 'descendant-signalled')), { code: 'ENOENT' })
      await assert.rejects(lstat(join(evidence, 'service-removed')), { code: 'ENOENT' })
      assert.equal((await lstat(root, { bigint: true })).ino, id.ino)
    } else if (mode === 'reused service PID') {
      await assert.rejects(result, error => error.code === 3 && !error.killed)
      const record = await readFile(join(evidence, 'cleanup.txt'), 'utf8')
      assert.match(record, /Service process unverified \(pid=51236 parent=1 uid=501 state=S start=Tue Dec 29 10:02:00 2026 check=start\)/)
      assert.equal(await readFile(join(evidence, 'state'), 'utf8'), 'unresolved\n')
      assert.equal(await readFile(join(evidence, 'signal-attempts'), 'utf8'), '-TERM 51234\n')
      await assert.rejects(readFile(join(evidence, 'service-removed')), { code: 'ENOENT' })
      assert.equal((await lstat(root, { bigint: true })).ino, id.ino)
    } else if (mode === 'unsettled descendant' || mode === 'reused descendant PID') {
      await assert.rejects(result, error => error.code === 3 && !error.killed)
      const record = await readFile(join(evidence, 'cleanup.txt'), 'utf8')
      assert.match(record, mode === 'unsettled descendant'
        ? /limit exceeded: descendant exit unverified \(pid=51235 parent=1 uid=501 state=\?E start=Tue Dec 29 10:01:38 2026 check=state\)/
        : /Descendant PID identity changed \(pid=51235 parent=1 uid=501 state=S start=Tue Dec 29 10:02:00 2026 check=start\)/)
      assert.doesNotMatch(record, /foreign-reuse/)
      assert.equal(await readFile(join(evidence, 'state'), 'utf8'), 'unresolved\n')
      assert.equal(await readFile(join(evidence, 'signal-attempts'), 'utf8'), '-TERM 51234\n')
      assert.equal((await lstat(root, { bigint: true })).ino, id.ino)
    } else if (mode === 'killed supervisor') {
      await result
      const { stdout } = await call('report', 'trial')
      assert.match(stdout, /^App: unavailable, end not recorded$/m)
      assert.match(stdout, /^Cleanup: unavailable, end not recorded$/m)
      assert.match(stdout, /^Recovery cleanup: \d s$/m)
      assert.equal(await readFile(join(evidence, 'state'), 'utf8'), 'clean\n')
      assert.equal(await readFile(join(evidence, 'signal-attempts'), 'utf8'), '-TERM 51234\n')
      assert.match(await readFile(join(evidence, 'cleanup.txt'), 'utf8'), /App exit confirmed/)
      await assert.rejects(lstat(root), { code: 'ENOENT' })
    } else if (mode === 'inactive historical run') {
      await result
      assert.match((await call('report', 'trial')).stdout, /^App: 2 s$/m)
      assert.equal(await readFile(join(evidence, 'state'), 'utf8'), 'clean\n')
      await assert.rejects(readFile(join(evidence, 'signal-attempts')), { code: 'ENOENT' })
      await assert.rejects(lstat(root), { code: 'ENOENT' })
    } else {
      const diagnostic = {
        'reused supervisor PID': /supervisor PID identity changed \(pid=41234 .* check=start\)$/m,
        'active supervisor': /supervisor is still active/,
        'unreaped supervisor': /supervisor exit is awaiting reap/,
        'unreadable scan': /cannot verify supervisor absence/,
        'partial scan': /cannot verify supervisor absence.* \(pid=41234 parent=1 uid=501 state=S start=invalid check=fields\)$/m,
        'malformed UID': /cannot verify supervisor absence.* \(pid=71234 parent=1 uid=invalid state=S start=Tue Dec 29 10:01:36 2026 check=uid\)$/m,
        'replaced root': /private root identity could not be verified/,
        'missing identity': /required launch evidence is missing/,
        'held owner lock': /cannot acquire owner lock/,
        'held case lock': /cannot acquire case lock/,
      }[mode]
      await assert.rejects(result, asyncError => {
        assert.equal(asyncError.code, 3)
        assert.equal(asyncError.stdout, '')
        assert.ok(!asyncError.killed)
        if (diagnostic) assert.match(asyncError.stderr, diagnostic)
        return true
      })
      assert.equal((await lstat(root, { bigint: true })).ino, id.ino)
      if (mode === 'nobody process in root') {
        const record = await readFile(join(evidence, 'cleanup.txt'), 'utf8')
        assert.match(record, /App exit confirmed/)
        assert.match(record, /private root still in use \(pid=71234 parent=1 uid=-2 state=S start=Tue Dec 29 10:01:36 2026 check=private-root\)/)
        assert.doesNotMatch(record, /helper/)
      }
      if (mode === 'reused app PID') {
        const record = await readFile(join(evidence, 'cleanup.txt'), 'utf8')
        assert.match(record, /App PID identity changed \(pid=51234 parent=1 uid=501 state=S start=Tue Dec 29 10:01:39 2026 check=start\)$/m)
      }
      await assert.rejects(readFile(join(evidence, 'signal-attempts')), { code: 'ENOENT' })
      if (diagnostic) {
        assert.equal(await readFile(join(evidence, 'state'), 'utf8'), 'unresolved\n')
        assert.equal(await readFile(join(evidence, 'cleanup.txt'), 'utf8'), 'Initial shutdown was unresolved.\n')
      }
    }
  })
}

for (const [mode, exitCode] of [['closed', 0], ['wildcard', 3], ['partial', 3]]) {
  test(`S3: app-free discard with a ${mode} listener snapshot`, { skip: process.platform !== 'darwin' }, async t => {
    const { dir, sha } = await fixture(t)
    const evidence = await readyFixture(dir, sha)
    const root = join(dir, 'owned')
    const bundle = join(root, 'Orca.app/Contents/Frameworks/Orca Helper.app')
    await mkdir(bundle, { recursive: true })
    await writeFile(join(evidence, 'state'), 'prepared\n')
    await writeFile(join(evidence, 'live-before.txt'), '{"pid":2,"runtime":"live"}\n2 501 Tue Dec 29 10:01:36 2026 live\n')
    await writeFile(join(evidence, 'live-before.ports'), '{"live":[[4,"0.0.0.0",6768],[4,"127.0.0.1",41001]],"private":[]}')
    const command = `
      source "$1"; shift
      fixture_mode=$1; shift
      desktop_preflight() { return 0; }
      read_root() { root=$PWD/owned; }
      verify_root() { [[ $root == "$PWD/owned" && -d $root && ! -L $root ]]; }
      ps() {
        local state=''
        [[ $* != *stat=* ]] || state='S '
        print "\${state}1 0 0 Tue Dec 29 10:01:36 2026 init"
        print "\${state}1286 1 -2 Mon Dec 21 11:19:15 2026 nobody-daemon"
        print "\${state}2 1 501 Tue Dec 29 10:01:36 2026 live"
        print "\${state}3 1 501 Tue Dec 29 10:01:36 2026 foreign"
      }
      lsof() {
        print -rl p2 u501 f1 tIPv4 'n*:6768'
        if [[ $fixture_mode == wildcard ]]; then print -rl p3 u501 f2 tIPv6 'n*:41001'; fi
        [[ $fixture_mode != partial ]]
      }
      launchctl() {
        [[ $1 == list ]] || return 98
        print 'PID Status Label'
      }
      fake_register() {
        case $1 in
          -dump)
            print 'path: /Applications/Unrelated.app (0x1)'
            [[ -e $E/unregistered ]] || print -r -- "path: $root/Orca.app/Contents/Frameworks/Orca Helper.app (0x2)" ;;
          -u) print -r -- "$2" > "$E/unregistered" ;;
          *) return 97 ;;
        esac
      }
      LSREGISTER=fake_register
      live_record() { cp "$E/live-before.txt" "$E/live-after.txt"; }
      qa_main "$@"
    `
    const result = exec('zsh', ['-f', '-c', command, 'qa-test', cli, mode, 'discard', 'trial'], { cwd: dir, timeout: 10000 })
    if (exitCode) {
      await assert.rejects(result, error => error.code === exitCode)
      assert.equal(await readFile(join(evidence, 'state'), 'utf8'), 'unresolved\n')
      await assert.rejects(readFile(join(evidence, 'unregistered')))
    } else {
      await result
      assert.equal(await readFile(join(evidence, 'state'), 'utf8'), 'clean\n')
      assert.equal(await readFile(join(evidence, 'unregistered'), 'utf8'), `${bundle}\n`)
      assert.match(await readFile(join(evidence, 'listeners.log'), 'utf8'), /loopback endpoint absent at scan/)
    }
  })
}
