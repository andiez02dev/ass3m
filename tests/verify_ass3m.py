#!/usr/bin/env python3
"""Check the script → Orca boundary without opening UI or calling a model."""
import errno
import json
import os
import re
from pathlib import Path
import shutil
import stat
import subprocess
import tempfile
import sys

REPO = Path(__file__).resolve().parent.parent
ROOT = REPO / 'ass3m'   # runtime folder, installed as ~/.orca/ass3m/runtime/


def roles_and_skills(repo):
    """Extension contract: models.conf roles match the role files; every skill folder is complete."""
    keys = re.findall(r'^([A-Z][A-Z0-9_]*)_(AGENT|MODEL|EFFORT)=\S', (repo / 'ass3m/models.conf').read_text(), re.M)
    roles = {r.lower() for r, _ in keys}
    for role in roles:
        assert sorted(k for r, k in keys if r.lower() == role) == ['AGENT', 'EFFORT', 'MODEL'], ('incomplete models.conf role', role)
    # A role heading names its file stem, with up to one qualifier before it.
    files = {p.stem for p in (repo / 'agents/ass3m').glob('*.md')
             if re.match(rf'# ASS3M — (?:\w+ )?{re.escape(p.stem)}\b', p.read_text(), re.I)}
    assert roles == files, ('models.conf roles != role files (agents/ass3m/<role>.md opening "# ASS3M — <Role>")',
                            sorted(roles), sorted(files))
    # Every role but the Lead starts from a request: its template opens by pointing to the role file
    # (the line `ass3m start` checks; backticks optional).
    for role in roles - {'lead'}:
        t = repo / f'agents/ass3m/{role}-request.template.md'
        first = t.read_text().split('\n', 1)[0].replace('`', '') if t.exists() else ''
        assert first == f'Read ~/.agents/ass3m/{role}.md before anything else.', ('request template must open with its role file', role)
    for d in sorted(p for p in (repo / 'skills').iterdir() if p.is_dir()):
        front = re.match(r'---\n(.*?)\n---\n', (d / 'SKILL.md').read_text(), re.S)
        meta = dict(re.findall(r'^(\w+):[ \t]*(.*)$', front.group(1), re.M)) if front else {}
        assert meta.get('name') == d.name and meta.get('description', '').strip(), ('SKILL.md needs name = folder and a description', d.name)
        policy = (d / 'agents/openai.yaml').read_text() if (d / 'agents/openai.yaml').exists() else ''
        assert re.search(r'^policy:\n  allow_implicit_invocation: (true|false)$', policy, re.M), ('no explicit Codex invocation policy', d.name)
    return roles

STUB = '''#!/usr/bin/env python3
import json, os, pathlib, sys
if sys.argv[1:3] == ['plugin', 'list']:
    print(json.dumps({'ok': True, 'result': {'plugins': []}}))
    sys.exit(0)
log = pathlib.Path(os.environ['ASS3M_CALL_LOG'])
prior = log.read_text().splitlines() if log.exists() else []
with log.open('a') as f: f.write(json.dumps(sys.argv[1:]) + chr(10))
mode = os.environ.get('ASS3M_MODE') if len(prior) + 1 == int(os.environ.get('ASS3M_FAIL_AT', '1')) else ''
if mode == 'exit': sys.exit(7)
if mode == 'bad-json': print('not JSON')
elif mode == 'no-handle': print(json.dumps({'ok': True, 'result': {}}))
elif mode == 'refused': print(json.dumps({'ok': False, 'result': {'handle': 'term_false'}}))
else: print(json.dumps({'ok': True, 'result': {'handle': 'term_' + str(len(prior) + 1)}}))
'''

with tempfile.TemporaryDirectory(prefix='ass3m-check-') as tmp:
    sandbox = Path(tmp).resolve()
    env = os.environ.copy()
    def fresh_install_home():
        return Path(tempfile.mkdtemp(prefix='install-', dir=sandbox))

    def run_install(install_home, *args, checkout=REPO, extra_env=None):
        return subprocess.run(['zsh', str(checkout / 'install.sh'), *args], cwd=sandbox,
                              env=dict(env, HOME=str(install_home), **(extra_env or {})), capture_output=True, text=True)

    def upgrade(producer, mode):
        old = fresh_install_home()
        original = old / '.agents/AGENTS.md'
        original.parent.mkdir()
        original.write_text('private instructions')
        profile = old / '.agents/mergecraft-repos/project.md'
        profile.parent.mkdir()
        profile.write_text('private profile')
        receipt = old / '.mergecraft-install/state.json'
        result = run_install(old, *mode, checkout=producer)
        assert result.returncode == 0, result.stderr
        before = receipt.read_bytes()
        assert '--migrate' in run_install(old, '--status').stderr
        for command in ([REPO / 'bin/ass3m', 'doctor'], [ROOT / 'layout.sh', old]):
            probe = subprocess.run(command, cwd=old, env=dict(env, HOME=str(old), PATH='/usr/bin:/bin'),
                                   capture_output=True, text=True)
            assert probe.returncode and '--migrate' in probe.stderr, probe
        config = old / '.orca/mergecraft/models.conf'
        launcher = old / '.local/bin/ass3m'
        saved = config.read_bytes()
        def model():
            return subprocess.check_output([launcher, 'model', 'builder'], cwd=old, env=dict(env, HOME=str(old)))
        try:
            config.write_bytes(saved + b"\nBUILDER_MODEL='custom/id'\n")
            expected = model()
            assert b'custom/id' in expected
            prior_status = run_install(old, '--status', checkout=producer)
            if mode:
                assert prior_status.returncode and 'changed or missing managed entry' in prior_status.stderr, prior_status
            else:
                assert prior_status.returncode == 0, prior_status
            result = run_install(old, '--migrate')
            assert result.returncode == 0, result.stderr
            if producer.name == 'V070':
                assert result.stdout.split()[2] == 'v0.7.0', result
            key = result.stdout.split()[1]
            assert (old / '.orca/ass3m/models.conf').read_bytes() == saved + b"\nBUILDER_MODEL='custom/id'\n"
            assert not os.path.lexists(old / '.local/bin/mergecraft')
            assert launcher.is_symlink() == (not mode) and model() == expected
            assert run_install(old, '--status').returncode == 0
            assert original.read_text() == 'private instructions'
            assert (old / '.agents/ass3m-repos/project.md').read_text() == 'private profile'
            journal = old / '.ass3m-install/migration.json'
            committed = journal.stat()
            assert run_install(old, '--migrate').returncode == 0 and journal.stat() == committed
            undo = run_install(old, '--rollback-migration', key)
            assert undo.returncode == 0, undo.stderr
            assert receipt.read_bytes() == before and model() == expected
            restored_status = run_install(old, '--status', checkout=producer)
            assert (restored_status.returncode, restored_status.stdout, restored_status.stderr) == (
                prior_status.returncode, prior_status.stdout, prior_status.stderr), restored_status
            assert run_install(old, '--rollback-migration', key).returncode == 0
            print('PASS: upgrade and reverse', producer.name, mode, key)
        finally:
            if not mode:
                (producer / 'mergecraft/models.conf').write_bytes(saved)

    h = fresh_install_home()
    intent = h / '.ass3m-install/migration.intent'
    intent.parent.mkdir()
    for damaged in (b'', b'{"phase":', b'[]'):
        intent.write_bytes(damaged)
        for probe in (run_install(h, '--status'), run_install(h, '--migrate'),
                      subprocess.run([REPO / 'bin/ass3m', 'doctor'], cwd=h, env=dict(env, HOME=str(h)),
                                     capture_output=True, text=True)):
            assert probe.returncode and str(intent) in probe.stderr and 'preserve' in probe.stderr.lower(), probe
            assert 'Traceback' not in probe.stderr and intent.read_bytes() == damaged
        assert subprocess.check_output([REPO / 'bin/ass3m', 'help'], cwd=h, env=dict(env, HOME=str(h))).startswith(b'Usage:')
    print('PASS: damaged intent preserved with recovery guidance and accessible help')

    if os.environ.get('ASS3M_TEST_V070'):
        release = Path(env['ASS3M_TEST_V070'])
        for mode in [(), ('--copy',), ('--copy', '--plugin')]:
            h = fresh_install_home()
            assert run_install(h, *mode, checkout=release).returncode == 0
            key = run_install(h, '--migrate').stdout.split()[1]
            assert run_install(h, '--rollback-migration', key).returncode == 0
            remove = ['--uninstall'] + (['--plugin'] if '--plugin' in mode else [])
            assert run_install(h, *remove, checkout=release).returncode == 0
            private = h / '.ass3m-install'
            history = private / 'migration.json'
            original = history.read_bytes()
            archive = h / '.ass3m-backups' / ('migration-' + key) / 'models.conf'
            saved = archive.read_bytes()
            stray = private / 'other'
            stray.write_text('personal')
            assert run_install(h, *mode).returncode != 0 and stray.read_text() == 'personal'
            stray.unlink()
            history.write_bytes(original[:-1])
            assert run_install(h, *mode).returncode != 0 and history.read_bytes() == original[:-1]
            history.write_bytes(original)
            status = run_install(h, '--status')
            assert 'missing model settings' in status.stderr and 'unrecognized' not in status.stderr, status
            preview = run_install(h, '--copy', '--plugin', '--dry-run')
            assert preview.returncode == 0 and json.loads(preview.stdout.splitlines()[-1])['state'] == 'missing', preview
            result = run_install(h, *mode)
            assert result.returncode == 0 and run_install(h, '--status').returncode == 0, result
            assert history.read_bytes() == original and archive.read_bytes() == saved
            print('PASS: native reinstall after rollback and old removal', mode)
        h = fresh_install_home()
        (h / '.ass3m-install').mkdir()
        assert run_install(h, '--copy').returncode == 0
        print('PASS: empty private directory allows terminal install')

        for setup_remove, edit in [(True, False), (False, True), (True, True)]:
            h = fresh_install_home()
            assert run_install(h, '--copy', checkout=release).returncode == 0
            skill = h / '.claude/skills/tdd'
            if edit:
                (skill / 'SKILL.md').write_text('personal edit')
            removed = run_install(h, '--uninstall', *(['--plugin'] if setup_remove else []), checkout=release)
            assert removed.returncode == int(edit), removed
            receipt = h / '.mergecraft-install/state.json'
            before = receipt.read_bytes()
            retained = {h / name for name in json.loads(before)['owned']}
            assert (skill in retained) == edit and ((h / '.agents/AGENTS.md') in retained) == setup_remove
            original = {p: p.lstat().st_ino for p in retained}
            preview = run_install(h, '--copy', '--plugin', '--dry-run')
            assert preview.returncode == 0 and json.loads(preview.stdout.splitlines()[-1])['state'] == 'missing', preview
            assert not any(Path(change['path']) in retained for change in json.loads(preview.stdout.splitlines()[-1])['changes'])
            assert 'removed' in run_install(h, '--migrate').stderr
            for mode in [('--copy',), (), ('--copy', '--plugin')]:
                result = run_install(h, *mode)
                assert result.returncode == 0 and run_install(h, '--status').returncode == 0, result
                assert receipt.read_bytes() == before and {p: p.lstat().st_ino for p in retained} == original
                assert not retained.intersection(h / name for name in json.loads((h / '.ass3m-install/state.json').read_bytes())['owned'])
                if edit:
                    assert (skill / 'SKILL.md').read_text() == 'personal edit'
                assert subprocess.check_output([h / '.local/bin/ass3m', 'model', 'builder'], cwd=h, env=dict(env, HOME=str(h)))
                run_install(h, '--uninstall')
            launcher = h / '.local/bin/ass3m'
            launcher.write_text('foreign')
            refused = subprocess.run([REPO / 'bin/ass3m', 'model', 'builder'], cwd=h,
                                     env=dict(env, HOME=str(h)), capture_output=True, text=True)
            assert refused.returncode and str(launcher) in refused.stderr, refused
            assert run_install(h, '--copy').returncode and launcher.read_text() == 'foreign'
            print('PASS: native reinstall preserves retained v3 instructions and edited skills', setup_remove, edit)

        h = fresh_install_home()
        assert run_install(h, '--copy', checkout=release).returncode == 0
        receipt = h / '.mergecraft-install/state.json'
        active = receipt.read_bytes()
        skill = h / '.claude/skills/tdd'
        (skill / 'SKILL.md').write_text('private')
        assert run_install(h, '--uninstall', checkout=release).returncode == 1
        before = receipt.read_bytes()
        def reject_reinstall():
            saved = receipt.read_bytes()
            for result in (run_install(h, '--status'), run_install(h, '--copy'),
                           subprocess.run([ROOT / 'layout.sh', h], cwd=h, env=dict(env, HOME=str(h), PATH='/usr/bin:/bin'),
                                          capture_output=True, text=True),
                           subprocess.run([REPO / 'bin/ass3m', 'model', 'builder'], cwd=h,
                                          env=dict(env, HOME=str(h)), capture_output=True, text=True)):
                assert result.returncode and str(receipt) in result.stderr and '--migrate' not in result.stderr, result
            preview = run_install(h, '--copy', '--plugin', '--dry-run')
            assert 'legacy' == json.loads(preview.stdout)['state'] and '--migrate' not in preview.stdout, preview
            assert not (h / '.ass3m-install').exists() and receipt.read_bytes() == saved
        for bad in (active, b'{"version":', json.dumps(dict(json.loads(before), pending={'args': ['--uninstall']})).encode()):
            receipt.write_bytes(bad)
            reject_reinstall()
        receipt.write_bytes(before)
        launcher = h / '.local/bin/ass3m'
        launcher.symlink_to(h / '.local/bin/mergecraft')
        reject_reinstall()
        launcher.unlink()
        moved = h / 'personal-skill'
        skill.parent.rename(moved)
        skill.parent.symlink_to(moved)
        reject_reinstall()
        skill.parent.unlink()
        moved.rename(skill.parent)
        print('PASS: stale core, damaged, pending and unsafe v3 paths block native writes')

        # A removed v3 skill is personal even when renamed, replaced or deleted.
        skill.rename(moved)
        assert run_install(h, '--copy').returncode == 0 and not skill.exists()
        shutil.copytree(moved, skill)
        note = skill / 'note'
        note.symlink_to(h / 'notes')
        assert run_install(h, '--copy').returncode == 0 and note.is_symlink()
        assert run_install(h, '--uninstall').returncode == 0 and note.is_symlink()
        # Links inside a personal skill are user data, even into ASS3M paths or back to themselves.
        for target in (h / '.agents/ass3m/lead.md', h / '.orca/ass3m/runtime', note):
            note.unlink()
            note.symlink_to(target)
            for flags in [('--copy',), ('--copy',), ('--uninstall',), ('--copy', '--plugin'), ('--uninstall', '--plugin')]:
                result = run_install(h, *flags)
                assert result.returncode == 0 and os.readlink(note) == str(target), (target, flags, result)
        note.unlink()
        assert run_install(h, '--copy').returncode == 0
        assert (skill / 'SKILL.md').read_text() == 'private' and receipt.read_bytes() == before
        assert '.claude/skills/tdd' not in json.loads((h / '.ass3m-install/state.json').read_bytes())['owned']
        shutil.rmtree(skill)
        assert run_install(h, '--status').returncode == 0
        assert subprocess.check_output([launcher, 'model', 'builder'], cwd=h, env=dict(env, HOME=str(h)))
        stub = h / 'orca'
        stub.write_text(STUB)
        stub.chmod(0o755)
        log = h / 'calls'
        subprocess.run([h / '.orca/ass3m/runtime/layout.sh', h], cwd=h, check=True,
                       env=dict(env, HOME=str(h), PATH=str(h) + ':/usr/bin:/bin', ASS3M_CALL_LOG=str(log)))
        assert 'terminal' in log.read_text()
        print('PASS: removed v3 skills remain personal across native operations, including their links')

        h = fresh_install_home()
        assert run_install(h, '--copy', checkout=release).returncode == 0
        assert run_install(h, '--uninstall', '--plugin', checkout=release).returncode == 0
        old_receipt = h / '.mergecraft-install/state.json'
        before = old_receipt.read_bytes()
        common = h / '.agents/AGENTS.md'
        original = common.read_bytes()
        assert run_install(h, '--copy').returncode == 0 and common.read_bytes() == original
        native = h / '.ass3m-install/state.json'
        saved = native.read_bytes()
        linked = h / 'second-name'
        os.link(common, linked)
        result = run_install(h, '--copy', '--replace-instructions')
        assert result.returncode and str(common) in result.stderr and native.read_bytes() == saved, result
        linked.unlink()
        inode = common.stat().st_ino
        result = run_install(h, '--copy', '--replace-instructions')
        assert result.returncode == 0 and common.read_bytes() == (REPO / 'agents/AGENTS.md').read_bytes(), result
        data = json.loads(native.read_bytes())
        key, = data['backups']
        backup = h / '.ass3m-backups' / key / '.agents/AGENTS.md'
        assert backup.read_bytes() == original and backup.stat().st_ino == inode
        assert data['owned']['.agents/AGENTS.md'][0] == key
        assert run_install(h, '--copy').returncode == run_install(h, '--status').returncode == 0
        assert subprocess.check_output([h / '.local/bin/ass3m', 'model', 'builder'], cwd=h, env=dict(env, HOME=str(h)))
        assert run_install(h, '--restore', key).returncode == 0 and common.read_bytes() == original
        assert run_install(h, '--copy').returncode == 0 and common.read_bytes() == original
        assert '.agents/AGENTS.md' not in json.loads(native.read_bytes())['owned'] and old_receipt.read_bytes() == before
        print('PASS: explicit replacement backs up retained instructions and restore returns them to personal use')

        h = fresh_install_home()
        assert run_install(h, '--copy', checkout=release).returncode == 0
        loose = sandbox / 'group-write'
        shutil.copytree(REPO, loose, ignore=shutil.ignore_patterns('.git', '.flow'))
        (loose / 'skills/tdd').chmod(0o775)
        result = run_install(h, '--migrate', checkout=loose)
        assert result.returncode and 'new release' in result.stderr and 'umask 022' in result.stderr, result
        assert '--copy' not in result.stderr and not (h / '.ass3m-install').exists()
        print('PASS: group-writable new release names its own recovery step')

        for mode in [(), ('--copy',), ('--copy', '--plugin')]:
            h = fresh_install_home()
            old = h / '.agents/mergecraft'
            old.mkdir(parents=True)
            (old / 'personal').write_text('original')
            assert run_install(h, *mode, checkout=release).returncode == 0
            assert subprocess.check_output([REPO / 'bin/ass3m', '--help'], cwd=h, env=dict(env, HOME=str(h))).startswith(b'Usage:')
            remove = ['--uninstall'] + (['--plugin'] if '--plugin' in mode else [])
            assert run_install(h, *remove, checkout=release).returncode == 0
            receipt = h / '.mergecraft-install/state.json'
            saved = receipt.read_bytes()
            key, = json.loads(saved)['backups']
            backup = h / '.mergecraft-backups' / key / '.agents/mergecraft/personal'
            preview = run_install(h, '--copy', '--plugin', '--dry-run')
            assert json.loads(preview.stdout.splitlines()[-1])['state'] == 'missing', preview
            result = run_install(h, *mode)
            assert result.returncode == 0, result
            assert receipt.read_bytes() == saved and backup.read_text() == 'original'
            assert run_install(h, '--status').returncode == 0
            assert subprocess.check_output([h / '.local/bin/ass3m', 'model', 'builder'], cwd=h, env=dict(env, HOME=str(h)))
            subprocess.run(['git', 'init', '-q', h], env=dict(env, HOME=str(h)), check=True)
            layout = subprocess.run([ROOT / 'layout.sh', h], cwd=h, env=dict(env, HOME=str(h), PATH='/usr/bin:/bin'),
                                    capture_output=True, text=True)
            assert 'main checkout' in layout.stderr, layout
            print('PASS: native install after settled v3 removal', mode)

    if os.environ.get('ASS3M_TEST_V060'):
        producer = Path(os.environ['ASS3M_TEST_V060'])
        h = fresh_install_home()
        original = h / '.agents/AGENTS.md'
        original.parent.mkdir()
        original.write_text('keep my private instructions')
        assert run_install(h, '--copy', '--replace-instructions', checkout=producer).returncode == 0
        receipt = h / '.mergecraft-install/state.json'
        ledger = receipt.read_bytes()
        backup_id, = json.loads(ledger)['backups']
        historical = h / '.mergecraft-backups/20240102030405-Ab12xY/.agents/AGENTS.md'
        historical.parent.mkdir(parents=True)
        historical.write_text('historical')
        old_settings = h / '.orca/mergecraft/models.conf'
        saved_settings = old_settings.read_bytes()
        def refuse_upgrade():
            result = run_install(h, '--migrate')
            assert result.returncode and receipt.read_bytes() == ledger, result
            assert not (h / '.ass3m-install').exists()
        assert run_install(h).returncode != 0
        broken = sandbox / 'incomplete-package'
        shutil.copytree(REPO, broken, ignore=shutil.ignore_patterns('.git', '.flow'))
        (broken / 'bin/ass3m').chmod(0o644)
        refused = run_install(h, '--migrate', checkout=broken)
        assert refused.returncode and receipt.read_bytes() == ledger and not (h / '.ass3m-install').exists(), refused
        for operation in (['--copy'], ['--uninstall'], None):
            receipt.write_text(json.dumps(dict(json.loads(ledger), pending={'args': operation})))
            refused = run_install(h, '--migrate')
            assert refused.returncode and 'original source' in refused.stderr and not (h / '.ass3m-install').exists()
        receipt.write_bytes(ledger)
        candidate = h / '.orca/ass3m'
        candidate.mkdir()
        refuse_upgrade()
        candidate.rmdir()
        old_settings.write_text('BUILDER_MODEL=$(touch sentinel)\n')
        refuse_upgrade()
        assert not (sandbox / 'sentinel').exists()
        old_settings.write_bytes(saved_settings)
        busy = old_settings.with_suffix('.conf.lock')
        busy.touch()
        refuse_upgrade()
        busy.unlink()
        extra = old_settings.with_name('unexpected')
        extra.touch()
        refuse_upgrade()
        extra.unlink()
        duplicate = h / 'hardlink'
        os.link(old_settings, duplicate)
        refuse_upgrade()
        duplicate.unlink()
        old_settings.rename(duplicate)
        old_settings.symlink_to(duplicate)
        refuse_upgrade()
        old_settings.unlink()
        duplicate.rename(old_settings)
        other = h / '.agents/skills/tdd'
        other.rename(h / 'other')
        shutil.copytree(h / 'other', other)
        foreign_inode = other.stat().st_ino
        alias = h / '.codex/AGENTS.md'
        alias.unlink()
        alias.symlink_to(h / 'middle')
        (h / 'middle').symlink_to(old_settings)
        refuse_upgrade()
        (h / 'middle').unlink()
        (h / 'middle').write_text('user')
        migrated = run_install(h, '--migrate')
        assert migrated.returncode == 0, migrated.stderr
        key = migrated.stdout.split()[1]
        archive = h / '.ass3m-backups' / ('migration-' + key) / 'legacy'
        recovery = h / 'recovery'
        recovery.mkdir(mode=0o700)
        for selector, text in [(historical.parents[1].name, 'historical'), (backup_id, 'keep my private instructions')]:
            shutil.copytree(archive / '.mergecraft-backups' / selector, recovery / selector, symlinks=True)
            assert (recovery / selector / '.agents/AGENTS.md').read_text() == text
        assert other.stat().st_ino == foreign_inode
        assert '.agents/skills/tdd' not in json.loads((h / '.ass3m-install/state.json').read_bytes())['owned']
        settings = h / '.orca/ass3m/models.conf'
        rollback = ('--rollback-migration', key)
        journal2 = h / '.ass3m-install/migration.json'
        committed = journal2.read_bytes()
        settings.parent.rename(duplicate)
        settings.parent.mkdir()
        settings.write_text('new data')
        assert run_install(h, *rollback).returncode != 0 and settings.read_text() == 'new data'
        assert (archive / '.mergecraft-install/state.json').read_bytes() == ledger
        settings.parent.rename(h / "newer")
        duplicate.rename(settings.parent)
        (h / 'middle').unlink()
        (h / 'middle').symlink_to(settings)
        conflict = run_install(h, *rollback)
        assert conflict.returncode != 0 and settings.exists() and journal2.read_bytes() == committed, conflict
        (h / 'middle').unlink()
        (h / 'middle').write_text('user')
        undone = run_install(h, *rollback)
        assert undone.returncode == 0, undone.stderr
        assert receipt.read_bytes() == ledger and historical.read_text() == 'historical'
        restored = run_install(h, '--restore', backup_id, checkout=producer)
        assert restored.returncode == 0 and original.read_text() == 'keep my private instructions', restored
        print('PASS: protected routes, conflicts, foreign skills and v3 native/historical backup IDs', key)

        hooks = sandbox / 'migration-hooks'
        hooks.mkdir()
        python = hooks / 'python3'
        python.write_text('#!' + sys.executable + '\n' + """import json, os, sys
from pathlib import Path
if os.environ['PHASE'] == 'writing':
    def interrupt(data, out, **kwargs):
        out.write('{')
        out.flush()
        os._exit(71)
    json.dump = interrupt
def observe(event, args):
    if event == 'os.rename' and str(args[1]).endswith('/migration.json'):
        draft = json.loads(Path(args[0]).read_bytes())
        if draft['phase'] == os.environ['PHASE'] and str(draft['index']) == os.environ['STEP']:
            os._exit(71)
sys.addaudithook(observe)
sys.argv = sys.argv[sys.argv.index('-'):]
exec(sys.stdin.read())
""")
        python.chmod(0o755)
        h = fresh_install_home()
        assert run_install(h, '--copy', checkout=producer).returncode == 0
        receipt = h / '.mergecraft-install/state.json'
        before = receipt.read_bytes()
        stopped = run_install(h, '--migrate', extra_env={'PATH': str(hooks) + ':' + env['PATH'], 'PHASE': 'writing'})
        assert stopped.returncode == 71 and receipt.read_bytes() == before
        assert not any((h / '.ass3m-install').iterdir())
        retry = run_install(h, '--migrate')
        assert retry.returncode == 0 and run_install(h, '--rollback-migration', retry.stdout.split()[1]).returncode == 0
        assert receipt.read_bytes() == before
        print('PASS: interrupted intent write publishes nothing and retry succeeds')

        old = fresh_install_home()
        instruction = old / '.agents/AGENTS.md'
        instruction.parent.mkdir()
        skill = old / '.claude/skills/my-skill/SKILL.md'
        skill.parent.mkdir(parents=True)
        def edit_personal(text):
            for path in (instruction, skill):
                path.write_text(text)
        def check_personal(text):
            assert instruction.read_text() == skill.read_text() == text
        edit_personal('original')
        assert run_install(old, '--copy', checkout=producer).returncode == 0
        project, task = old / 'project', old / 'task'
        def fixture_git(*args, cwd=project):
            return subprocess.check_output(['git', *args], cwd=cwd, env=dict(env, HOME=str(old)), text=True).strip()
        fixture_git('init', '-q', str(project), cwd=old)
        fixture_git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid',
                    'commit', '-q', '--allow-empty', '-m', 'baseline')
        fixture_git('worktree', 'add', '-q', '-b', 'evidence', str(task))
        sha = fixture_git('rev-parse', 'HEAD')
        (project / '.git/info/exclude').write_text('.flow/\n')
        evidence = task / '.flow'
        (evidence / 'test').mkdir(parents=True)
        (evidence / 'plan.md').write_text(f'Branch: refs/heads/evidence\nLast reviewed SHA: {sha}\nDispatch: ctx_evidence\n')
        (evidence / 'review-r1.md').write_text(f'Reviewed SHA: {sha}\nResult: PASS\n')
        (evidence / 'test/test-report-1.md').write_text(f'Tested SHA: {sha}\nResult: PASS\n[shot](shot.png)\n')
        (evidence / 'test/shot.png').write_bytes(b'fixture')
        included = old / 'included'
        for key in ('mergecraft.builder', 'ass3m.builder'):
            for model_id in ('first', 'last'):
                fixture_git('config', '--file', str(included), '--add', key, f'codex/{model_id}/high')
        fixture_git('config', 'includeIf.onbranch:evidence.path', str(included))
        def worktree_state():
            return (fixture_git('worktree', 'list', '--porcelain'), fixture_git('status', '--porcelain', cwd=task),
                    {p: p.read_bytes() for p in evidence.rglob('*') if p.is_file()}, included.read_bytes(),
                    subprocess.check_output([old / '.local/bin/ass3m', 'model', 'builder'], cwd=task, env=dict(env, HOME=str(old))))
        baseline = worktree_state()
        assert b'last' in baseline[-1] and not baseline[1]
        receipt = old / '.mergecraft-install/state.json'
        before = receipt.read_bytes()
        journal = old / '.ass3m-install/migration.json'
        def stop(phase, step, *args):
            stopped = run_install(old, *args, extra_env={'PATH': str(hooks) + ':' + env['PATH'],
                                                          'STEP': str(step), 'PHASE': phase})
            assert stopped.returncode == 71, (phase, step, stopped)
            pending = journal.read_bytes()
            key = json.loads(pending)['id']
            for cmd in [('--status',), ('--uninstall',), ('--copy',), ('--rollback-migration', 'wrong')]:
                assert run_install(old, *cmd).returncode != 0
            probe = subprocess.run([REPO / 'bin/ass3m', 'doctor'], env=dict(env, HOME=str(old)),
                                   cwd=old, capture_output=True, text=True)
            assert probe.returncode and key in probe.stderr, probe
            assert journal.read_bytes() == pending
            return key
        stopped = run_install(old, '--migrate', extra_env={'PATH': str(hooks) + ':' + env['PATH'],
                                                            'STEP': '0', 'PHASE': 'forward'})
        assert stopped.returncode == 71 and receipt.read_bytes() == before
        assert str(journal.with_suffix('.intent')) in run_install(old, '--status').stderr
        staged, = (old / '.ass3m-backups').glob('migration-*')
        key = stop('forward', 1, '--migrate')
        edit_personal('during forward')
        assert staged.name == 'migration-' + key
        count = len(json.loads(journal.read_bytes())['moves'])
        for step in range(2, count + 1):
            stop('forward', step, '--migrate')
        stop('committed', count, '--migrate')
        assert run_install(old, '--migrate').returncode == 0
        assert worktree_state() == baseline
        check_personal('during forward')
        edit_personal('after commit')
        reverse = ('--rollback-migration', key)
        new_link = skill.parents[1] / 'added-after-commit'
        new_link.symlink_to(old / '.orca/ass3m/models.conf')
        assert run_install(old, *reverse).returncode != 0 and new_link.exists()
        new_link.unlink()
        for step in reversed(range(count)):
            stop('reverse', step, *reverse)
            if step == count - 1:
                check_personal('after commit')
                edit_personal('during reverse')
        stop('rolled-back', 0, *reverse)
        assert run_install(old, *reverse).returncode == 0
        check_personal('during reverse')
        assert receipt.read_bytes() == before and worktree_state() == baseline
        print('PASS: forward and reverse process stops across', count, 'moves', key)

    for version in ('V010', 'V020', 'V060', 'FORWARD', 'V070'):
        if not os.environ.get('ASS3M_TEST_' + version):
            continue
        source = sandbox / version
        shutil.copytree(os.environ['ASS3M_TEST_' + version], source, symlinks=True)
        for flags in [(), ('--copy',)]:
            upgrade(source, flags)
        if version not in ('V010', 'V020'):
            upgrade(source, ('--copy', '--plugin'))

    for mode in [(), ('--copy',)]:
        migration_home = fresh_install_home()
        result = run_install(migration_home, *mode)
        assert result.returncode == 0, result.stderr
        alias = migration_home / '.local/bin/ass3m'
        legacy = alias.with_name('mergecraft')
        assert not os.path.lexists(legacy), legacy
        assert alias.is_file() and alias.is_symlink() == (not mode)
        root = migration_home / '.orca/ass3m'
        assert root.is_dir() and not root.is_symlink()
        assert (root / 'runtime').is_symlink() == (not mode)
        assert (root / 'models.conf').read_bytes() == (root / 'runtime/models.conf').read_bytes()
        assert not (root / 'models.conf').samefile(root / 'runtime/models.conf')
        assert run_install(migration_home, '--status').returncode == 0
        outputs = [subprocess.run([command, '--help'], cwd=sandbox,
                                  env=dict(env, HOME=str(migration_home)), capture_output=True, text=True)
                   for command in (alias, REPO / 'bin/ass3m')]
        assert all(r.returncode == 0 and 'Usage: ass3m ' in r.stdout for r in outputs), outputs
        assert len({r.stdout for r in outputs}) == 1, outputs
        if mode:
            sibling = migration_home / '.local/install.sh'
            sibling.write_text('#!/bin/sh\necho wrong-installer\n')
            sibling.chmod(0o755)
            status = subprocess.run([alias, 'status'], cwd=sandbox, env=dict(env, HOME=str(migration_home)),
                                    capture_output=True, text=True)
            assert status.returncode and 'wrong-installer' not in status.stdout, status
        (root / 'models.conf').unlink()
        (root / 'models.conf').symlink_to(root / 'runtime/models.conf')
        assert subprocess.run([alias, 'model', 'builder'], cwd=sandbox, capture_output=True,
                              env=dict(env, HOME=str(migration_home))).returncode != 0

    fake = sandbox / 'orca'
    fake.write_text(STUB)
    fake.chmod(0o755)
    home = sandbox / "home ' $quote `tick`"
    flow = home / '.orca/ass3m/runtime'
    flow.mkdir(parents=True)
    shutil.copy(ROOT / 'review.sh', flow / 'review.sh')
    # Distinct per-role values: launchers must pass what the file says, not a hard-coded model.
    MODELS = {'LEAD': ('t-lead', 'e-lead'), 'REVIEWER': ('t-rev', 'e-rev'),
              'BUILDER': ('t-build', 'e-build'), 'TESTER': ('t-tester', 'e-tester')}
    AGENTS = {'LEAD': 'claude', 'REVIEWER': 'claude', 'BUILDER': 'codex', 'TESTER': 'codex'}

    def write_models(**agents):
        a = dict(AGENTS, **agents)
        (flow.parent / 'models.conf').write_text(''.join(f'{r}_AGENT={a[r]}\n{r}_MODEL={m}\n{r}_EFFORT={e}\n'
                                                  for r, (m, e) in MODELS.items()))
    write_models()
    claude_flags = lambda r: ['--model', MODELS[r][0], '--effort', MODELS[r][1]]
    codex_flags = lambda r: ['-m', MODELS[r][0], '-c', 'model_reasoning_effort=' + MODELS[r][1]]
    log = sandbox / 'calls.jsonl'
    command_log = sandbox / 'commands.jsonl'
    recorder = '''#!/usr/bin/env python3
import json, os, sys
with open(os.environ['ASS3M_COMMAND_LOG'], 'a') as f: f.write(json.dumps(sys.argv[1:]) + chr(10))
'''
    (home / '.local/bin').mkdir(parents=True)
    (home / '.local/bin/ass3m').symlink_to(REPO / 'bin/ass3m')
    (sandbox / 'ass3m').symlink_to('/missing')
    for target in [sandbox / 'claude', flow / 'track.sh', sandbox / 'codex', sandbox / 'agy']:
        target.write_text(recorder)
        target.chmod(0o755)
    clean_os_env = {k: v for k, v in os.environ.items() if not k.startswith('ASS3M_')}
    env = dict(clean_os_env, HOME=str(home), PATH=str(sandbox) + os.pathsep + os.environ['PATH'],
               XDG_CONFIG_HOME=str(home / '.config'), CODEX_HOME=str(home / 'codex account'),
               ASS3M_CALL_LOG=str(log), ASS3M_COMMAND_LOG=str(command_log), GIT_CONFIG_NOSYSTEM='1',
               GIT_CONFIG_GLOBAL=str(sandbox / 'global.gitconfig'))   # machine level, isolated

    def run(script, args=(), cwd=None, mode='', fail_at=1, extra_env=None):
        log.unlink(missing_ok=True)
        command_log.unlink(missing_ok=True)
        run_env = dict(env, ASS3M_MODE=mode, ASS3M_FAIL_AT=str(fail_at), **(extra_env or {}))
        result = subprocess.run(['zsh', str(ROOT / script), *args], cwd=cwd or ROOT,
                                env=run_env,
                                capture_output=True, text=True)
        calls = [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []
        return result, calls

    def value(call, flag):
        return call[call.index(flag) + 1]

    def execute_commands(calls):
        for call in calls:
            assert '--focus' not in call, call
            if '--command' in call:
                subprocess.run(['zsh', '-c', value(call, '--command')], cwd=worktree,
                               env=env, check=True, capture_output=True, text=True)
        return [json.loads(line) for line in command_log.read_text().splitlines()]

    worktree = sandbox / "project ' $UNSET `touch INJECTED`"
    worktree.mkdir()
    for args, cwd, title in [([str(worktree)], None, 'ASS3M · ' + worktree.name),
                              ([], worktree, 'ASS3M · ' + worktree.name),
                              ([str(worktree), 'My custom title'], None, 'My custom title')]:
        result, calls = run('layout.sh', args, cwd)
        assert result.returncode == 0, result.stderr
        assert value(calls[0], '--title') == title
        assert value(calls[0], '--worktree') == 'path:' + str(worktree)
        assert calls[1] == ['terminal', 'set-pane-title', '--terminal', 'term_1',
                            '--title', 'lead · claude ' + ' '.join(claude_flags('LEAD'))], calls
        splits = [c for c in calls if c[:2] == ['terminal', 'split']]
        assert len(splits) == 2, splits
        assert value(splits[0], '--terminal') == 'term_1'
        assert value(splits[0], '--direction') == 'vertical'
        assert value(splits[0], '--command').split() == ['codex', *codex_flags('BUILDER')], splits[0]
        assert value(splits[1], '--terminal') == 'term_1'
        assert value(splits[1], '--direction') == 'horizontal'
        commands = execute_commands(calls)
        assert commands[0] == [*claude_flags('LEAD'), '--append-system-prompt-file', str(home / '.agents/ass3m/lead.md')], commands
        assert commands[1:] == [codex_flags('BUILDER'), [str(worktree)]], commands
        assert 'builder=term_3' in result.stdout, result.stdout
        assert not (worktree / 'INJECTED').exists()
    print('PASS: Lead left, Builder right, tracker below Lead; default/custom/cwd, models.conf flags, guide, safe arguments')

    # .flow/ stays out of git: one /.flow/ line in the repo's shared exclude file, never in .gitignore.
    def git(*args, cwd):
        return subprocess.run(['git', *args], cwd=cwd, env=env, check=True, capture_output=True, text=True).stdout
    def open_twice(wt):
        for _ in range(2):   # a second open adds nothing
            result, _ = run('layout.sh', [str(wt)])
            assert result.returncode == 0, result.stderr
    def commit(cwd):
        git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init', cwd=cwd)
    fresh = sandbox / 'ignore-fresh'
    git('init', '-q', str(fresh), cwd=sandbox)
    commit(fresh)
    exclude = fresh / '.git/info/exclude'
    exclude.write_text('# mine\n*.log')   # no trailing newline
    # A repo's main checkout never holds a flow: refused before any Orca call, by path, from a
    # subfolder and from the cwd; its exclude file is left as it is.
    (fresh / 'sub').mkdir()
    for args, cwd in [([str(fresh)], None), ([str(fresh / 'sub')], None), ([], fresh), ([], fresh / 'sub')]:
        result, calls = run('layout.sh', args, cwd)
        assert result.returncode != 0 and not calls and not result.stdout.strip(), (args, cwd, result, calls)
        assert 'ass3m new <name>' in result.stderr and 'ass3m open <worktree>' in result.stderr, result.stderr
    assert exclude.read_text() == '# mine\n*.log'
    linked = sandbox / 'ignore-linked'   # from a linked worktree: the common dir's exclude, not the worktree's own
    git('worktree', 'add', '-q', str(linked), cwd=fresh)
    open_twice(linked)
    assert exclude.read_text() == '# mine\n*.log\n/.flow/\n', exclude.read_text()
    (linked / '.flow').mkdir()
    (linked / '.flow/plan.md').write_text('x')
    assert git('status', '--porcelain', '--untracked-files=all', cwd=linked) == '' and not (linked / '.gitignore').exists()
    assert not (fresh / '.git/worktrees' / linked.name / 'info').exists()
    by_gitignore = sandbox / 'ignore-gitignore'   # already ignored through .gitignore: left as it is
    git('init', '-q', str(by_gitignore), cwd=sandbox)
    (by_gitignore / '.gitignore').write_text('.flow/\n')
    git('add', '.gitignore', cwd=by_gitignore)
    commit(by_gitignore)
    (by_gitignore / '.git/info/exclude').write_text('# mine\n')
    git('worktree', 'add', '-q', str(sandbox / 'ignore-gitignore-wt'), cwd=by_gitignore)
    assert run('layout.sh', [str(sandbox / 'ignore-gitignore-wt')])[0].returncode == 0
    assert (by_gitignore / '.git/info/exclude').read_text() == '# mine\n' and (by_gitignore / '.gitignore').read_text() == '.flow/\n'
    print('PASS: layout.sh refuses a main checkout before Orca; in a linked worktree it keeps .flow/ out of git once, in the shared exclude file, never .gitignore')

    # Switching an agent is a config edit (including antigravity and its agy alias); unknown agents stop before Orca.
    write_models(BUILDER='claude')
    result, calls = run('layout.sh', [str(worktree)])
    assert result.returncode == 0, result.stderr
    builder = [value(c, '--command') for c in calls if c[:2] == ['terminal', 'split']][0]
    assert builder == 'claude ' + ' '.join(claude_flags('BUILDER')), builder
    for agy_name in ['antigravity', 'agy']:
        write_models(LEAD=agy_name, BUILDER=agy_name)
        result, calls = run('layout.sh', [str(worktree)])
        assert result.returncode == 0, (agy_name, result.stderr)
        assert calls[1] == ['terminal', 'set-pane-title', '--terminal', 'term_1',
                            '--title', 'lead · agy ' + ' '.join(claude_flags('LEAD'))], calls
        assert calls[4] == ['terminal', 'set-pane-title', '--terminal', 'term_3',
                            '--title', 'builder · agy (main)'], calls
        splits = [c for c in calls if c[:2] == ['terminal', 'split']]
        assert value(splits[0], '--command') == 'agy ' + ' '.join(claude_flags('BUILDER')), splits[0]
        commands = execute_commands(calls)
        assert commands[0][:-1] == [*claude_flags('LEAD'), '--prompt-interactive'], commands[0]
        assert str(home / '.agents/ass3m/lead.md') in commands[0][-1] and 'No task is assigned' in commands[0][-1], commands[0]
        assert commands[1:] == [claude_flags('BUILDER'), [str(worktree)]], commands
        assert not (worktree / 'INJECTED').exists()
    for bad in [dict(BUILDER='vim'), dict(LEAD='vim')]:
        write_models(**bad)
        result, calls = run('layout.sh', [str(worktree)])
        assert result.returncode != 0 and not calls and not result.stdout.strip(), (bad, result, calls)
    write_models()
    print('PASS: launchers follow <ROLE>_AGENT (claude, codex, antigravity/agy); an unknown agent stops before any Orca call')

    for stage in [1, 2, 3, 4, 5, 6]:
        for mode in ['exit', 'bad-json', 'no-handle', 'refused'] if stage in (1, 3, 4) else ['exit']:
            result, calls = run('layout.sh', [str(worktree)], mode=mode, fail_at=stage)
            assert result.returncode != 0, (stage, mode, result)
            assert len(calls) == stage, (stage, mode, calls)
            assert not result.stdout.strip(), (stage, mode, result.stdout)
    print('PASS: Orca refusal/nonzero/malformed/missing handle stops without success or further commands')

    # Model override: git config ass3m.<role> = <agent>/<model>/<effort>, read in the target
    # worktree in git's order (worktree > repo > global); a role without it stays on models.conf.
    def model_in(cwd, role, extra_env=None):
        r = subprocess.run(['zsh', str(REPO / 'bin/ass3m'), 'model', role], cwd=cwd,
                           env=dict(env, **(extra_env or {})), capture_output=True, text=True)
        return r.returncode, r.stdout.split(), r.stderr
    def opened(wt, extra_env=None):   # (Lead command, Builder command) as layout.sh passes them, and the Lead's argv
        r, calls = run('layout.sh', [str(wt)], cwd=sandbox, extra_env=extra_env)
        assert r.returncode == 0, r.stderr
        return value(calls[0], '--command').split()[0], value(calls[2], '--command'), execute_commands(calls)[0]
    claude_lead = lambda flags: [*flags, '--append-system-prompt-file', str(home / '.agents/ass3m/lead.md')]
    def codex_lead(args, flags):
        assert args[:-1] == flags and str(home / '.agents/ass3m/lead.md') in args[-1] and 'No task is assigned' in args[-1], args
    def agy_lead(args, flags):
        assert args[:-1] == [*flags, '--prompt-interactive'] and str(home / '.agents/ass3m/lead.md') in args[-1] and 'No task is assigned' in args[-1], args
    assert opened(linked) == ('claude', 'codex ' + ' '.join(codex_flags('BUILDER')), claude_lead(claude_flags('LEAD')))
    git('config', '--local', 'ass3m.builder', 'claude/m-repo/e-repo', cwd=fresh)   # repo: one role only
    assert opened(linked) == ('claude', 'claude --model m-repo --effort e-repo', claude_lead(claude_flags('LEAD')))
    git('config', '--global', 'ass3m.builder', 'codex/m-glob/e-glob', cwd=fresh)   # repo beats global
    git('config', '--global', 'ass3m.lead', 'codex/m-glob/e-glob', cwd=fresh)      # global when nothing narrower
    lead, builder, args = opened(linked)
    assert (lead, builder) == ('codex', 'claude --model m-repo --effort e-repo'), (lead, builder)
    codex_lead(args, ['-m', 'm-glob', '-c', 'model_reasoning_effort=e-glob'])
    lead, builder, args = opened(worktree)   # outside git: only the global level
    assert (lead, builder) == ('codex', 'codex -m m-glob -c model_reasoning_effort=e-glob'), (lead, builder)
    git('config', 'extensions.worktreeConfig', 'true', cwd=fresh)   # worktree beats repo
    git('config', '--worktree', 'ass3m.lead', 'claude/m-wt/e-wt', cwd=linked)
    git('config', '--worktree', 'ass3m.builder', 'codex/org/m-wt/e-wt', cwd=linked)   # a model may hold a slash
    assert opened(linked) == ('claude', 'codex -m org/m-wt -c model_reasoning_effort=e-wt',
                              claude_lead(['--model', 'm-wt', '--effort', 'e-wt']))
    builder_bin = home / '.config/ass3m/builder-bin'
    builder_bin.mkdir(parents=True)
    (builder_bin / 'node').symlink_to(sandbox / 'codex')
    (sandbox / 'node').symlink_to(sandbox / 'codex')
    profile = Path(env['CODEX_HOME']) / 'ass3m-builder.config.toml'
    profile.parent.mkdir()
    profile.touch()
    # Observe both the CLI argv and the node that its child processes would find.
    codex = sandbox / 'codex'
    codex.write_text('''#!/usr/bin/env python3
import json, os, shutil, sys
with open(os.environ['ASS3M_COMMAND_LOG'], 'a') as f:
    print(json.dumps([shutil.which('node'), *sys.argv[1:]]), file=f)
''')
    result, calls = run('layout.sh', [str(linked)])
    assert result.returncode == 0, result.stderr
    args = execute_commands(calls)[1]
    wt_flags = ['-m', 'org/m-wt', '-c', 'model_reasoning_effort=e-wt']
    assert args == [str(builder_bin / 'node'), *wt_flags, '-p', 'ass3m-builder'], args
    # The account is selected by the pane at launch. Exercise the same command without the profile.
    profile.unlink()
    command_log.unlink()
    assert execute_commands(calls)[1] == [str(sandbox / 'node'), *wt_flags]
    profile.touch()
    git('config', '--worktree', 'ass3m.builder', 'claude/m-wt/e-wt', cwd=linked)
    git('config', '--worktree', 'ass3m.lead', 'codex/m-lead/e-lead', cwd=linked)
    _, calls = run('layout.sh', [str(linked)])
    assert value(calls[2], '--command') == 'claude --model m-wt --effort e-wt'
    lead_args, builder_args, _ = execute_commands(calls)
    assert lead_args[:-1] == [str(sandbox / 'node'), '-m', 'm-lead', '-c', 'model_reasoning_effort=e-lead']
    assert builder_args == ['--model', 'm-wt', '--effort', 'e-wt']
    # An Antigravity Builder (via canonical id or agy alias) also skips Codex Node/profile wrapping.
    for agy_name in ['antigravity', 'agy']:
        git('config', '--worktree', 'ass3m.builder', f'{agy_name}/org/m-agy/e-agy', cwd=linked)
        git('config', '--worktree', 'ass3m.lead', f'{agy_name}/org/m-lead-agy/e-lead-agy', cwd=linked)
        _, calls = run('layout.sh', [str(linked)])
        assert value(calls[2], '--command') == 'agy --model org/m-agy --effort e-agy', calls[2]
        assert calls[4] == ['terminal', 'set-pane-title', '--terminal', 'term_3', '--title', 'builder · agy (main)'], calls[4]
        lead_args, builder_args, _ = execute_commands(calls)
        agy_lead(lead_args, ['--model', 'org/m-lead-agy', '--effort', 'e-lead-agy'])
        assert builder_args == ['--model', 'org/m-agy', '--effort', 'e-agy'], builder_args
    git('config', '--worktree', 'ass3m.builder', 'claude/m-wt/e-wt', cwd=linked)
    git('config', '--worktree', 'ass3m.lead', 'codex/m-lead/e-lead', cwd=linked)
    codex.write_text(recorder)
    (builder_bin / 'node').unlink()
    print('PASS: only the Codex Builder pane with a configured Node and account profile selects both')
    assert model_in(fresh, 'builder')[:2] == (0, ['claude', '--model', 'm-repo', '--effort', 'e-repo'])   # other worktree: repo level
    assert model_in(fresh, 'reviewer')[:2] == (0, ['claude', *claude_flags('REVIEWER')])                  # unset role: models.conf
    # ASS3M_<ROLE> beats worktree, repo, global git config and models.conf; empty string falls through.
    for agy_name in ['antigravity', 'agy']:
        env_override = {'ASS3M_LEAD': f'{agy_name}/org/m-env-l/e-env-l',
                        'ASS3M_BUILDER': f'{agy_name}/org/m-env-b/e-env-b'}
        lead, builder, args = opened(linked, extra_env=env_override)
        assert (lead, builder) == ('agy', 'agy --model org/m-env-b --effort e-env-b'), (agy_name, lead, builder)
        agy_lead(args, ['--model', 'org/m-env-l', '--effort', 'e-env-l'])
        assert model_in(linked, 'builder', extra_env=env_override)[:2] == (0, ['agy', '--model', 'org/m-env-b', '--effort', 'e-env-b'])
    codex_override = model_in(linked, 'builder', extra_env={'ASS3M_BUILDER': 'codex/org/m-env-b/e-env-b'})
    assert codex_override[:2] == (0, ['codex', '-m', 'org/m-env-b', '-c', 'model_reasoning_effort=e-env-b']), codex_override
    # Empty ASS3M_<ROLE> falls through to worktree git config (and then repo/global/models.conf).
    assert model_in(linked, 'builder', extra_env={'ASS3M_BUILDER': ''})[:2] == (0, ['claude', '--model', 'm-wt', '--effort', 'e-wt'])
    assert model_in(fresh, 'reviewer', extra_env={'ASS3M_REVIEWER': ''})[:2] == (0, ['claude', *claude_flags('REVIEWER')])
    for bad in ['claude/m', 'claude//e', '/m/e', 'claude/m/', 'vim/m/e', 'claude/m/e\n', '']:
        git('config', '--worktree', 'ass3m.builder', bad, cwd=linked)
        rc, out, err = model_in(linked, 'builder')
        assert rc != 0 and not out and ('ass3m.builder' in err or 'unknown agent' in err), (bad, rc, out, err)
        r, calls = run('layout.sh', [str(linked)])
        assert r.returncode != 0 and not calls and not r.stdout.strip(), (bad, r, calls)
        # Non-empty ASS3M_BUILDER short-circuits even a malformed worktree git config.
        assert model_in(linked, 'builder', extra_env={'ASS3M_BUILDER': 'antigravity/m-ok/e-ok'})[:2] == (
            0, ['agy', '--model', 'm-ok', '--effort', 'e-ok'])
    git('config', '--worktree', '--unset', 'ass3m.builder', cwd=linked)   # --unset goes back a level
    assert model_in(linked, 'builder')[:2] == (0, ['claude', '--model', 'm-repo', '--effort', 'e-repo'])
    for bad_env in ['antigravity/m', 'antigravity//e', '/m/e', 'antigravity/m/', 'agy/m', 'vim/m/e', 'antigravity/m/e\nextra', '   ']:
        rc, out, err = model_in(linked, 'builder', extra_env={'ASS3M_BUILDER': bad_env})
        assert rc != 0 and not out and ('ASS3M_BUILDER' in err or 'unknown agent' in err), (bad_env, rc, out, err)
        r, calls = run('layout.sh', [str(linked)], extra_env={'ASS3M_BUILDER': bad_env})
        assert r.returncode != 0 and not calls and not r.stdout.strip(), (bad_env, r, calls)
    git('config', '--worktree', '--unset', 'ass3m.lead', cwd=linked)
    git('config', '--local', '--unset', 'ass3m.builder', cwd=fresh)
    Path(env['GIT_CONFIG_GLOBAL']).unlink()
    assert opened(linked) == ('claude', 'codex ' + ' '.join(codex_flags('BUILDER')), claude_lead(claude_flags('LEAD')))
    print('PASS: ASS3M_<ROLE> and git config ass3m.<role> override one role (env > worktree > repo > global > models.conf) for Claude, Codex and Antigravity; empty env falls through and bad values stop before Orca')

    # bin/ass3m: worktree name lookup and `new` wiring, against a stubbed Orca.
    repo = sandbox / 'repo'
    subprocess.run(['git', 'init', '-q', str(repo)], check=True)
    wt_path = sandbox / 'wt-FNX-1'
    wt_path.mkdir()
    listing = {'ok': True, 'result': {'worktrees': [
        {'repoId': 'r1', 'displayName': 'main', 'path': str(repo)},
        {'repoId': 'r1', 'displayName': 'child', 'path': str(repo / 'nested')},
        {'repoId': 'r3', 'displayName': 'destination', 'path': str(sandbox / 'right')},
        {'repoId': 'r1', 'displayName': 'FNX-1', 'path': str(wt_path)},
        {'repoId': 'r2', 'displayName': 'dup', 'path': '/x/a/dup'},
        {'repoId': 'r3', 'displayName': 'dup', 'path': '/x/b/dup'}]}}
    fake.write_text('''#!/usr/bin/env python3
import json, os, sys
with open(os.environ['ASS3M_CALL_LOG'], 'a') as f: f.write(json.dumps(sys.argv[1:]) + chr(10))
if sys.argv[1:3] == ['worktree', 'list']: print(os.environ['ASS3M_LISTING'])
elif sys.argv[1:3] == ['worktree', 'show']: print(json.dumps({'ok': True, 'result': {'worktree': {'path': os.environ['ASS3M_NEW_PATH']}}}))
elif sys.argv[1:3] == ['worktree', 'create']: print(json.dumps({'ok': True, 'result': {'worktree': {'path': os.environ['ASS3M_NEW_PATH']}}}))
elif sys.argv[1:3] == ['orchestration', 'worker-start']: print(json.dumps({'ok': True, 'result': {}}))
elif sys.argv[1:3] == ['plugin', 'list']: print(os.environ.get('ASS3M_PLUGINS', 'unavailable'))
elif sys.argv[1] == 'terminal': print(json.dumps({'ok': True, 'result': {'handle': 'term_1'}}))
else: sys.exit(9)
''')
    (flow / 'layout.sh').write_text(recorder)
    (flow / 'layout.sh').chmod(0o755)
    fenv = dict(env, ASS3M_LISTING=json.dumps(listing), ASS3M_NEW_PATH=str(wt_path))

    def ass3m_cmd(args, cwd, repo=REPO, home=home, stdin=None, extra_env=None):
        log.unlink(missing_ok=True)
        command_log.unlink(missing_ok=True)
        r = subprocess.run(['zsh', str(repo / 'bin/ass3m'), *args], cwd=cwd,
                           env=dict(fenv, HOME=str(home), PWD=str(cwd), **(extra_env or {})),
                           input=stdin, capture_output=True, text=True)
        calls = [json.loads(l) for l in log.read_text().splitlines()] if log.exists() else []
        ran = [json.loads(l) for l in command_log.read_text().splitlines()] if command_log.exists() else []
        return r, calls, ran

    r, calls, ran = ass3m_cmd(['open', 'FNX-1'], sandbox)
    assert r.returncode == 0 and ran == [[str(wt_path)]], (r.stderr, ran)
    r, calls, ran = ass3m_cmd(['open', 'dup'], sandbox)
    assert r.returncode != 0 and not ran and 'several' in r.stderr, (r.stderr, ran)
    r, calls, ran = ass3m_cmd(['open', 'missing'], sandbox)
    assert r.returncode != 0 and not ran, (r.stderr, ran)
    r, calls, ran = ass3m_cmd(['new', 'FNX-60-prevent-duplicate-invitations', '-b', 'develop'], repo)
    assert r.returncode == 0 and ran == [[str(wt_path)]], (r.stderr, ran)
    assert calls == [['worktree', 'create', '--repo', 'path:' + str(repo.resolve()),
                      '--name', 'FNX-60-prevent-duplicate-invitations', '--no-parent', '--json',
                      '--base-branch', 'develop']], calls
    r, calls, ran = ass3m_cmd(['new', 'explain-model-selection', '-r', 'other-repo'], sandbox)
    assert r.returncode == 0 and ran == [[str(wt_path)]], (r.stderr, ran)
    assert calls == [['worktree', 'create', '--repo', 'name:other-repo',
                      '--name', 'explain-model-selection', '--no-parent', '--json']], calls
    r, calls, ran = ass3m_cmd(['new', 'FNX-4'], sandbox)
    assert r.returncode != 0 and not calls and not ran, (r.stderr, calls)
    print('PASS: ass3m open/new resolve repos, refuse ambiguous or missing targets, and forward ticketed and ticketless names as given')

    # Real layout.sh behind bin/ass3m: open refuses a main checkout (cwd, path, subfolder, Orca name)
    # with no terminal call; a linked worktree, a folder outside git and `new` still open.
    shutil.copy(ROOT / 'layout.sh', flow / 'layout.sh')
    (repo / 'sub').mkdir()
    (linked / 'sub').mkdir()
    for args, cwd in [([], repo), ([], repo / 'sub'), ([str(repo)], sandbox),
                      ([str(repo / 'sub')], sandbox), (['main'], sandbox)]:
        r, calls, _ = ass3m_cmd(['open', *args], cwd)
        assert r.returncode != 0 and not [c for c in calls if c[0] != 'worktree'] and not r.stdout, (args, r.stderr, calls)
        assert 'ass3m new <name>' in r.stderr, r.stderr
    for args, cwd, wt in [([], linked, linked), ([str(linked)], sandbox, linked), ([str(wt_path)], sandbox, wt_path),
                          ([], linked / 'sub', linked), ([str(linked / 'sub')], sandbox, linked)]:
        r, calls, _ = ass3m_cmd(['open', *args], cwd)
        assert r.returncode == 0 and calls[0][:2] == ['terminal', 'create'] and value(calls[0], '--worktree') == 'path:' + str(wt), (args, r.stderr, calls)
    fenv['ASS3M_NEW_PATH'] = str(linked)
    r, calls, _ = ass3m_cmd(['new', 'FNX-5'], repo)
    assert r.returncode == 0 and calls[0][:2] == ['worktree', 'create'] and value(calls[1], '--worktree') == 'path:' + str(linked), (r.stderr, calls)
    for plugin_key in ['local.ass3m', 'andiez02dev.ass3m']:
        for state in ['idle', 'running', 'disabled', 'pending', 'errored', 'invalid']:
            plugin = {'pluginKey': plugin_key, 'status': state, 'needsReconsent': False}
            fenv['ASS3M_PLUGINS'] = json.dumps({'ok': True, 'result': {'plugins': [plugin]}})
            for command in [['new', 'FNX-5'], ['open', str(linked)]]:
                r, calls, _ = ass3m_cmd(command, repo)
                assert r.returncode == 0, r.stderr
                splits = [value(c, '--direction') for c in calls if c[:2] == ['terminal', 'split']]
                assert splits == (['vertical'] if state in ('running', 'idle') else ['vertical', 'horizontal']), (plugin_key, state, splits)
                assert not any('--focus' in c for c in calls)
                if state in ('running', 'idle'):
                    assert (linked / '.flow').is_dir()
    active = dict(plugin, status='running')
    for rows in [[active, active], [dict(active, needsReconsent=True)], [dict(active, stale=True)],
                 [dict(active, pluginKey='other.ass3m')], [active, {}]]:
        fenv['ASS3M_PLUGINS'] = json.dumps({'ok': True, 'result': {'plugins': rows}})
        r, calls, _ = ass3m_cmd(['open', str(linked)], repo)
        assert r.returncode == 0 and any('horizontal' in c for c in calls), (rows, calls)
    logical_root, logical_nongit = sandbox / 'linked-alias', sandbox / 'nongit-alias'
    logical_root.symlink_to(linked)
    logical_nongit.symlink_to(wt_path)
    for args, cwd, wt in [([str(linked)], repo, linked), ([], linked / 'sub', linked),
                          ([], logical_root, logical_root), ([], logical_nongit, logical_nongit),
                          ([str(logical_root)], repo, linked), ([str(logical_nongit)], repo, wt_path)]:
        r, calls, ran = ass3m_cmd(['track', *args], cwd)
        assert r.returncode == 0 and not calls and ran == [[str(wt)]], (args, cwd, r, ran)
    print('PASS: new/open use two panes for the enabled tracker, fall back otherwise; manual track works')
    fenv['ASS3M_NEW_PATH'] = str(wt_path)
    (flow / 'layout.sh').write_text(recorder)
    print('PASS: ass3m open refuses a main checkout before any terminal call; linked worktrees, non-git folders and new still open')

    # set-status: header line only, transitions from the table, refusals leave the plan untouched.
    plan = wt_path / '.flow/plan.md'
    plan.parent.mkdir()
    header = '# FNX-1 — t\n\nStatus: {}\nNext: Builder — verify; .flow/builder-request.md\nRound: 1\n\n## Build log\n'
    log_lines = 'Status: built\nNext: Owner — review evidence\nabc123 → make check → 0, pass\nStatus: planned\n'
    linked_plan = linked / '.flow/plan.md'
    review = linked / '.flow/review.md'
    tracked = linked / 'tracked.txt'
    tracked.write_text('committed\n')
    git('add', tracked.name, cwd=linked)
    old_head = git('rev-parse', 'HEAD', cwd=linked).strip()
    commit(linked)
    current_head = git('rev-parse', 'HEAD', cwd=linked).strip()
    evidence = f'Verdict: PASS\nReviewed SHA: {current_head}\n'
    linked_plan.write_text(header.format('built') + log_lines)
    before = linked_plan.read_bytes()
    for report, reason in [
        (None, 'unverified'),
        (evidence.replace('PASS', 'CHANGES'), 'unverified'),
        ('Verdict: PASS\n' + evidence, 'unverified'),
        (f'Reviewed SHA: {current_head}\n' + evidence, 'unverified'),
        (evidence.replace(current_head, current_head[:7]), 'unverified'),
        (evidence.replace(current_head, 'f' * len(current_head)), 'unverified'),
        (evidence.replace(current_head, old_head), 'outdated'),
    ]:
        if report is not None:
            review.write_text(report)
        r, calls, _ = ass3m_cmd(['set-status', 'review-pass', str(linked)], sandbox)
        assert r.returncode != 0 and not calls and reason in r.stderr, (report, r)
        assert linked_plan.read_bytes() == before
    clear = 'Blocking findings:\n- None\n'
    review.write_text(evidence + clear)
    linked_flow = linked_plan.parent
    real_flow = linked / 'real-flow'
    linked_flow.rename(real_flow)
    linked_flow.symlink_to(real_flow, target_is_directory=True)
    r, calls, _ = ass3m_cmd(['set-status', 'review-pass', str(linked)], linked)
    assert r.returncode != 0 and not calls and 'unverified' in r.stderr and linked_plan.read_bytes() == before, r
    linked_flow.unlink()
    real_flow.rename(linked_flow)

    def refuse_review(reason):
        original = linked_plan.read_bytes()
        r, calls, _ = ass3m_cmd(['set-status', 'review-pass', str(linked)], sandbox)
        assert r.returncode != 0 and not calls and reason in r.stderr, r
        assert linked_plan.read_bytes() == original
        return r.stderr

    tracked.write_text('edited\n')
    assert ' M tracked.txt' in refuse_review('dirty')
    git('add', tracked.name, cwd=linked)
    assert 'M  tracked.txt' in refuse_review('dirty')
    git('restore', '--staged', '--worktree', tracked.name, cwd=linked)

    untracked = linked / 'sub/new file.txt'
    untracked.parent.mkdir(exist_ok=True)
    untracked.touch()
    git('config', '--worktree', 'status.showUntrackedFiles', 'no', cwd=linked)
    assert 'sub/new file.txt' in refuse_review('dirty')
    linked_plan.write_text(header.format('review-pass') + log_lines)
    assert 'sub/new file.txt' in refuse_review('dirty')
    linked_plan.write_bytes(before)
    untracked.unlink()
    git('config', '--worktree', '--unset', 'status.showUntrackedFiles', cwd=linked)

    git_stub = sandbox / 'git'
    real_git = shutil.which('git')
    git_stub.write_text(f'''#!/usr/bin/env python3
import os, sys
if 'status' in sys.argv[1:]:
    sys.exit(7)
os.execv({real_git!r}, [{real_git!r}, *sys.argv[1:]])
''')
    git_stub.chmod(0o755)
    refuse_review('could not check checkout status')
    git_stub.unlink()

    for findings in [
        '',
        'Blocking findings:\n\nOptional suggestions:\n- None\n',
        'Blocking findings:\n- file:8 — fix needed\n- none\n',
        clear + '\n- file:8 — fix needed\n',
        clear + '\nOptional suggestions:\n- A note\n\n' + clear,
        clear + '\nChecks:\n- ' + 'x' * 16384 + '\n',
    ]:
        review.write_text(evidence + findings)
        refuse_review('Blocking findings')

    shadow = linked / 'subprocess.py'
    with exclude.open('a') as ignore:
        ignore.write('/subprocess.py\n')
    shadow.touch()
    review.write_text('Review type: Reviewer\n' + evidence + clear)
    r, calls, _ = ass3m_cmd(['set-status', 'review-pass', str(linked)], linked)
    assert r.returncode == 0 and not calls, r.stderr
    shadow.unlink()
    linked_plan.write_bytes(before)
    lead_report = ('Review type: Lead\nNo independent Reviewer ran; this is a Lead review.\n'
                   + evidence.replace(current_head, current_head.upper())
                   + '\nBlocking findings:\n\n- nOnE\n\nOptional suggestions:\n'
                   + '- Check the examples.\nVerdict: CHANGES\n\nChecks:\n- Passed\n'
                   + '\nLimitations:\n- None\n')
    review.write_bytes(lead_report.replace('\n', '\r\n').encode())
    r, calls, _ = ass3m_cmd(['set-status', 'review-pass'], linked / 'sub')
    assert r.returncode == 0 and not calls, r.stderr
    assert linked_plan.read_text() == header.format('review-pass') + log_lines
    r, calls, _ = ass3m_cmd(['set-status', 'review-pass'], linked)
    assert r.returncode == 0 and not calls and 'Status already review-pass' in r.stdout, r
    review.write_text(evidence + clear + '- file:8 — fix needed\n')
    refuse_review('Blocking findings')
    for start, bad in [('planned', 'review-pass'), ('planned', 'built'), ('building', 'review-pass'),
                       ('review-pass', 'built'), ('built', 'nonsense')]:
        before = header.format(start) + log_lines
        plan.write_text(before)
        r, _, _ = ass3m_cmd(['set-status', bad, str(wt_path)], sandbox)
        assert r.returncode != 0 and plan.read_text() == before, (start, bad, r.stderr)
    for start, good in [('planned', 'building'), ('changes', 'building'), ('building', 'built'),
                        ('built', 'changes'), ('built', 'building'),
                        ('review-pass', 'building')]:
        plan.write_text(header.format(start) + log_lines)
        r, _, _ = ass3m_cmd(['set-status', good, str(wt_path)], sandbox)
        assert r.returncode == 0 and plan.read_text() == header.format(good) + log_lines, (start, good, r.stderr)
    plan.write_text('# no header status\n\n## Build log\nStatus: built\n')
    r, _, _ = ass3m_cmd(['set-status', 'review-pass', str(wt_path)], sandbox)
    assert r.returncode != 0 and plan.read_text().endswith('Status: built\n'), r.stderr
    print('PASS: set-status edits only the header Status line and refuses transitions outside its table')

    def refuse_branch(wt, start, target, fields, *reasons):
        file = wt / '.flow/plan.md'
        file.write_text(header.format(start).replace('Next:', fields + '\nNext:') + log_lines)
        original = file.read_bytes()
        r, calls, _ = ass3m_cmd(['set-status', target, str(wt)], sandbox)
        assert r.returncode != 0 and not calls and file.read_bytes() == original, r
        assert 'warning' not in r.stderr and all(reason in r.stderr for reason in reasons), r

    review.write_text(evidence + clear)
    branch_line = 'Branch: ignore-linked'
    git('switch', '-c', 'other-ticket', cwd=linked)
    for start, target in [('planned', 'building'), ('built', 'review-pass'), ('review-pass', 'review-pass')]:
        refuse_branch(linked, start, target, branch_line, 'ignore-linked', 'other-ticket')
    refuse_branch(linked, 'planned', 'building', 'Branch:', 'other-ticket')
    git('switch', 'ignore-linked', cwd=linked)

    for branch in ['ignore-linked', 'refs/heads/ignore-linked']:
        body = header.replace('Next:', f'Branch: {branch}\nNext:') + log_lines + 'Branch: other\n'
        linked_plan.write_text(body.format('built'))
        r, calls, _ = ass3m_cmd(['set-status', 'review-pass', str(linked)], sandbox)
        assert r.returncode == 0 and not calls and 'warning' not in r.stderr, r
        assert linked_plan.read_text() == body.format('review-pass')

    git('switch', '--detach', cwd=linked)
    refuse_branch(linked, 'built', 'review-pass', branch_line, 'detached', 'ignore-linked')
    git('switch', 'ignore-linked', cwd=linked)
    refuse_branch(linked, 'planned', 'building', branch_line + '\n' + branch_line, 'more than one Branch:')

    bare = sandbox / 'bare.git'
    git('init', '--bare', '-b', 'x', str(bare), cwd=sandbox)
    for wt, selector, parent_branch in [(repo / 'nested', 'child', 'x'), (repo / 'nested', 'child', 'y'),
                                        (bare, str(bare), None)]:
        file = wt / '.flow/plan.md'
        file.parent.mkdir(parents=True, exist_ok=True)
        args = ['set-status', 'building', selector]
        expected_calls = []
        if parent_branch:
            git('symbolic-ref', 'HEAD', 'refs/heads/' + parent_branch, cwd=repo)
            expected_calls = [['worktree', 'list', '--limit', '1000', '--json']]
        file.write_text('Status: planned\nBranch: x\n')
        original = file.read_bytes()
        r, calls, _ = ass3m_cmd(args, sandbox)
        assert r.returncode != 0 and calls == expected_calls and file.read_bytes() == original, r
        assert "branch 'x'" in r.stderr and 'not the top level of a Git worktree' in r.stderr, r
        assert not list(file.parent.glob('plan.md.*'))
        file.write_text('Status: planned\n')
        r, calls, _ = ass3m_cmd(args, sandbox)
        assert r.returncode == 0 and calls == expected_calls and file.read_text() == 'Status: building\n', r
        assert 'warning' in r.stderr and 'this folder' in r.stderr, r
    refuse_branch(wt_path, 'planned', 'building', 'Branch: x', 'not the top level of a Git worktree')

    for cwd in [linked / 'sub', logical_root]:
        linked_plan.write_text(f'Status: planned\n{branch_line}\n')
        r, calls, _ = ass3m_cmd(['set-status', 'building'], cwd)
        assert r.returncode == 0 and not calls and linked_plan.read_text() == f'Status: building\n{branch_line}\n', r
    print('PASS: set-status verifies the worktree root for named, bare, subdirectory and symlink targets')

    literal = sandbox / 'literal'
    git('init', '-b', 'x', str(literal), cwd=sandbox)
    commit(literal)
    git('switch', '-c', 'refs/heads/x', cwd=literal)
    full_ref = git('symbolic-ref', '--quiet', 'HEAD', cwd=literal).strip()
    assert full_ref == 'refs/heads/refs/heads/x'
    (literal / '.git/info/exclude').write_text('/.flow/\n')
    literal_plan = literal / '.flow/plan.md'
    literal_plan.parent.mkdir()
    sha = git('rev-parse', 'HEAD', cwd=literal).strip()
    (literal_plan.parent / 'review.md').write_text(f'Verdict: PASS\nReviewed SHA: {sha}\n' + clear)

    def accept_literal_plan(start, target, value):
        literal_plan.write_text(f'Status: {start}\nBranch: {value}\n')
        r, calls, _ = ass3m_cmd(['set-status', target], literal)
        assert r.returncode == 0 and not calls and 'warning' not in r.stderr, r
        assert literal_plan.read_text() == f'Status: {target}\nBranch: {value}\n'

    moves = [('planned', 'building'), ('built', 'review-pass')]
    for start, target in moves:
        accept_literal_plan(start, target, full_ref)
    refuse_branch(literal, 'planned', 'building', 'Branch: refs/heads/x', "branch 'x'", "branch 'refs/heads/x'")
    git('switch', 'x', cwd=literal)
    assert git('rev-parse', 'HEAD', cwd=literal).strip() == sha
    for start, target in moves:
        refuse_branch(literal, start, target, 'Branch: ' + full_ref, "branch 'refs/heads/x'", "branch 'x'")
    for branch in ['x', 'refs/heads/x']:
        accept_literal_plan('planned', 'building', branch)
    print('PASS: full symbolic refs distinguish literal refs/heads/x from x at one SHA')

    primary, left, right = sandbox / 'primary', sandbox / 'left', sandbox / 'right'
    git('init', '-b', 'main', str(primary), cwd=sandbox)
    commit(primary)
    (primary / '.git/info/exclude').write_text('/.flow/\n')
    for wt, branch in [(left, 'x'), (right, 'y')]:
        git('worktree', 'add', '-b', branch, str(wt), cwd=primary)
        (wt / '.flow').mkdir()
    left_dir = git('rev-parse', '--absolute-git-dir', cwd=left).strip()
    left_plan, right_plan = left / '.flow/plan.md', right / '.flow/plan.md'
    right_report = right / '.flow/review-r1.md'
    right_sha = git('rev-parse', 'HEAD', cwd=right).strip()
    right_report.write_text(f'Verdict: PASS\nReviewed SHA: {right_sha}\n' + clear)
    hook = sandbox / 'hooks/pre-commit'
    hook.parent.mkdir()
    hook.write_text('#!/bin/sh\nexec "$CLI" set-status "$MOVE" "$DEST"\n')
    hook.chmod(0o755)
    for start, target in moves:
        original = f'Status: {start}\nBranch: refs/heads/x\n'.encode()
        left_plan.write_bytes(original)
        right_plan.write_bytes(original)
        for args in [[str(right)], ['destination'], []]:
            inherited = {'GIT_DIR': left_dir}
            if not args:
                inherited['GIT_WORK_TREE'] = str(left)
            r, calls, _ = ass3m_cmd(['set-status', target, *args], right, extra_env=inherited)
            assert r.returncode != 0 and "branch 'x'" in r.stderr and "branch 'y'" in r.stderr, r
            assert left_plan.read_bytes() == right_plan.read_bytes() == original
        r = subprocess.run(['git', '-C', left, '-c', f'core.hooksPath={hook.parent}', 'hook', 'run', 'pre-commit'],
                           env=dict(env, CLI=str(REPO / 'bin/ass3m'), MOVE=target, DEST=str(right)),
                           capture_output=True, text=True)
        assert r.returncode != 0 and "branch 'y'" in r.stderr and right_plan.read_bytes() == original, r

    # Different HEADs and indices make a check against the caller observable.
    commit(left)
    (left / 'untracked').touch()
    inherited = {'GIT_DIR': left_dir, 'GIT_INDEX_FILE': str(Path(left_dir) / 'index')}
    for start, target in moves:
        right_plan.write_text(f'Status: {start}\nBranch: refs/heads/y\n')
        r, calls, _ = ass3m_cmd(['set-status', target, str(right)], left, extra_env=inherited)
        assert r.returncode == 0 and not calls and right_plan.read_text() == f'Status: {target}\nBranch: refs/heads/y\n', r
    (left / 'untracked').unlink()
    right_plan.write_text('Status: built\nBranch: refs/heads/y\n')
    original = right_plan.read_bytes()
    left_sha = git('rev-parse', 'HEAD', cwd=left).strip()
    right_report.write_text(f'Verdict: PASS\nReviewed SHA: {left_sha}\n' + clear)
    r, calls, _ = ass3m_cmd(['set-status', 'review-pass', str(right)], left, extra_env=inherited)
    assert r.returncode != 0 and 'outdated' in r.stderr and right_plan.read_bytes() == original, r
    right_report.write_text(f'Verdict: PASS\nReviewed SHA: {right_sha}\n' + clear)
    (right / 'staged').touch()
    git('add', 'staged', cwd=right)
    (right / 'staged').unlink()
    r, calls, _ = ass3m_cmd(['set-status', 'review-pass', str(right)], left, extra_env=inherited)
    assert r.returncode != 0 and 'dirty' in r.stderr and right_plan.read_bytes() == original, r
    print('PASS: set-status uses the destination plan, HEAD, evidence and index even from a linked-worktree hook')

    git('tag', 'release', cwd=literal)
    git('switch', '-c', 'refs/tags/release', cwd=literal)
    recorded = git('symbolic-ref', '--quiet', 'HEAD', cwd=literal).strip()
    assert recorded == 'refs/heads/refs/tags/release'
    for start, target in moves:
        accept_literal_plan(start, target, recorded)
    git('symbolic-ref', 'HEAD', 'refs/tags/release', cwd=literal)
    assert git('rev-parse', 'HEAD', cwd=literal).strip() == sha
    for start, target in moves:
        refuse_branch(literal, start, target, 'Branch: ' + recorded, "branch 'refs/tags/release'", 'not a branch')
    literal_plan.write_text('Status: planned\n')
    r, calls, _ = ass3m_cmd(['set-status', 'building'], literal)
    assert r.returncode == 0 and not calls and literal_plan.read_text() == 'Status: building\n', r
    assert 'warning' in r.stderr and 'Branch: <branch>' in r.stderr and 'refs/tags/' not in r.stderr, r
    print('PASS: a symbolic tag cannot stand in for a branch with the same name and SHA')

    review.write_text(evidence.replace(current_head, old_head) + clear)
    linked_plan.write_text(header.format('built').replace('Next:', branch_line + '\nNext:') + log_lines)
    refuse_review('outdated')

    review.write_text(evidence + clear)
    linked_plan.write_text(header.format('built') + log_lines)
    r, calls, _ = ass3m_cmd(['set-status', 'review-pass', str(linked)], sandbox)
    assert r.returncode == 0 and not calls and 'warning' in r.stderr, r
    assert 'Branch: refs/heads/ignore-linked' in r.stderr, r
    assert linked_plan.read_text() == header.format('review-pass') + log_lines
    print('PASS: set-status checks the plan branch before writes and no-ops and warns for legacy plans')

    def tracker_frame():
        frame = subprocess.run(
            ['zsh', '-c', 'sleep() { exit; }; source "$1" "$2"', 'tracker',
             str(ROOT / 'track.sh'), str(linked)], env=env, capture_output=True, text=True, timeout=10)
        assert frame.returncode == 0, frame.stderr
        return frame.stdout

    for boundary in ['## Checks', '  ##\tChecks', '##', 'Blocking findings:']:
        review.write_text(f'{boundary}\nVerdict: CHANGES\n')
        frame = tracker_frame()
        assert 'Review CHANGES' not in frame, frame

    review.write_text(evidence)
    assert 'review-pass · Review PASS ·' in tracker_frame()
    review.write_text(evidence + clear)
    review.with_name('review-r9.md').write_text(evidence + clear)
    review = review.with_name('review-r10.md')
    for body, displayed in [('Verdict: CHANGES\n', ' · Review CHANGES'), ('', ''), ('Verdict: INVALID\n', '')]:
        review.write_text(body)
        refuse_review('unverified')
        frame = tracker_frame()
        assert f'review-unverified{displayed} ·' in frame and 'Review PASS' not in frame, frame
    review.unlink()
    review.symlink_to('absent')
    refuse_review('unverified')
    frame = tracker_frame()
    assert 'review-unverified ·' in frame and 'Review PASS' not in frame, frame
    review.unlink()
    publish = ['publish-review', '.flow/review-r10.md']
    r, _, _ = ass3m_cmd(publish, linked, stdin=evidence + clear)
    assert r.returncode == 0 and review.read_text() == evidence + clear, r
    r, _, _ = ass3m_cmd(publish, linked, stdin='replacement')
    assert r.returncode != 0 and review.read_text() == evidence + clear, r
    dangling = review.with_name('review-r11.md')
    dangling.symlink_to('absent')
    r, _, _ = ass3m_cmd(['publish-review', '.flow/' + dangling.name], linked, stdin='replacement')
    assert r.returncode != 0 and dangling.is_symlink() and not dangling.exists(), r
    dangling.unlink()
    # A noncanonical filename does not start another round.
    review.with_name('review-r011.md').touch()
    r, _, _ = ass3m_cmd(['set-status', 'review-pass'], linked)
    assert r.returncode == 0 and 'review-pass · Review PASS ·' in tracker_frame(), r
    commit(linked)
    r, calls, _ = ass3m_cmd(['set-status', 'review-pass', str(linked)], linked)
    assert r.returncode != 0 and not calls and 'outdated' in r.stderr and linked_plan.read_text() == header.format('review-pass') + log_lines, r
    frame = tracker_frame()
    assert 'review-outdated · Review PASS (outdated) ·' in frame, frame
    review.write_text('Verdict: PASS\n')
    frame = tracker_frame()
    assert 'review-unverified · Review PASS (unverified) ·' in frame, frame
    review.write_text('Verdict: CHANGES\n')
    frame = tracker_frame()
    assert 'review-unverified · Review CHANGES ·' in frame, frame
    review.unlink()
    review.with_name('review-r9.md').unlink()
    review.with_name('review.md').unlink()
    frame = tracker_frame()
    assert 'review-unverified ·' in frame and 'Review PASS' not in frame, frame
    # On a clean checkout, a misnamed PASS cannot supersede the numbered CHANGES.
    assert not git('status', '--porcelain=v1', '--untracked-files=all', cwd=linked).strip()
    evidence = f'Verdict: PASS\nReviewed SHA: {git("rev-parse", "HEAD", cwd=linked).strip()}\n'
    linked_plan.write_text(header.format('built') + log_lines)
    review.with_name('review-r1.md').write_text(evidence.replace('PASS', 'CHANGES'))
    review.with_name('review-2.md').write_text(evidence + clear)
    r, _, _ = ass3m_cmd(['set-status', 'review-pass'], linked)
    assert r.returncode != 0 and 'unverified' in r.stderr, r
    assert 'Review CHANGES' in tracker_frame()
    r, _, _ = ass3m_cmd(['publish-review', '.flow/review-r2.md'], linked, stdin=evidence + clear)
    assert r.returncode == 0, r
    r, _, _ = ass3m_cmd(['set-status', 'review-pass'], linked)
    assert r.returncode == 0 and 'Review PASS' in tracker_frame(), r
    print('PASS: tracker marks current, outdated, and unverified review evidence')

    tested = git('rev-parse', 'HEAD', cwd=linked).strip()
    previous = git('rev-parse', 'HEAD^', cwd=linked).strip()
    older = review.with_name('test-report-9.md')
    latest = review.with_name('test-report-10.md')
    assert ' · QA Tester ' not in tracker_frame()
    older.write_text(f'Tested SHA: {tested}\nResult: PASS\n')
    review.with_name('test-report-011.md').touch()
    for result in ['PASS', 'FAIL', 'BLOCKED']:
        for sha, suffix in [(tested, ''), (previous, ' (outdated)')]:
            latest.write_text(f'Tested SHA: {sha}\nResult: {result}\n## Cases\n')
            assert f' · QA Tester {result}{suffix} ·' in tracker_frame()
    for content in ['Overall PASS', f'## Cases\nTested SHA: {tested}\nResult: PASS',
                    f'Tested SHA: {tested}\nResult: PASS\nResult: FAIL',
                    'Tested SHA: ' + '0' * 40 + '\nResult: PASS']:
        latest.write_text(content)
        assert ' · QA Tester unverified ·' in tracker_frame()
    latest.unlink()
    latest.symlink_to(older)
    assert ' · QA Tester unverified ·' in tracker_frame()
    print('PASS: terminal shows the latest Tester result alongside the phase')

    # ass3m model: the role's agent through its adapter, for a terminal (cli) or worker-start.
    def model(*args, extra_env=None):
        r, calls, _ = ass3m_cmd(['model', *args], sandbox, extra_env=extra_env)
        assert not calls, calls
        return r
    for builder_agent in ['codex', 'claude', 'antigravity', 'agy']:
        write_models(BUILDER=builder_agent)
        for R, agent in dict(AGENTS, BUILDER=builder_agent).items():
            cli_bin = 'agy' if agent in ('antigravity', 'agy') else agent
            orca_agent = 'antigravity' if agent in ('antigravity', 'agy') else agent
            flags = codex_flags(R) if agent == 'codex' else claude_flags(R)
            for args in [[], ['--for', 'cli']]:
                r = model(R.lower(), *args)
                assert r.returncode == 0 and r.stdout.split() == [cli_bin, *flags], (R, agent, args, r.stdout, r.stderr)
            r = model(R.lower(), '--for', 'worker-start')
            assert r.returncode == 0 and r.stdout.split() == ['--agent', orca_agent, *claude_flags(R)], (R, agent, r.stdout, r.stderr)
    for role in ['lead', 'reviewer', 'builder', 'tester']:
        for agy_name in ['antigravity', 'agy']:
            override = {f'ASS3M_{role.upper()}': f"{agy_name}/org/m 'quote'/e-env"}
            cli_out = model(role, extra_env=override)
            assert cli_out.returncode == 0, cli_out.stderr
            command_log.unlink(missing_ok=True)
            subprocess.run(['zsh', '-c', cli_out.stdout.strip()], cwd=sandbox, env=env, check=True)
            assert [json.loads(l) for l in command_log.read_text().splitlines()] == [["--model", "org/m 'quote'", "--effort", "e-env"]]
            ws_out = model(role, '--for', 'worker-start', extra_env=override)
            assert ws_out.returncode == 0 and '--agent antigravity ' in ws_out.stdout, ws_out.stdout
    (flow.parent / 'models.conf').write_text((flow.parent / 'models.conf').read_text() + 'SCRIBE_AGENT=codex\nSCRIBE_MODEL=t\nSCRIBE_EFFORT=e\n')
    r = model('scribe')
    assert r.returncode == 0 and r.stdout.split() == ['codex', '-m', 't', '-c', 'model_reasoning_effort=e'], r.stdout
    for agy_name in ['antigravity', 'agy']:
        r = model('scribe', extra_env={'ASS3M_SCRIBE': f'{agy_name}/m-scribe/e-scribe'})
        assert r.returncode == 0 and r.stdout.split() == ['agy', '--model', 'm-scribe', '--effort', 'e-scribe'], r.stdout
        r = model('scribe', '--for', 'worker-start', extra_env={'ASS3M_SCRIBE': f'{agy_name}/m-scribe/e-scribe'})
        assert r.returncode == 0 and r.stdout.split() == ['--agent', 'antigravity', '--model', 'm-scribe', '--effort', 'e-scribe'], r.stdout
    write_models(BUILDER='vim')
    for args in [['builder'], ['builder', '--for', 'worker-start']]:
        r = model(*args)
        assert r.returncode != 0 and not r.stdout and 'unknown agent' in r.stderr, (args, r.stdout, r.stderr)
        assert 'antigravity' in r.stderr and 'agy' in r.stderr, r.stderr
    write_models()
    for bad in [[], ['boss'], ['lead', '--for', 'vim'], ['lead', '--for'], ['a-b'], ['lead', 'x', 'y']]:
        r = model(*bad)
        assert r.returncode != 0 and not r.stdout, (bad, r.stdout)
    assert 'unknown role' in model('boss').stderr
    real = dict(l.split('=', 1) for l in (ROOT / 'models.conf').read_text().splitlines() if l and not l.startswith('#'))
    real_roles = roles_and_skills(REPO)
    (flow.parent / 'models.conf').write_text((ROOT / 'models.conf').read_text())
    for role in real_roles:
        r = model(role)
        assert r.returncode == 0 and r.stdout.split()[0] == real[role.upper() + '_AGENT'], (role, r.stdout, r.stderr)
    tester_agent = real['TESTER_AGENT']
    tester_model = real['TESTER_MODEL']
    tester_effort = real['TESTER_EFFORT']
    tester_worker_flags = ['--model', tester_model, '--effort', tester_effort]
    tester_cli_flags = ['-m', tester_model, '-c', f'model_reasoning_effort={tester_effort}'] if tester_agent == 'codex' else tester_worker_flags
    r = model('tester')
    assert r.returncode == 0 and r.stdout.split() == [tester_agent, *tester_cli_flags], (r.stdout, r.stderr)
    git('config', '--local', 'ass3m.tester', 'claude/test-override/medium', cwd=fresh)
    r, calls, _ = ass3m_cmd(['model', 'tester'], fresh)
    assert r.returncode == 0 and not calls, (r.stderr, calls)
    assert r.stdout.split() == ['claude', '--model', 'test-override', '--effort', 'medium'], r.stdout
    git('config', '--local', '--unset', 'ass3m.tester', cwd=fresh)
    print('PASS: ass3m model looks roles up by name, maps each agent through its adapter, refuses unknown roles/agents')

    # ass3m start: one launcher for every role, flags from models.conf, request points to the role file first.
    (home / '.agents').mkdir()
    (home / '.agents/ass3m').symlink_to(REPO / 'agents/ass3m')
    req = wt_path / ".flow/request ' $UNSET `touch INJECTED`.md"
    task_title = lambda role: f'Read ~/.agents/ass3m/{role}.md before anything else.'
    shutil.copyfile(REPO / 'agents/ass3m/tester-request.template.md', req)
    r, calls, _ = ass3m_cmd(['start', 'tester', str(req)], sandbox)
    assert r.returncode == 0 and calls == [['orchestration', 'worker-start', '--agent', tester_agent, *tester_worker_flags,
                                          '--worktree', 'current', '--spec-file', str(req),
                                          '--task-title', task_title('tester'), '--json']], (r.stderr, calls)
    req.write_text('# Tester request\n\n' + req.read_text())
    r, calls, _ = ass3m_cmd(['start', 'tester', str(req)], sandbox)
    assert r.returncode == 1 and not calls and 'the first line' in r.stderr, (r.stderr, calls)

    write_models()
    head = lambda role: f'Read `~/.agents/ass3m/{role}.md` before anything else.\n\nRole: {role}\n'
    for role in ['lead', 'tester', 'reviewer', 'builder']:
        req.write_text(head(role))
        for extra, sel in [([], 'current'), ([str(wt_path)], 'path:' + str(wt_path)), (['id:wt-1'], 'id:wt-1')]:
            for keep in [[], ['--keep-open']]:   # without the flag the worker closes after reporting
                r, calls, _ = ass3m_cmd(['start', *keep, role, str(req), *extra], sandbox)
                assert r.returncode == 0, r.stderr
                expected = [['orchestration', 'worker-start', '--agent', AGENTS[role.upper()], *claude_flags(role.upper()),
                             '--worktree', sel, '--spec-file', str(req), '--task-title', task_title(role), *keep, '--json']]
                if sel == 'id:wt-1':
                    expected.insert(0, ['worktree', 'show', '--worktree', sel, '--json'])
                assert calls == expected, calls
    r, calls, _ = ass3m_cmd(['start', 'builder', '.flow/' + req.name], wt_path)
    assert r.returncode == 0 and value(calls[0], '--spec-file') == str(req), (r.stderr, calls)
    req.write_text('Read ~/.agents/ass3m/reviewer.md before anything else.\n')   # backticks optional
    r, calls, _ = ass3m_cmd(['start', 'reviewer', str(req)], sandbox)
    assert r.returncode == 0 and len(calls) == 1, (r.stderr, calls)
    for text, args in [(head('reviewer'), ['builder', str(req)]),              # another role's request
                       ('# Review request\n\n' + head('reviewer'), ['reviewer', str(req)]),   # not the first line
                       ('Review this commit.\n', ['reviewer', str(req)]),
                       (head('reviewer'), ['boss', str(req)]),                 # unknown role
                       (head('reviewer'), ['reviewer', str(wt_path / '.flow/no.md')]),
                       (head('reviewer'), ['reviewer']),
                       (head('reviewer'), ['reviewer', str(req), 'current', 'x']),
                       (head('reviewer'), ['--keep-open']),
                       (head('reviewer'), ['reviewer', str(req), '--keep-open', 'x'])]:
        req.write_text(text)
        r, calls, _ = ass3m_cmd(['start', *args], sandbox)
        assert r.returncode != 0 and not calls and not r.stdout, (text, args, r.stderr, calls)
    assert 'unknown role' in ass3m_cmd(['start', 'boss', str(req)], sandbox)[0].stderr
    write_models(REVIEWER='vim')
    r, calls, _ = ass3m_cmd(['start', 'reviewer', str(req)], sandbox)
    assert r.returncode != 0 and not calls and 'unknown agent' in r.stderr, (r.stderr, calls)
    write_models()
    assert not (wt_path / 'INJECTED').exists() and not (sandbox / 'INJECTED').exists()
    print('PASS: ass3m start passes the role flags, the request and --keep-open only when asked, refuses unknown roles and requests not opening with the role file')

    e2e = REPO / 'agents/ass3m/e2e'
    e2e_bin = sandbox / 'e2e-bin'
    e2e_bin.mkdir()
    pw_log = sandbox / 'pw.jsonl'

    def tool(directory, name, script):
        path = directory / name
        path.write_text(script)
        path.chmod(0o755)

    tool(e2e_bin, 'node', '#!/bin/sh\nprintenv NODE_VERSION\n')
    tool(e2e_bin, 'playwright-cli', """#!/usr/bin/env python3
import json, os, sys
with open(os.environ['PW_LOG'], 'a') as f:
    print(json.dumps([sys.argv[1:], os.getcwd(), *[os.environ.get(k) for k in (
        'PLAYWRIGHT_MCP_CONFIG', 'PLAYWRIGHT_MCP_OUTPUT_DIR', 'PLAYWRIGHT_CLI_SESSION',
    )]]), file=f)
if sys.argv[1:] == ['--version']:
    print(os.environ['PW_VERSION'])
""")
    e2e_env = dict(env, PATH=str(e2e_bin) + os.pathsep + env['PATH'],
                   NODE_VERSION='v24.22.2', PW_VERSION='0.1.26', PW_LOG=str(pw_log))
    pw_worktree = sandbox / 'Web worktree!'
    git('init', '-q', str(pw_worktree), cwd=sandbox)
    sub = pw_worktree / 'sub'
    sub.mkdir()
    (pw_worktree / '.flow').mkdir()

    def run_pw(args, cwd=sub, **overrides):
        pw_log.unlink(missing_ok=True)
        r = subprocess.run([e2e / 'pw', *args], cwd=cwd, env=dict(e2e_env, **overrides),
                           capture_output=True, text=True)
        calls = [json.loads(line) for line in pw_log.read_text().splitlines()] if pw_log.exists() else []
        return r, calls

    r, calls = run_pw(['t1', 'open', 'http://localhost:3000/?label=a b'])
    assert r.returncode == 0, r.stderr
    evidence = pw_worktree / '.flow/test/evidence/t1'
    assert calls[0][0] == ['--version'], calls
    assert calls[1] == [['open', 'http://localhost:3000/?label=a b', f'--config={e2e / "playwright-cli.json"}'],
                        str(pw_worktree),
                        str(e2e / 'playwright-cli.json'), str(evidence), calls[1][-1]], calls
    assert re.fullmatch(r'Web-worktree--[0-9a-f]{16}-t1', calls[1][-1]), calls
    same_name = sandbox / 'other' / pw_worktree.name
    same_name.mkdir(parents=True)
    git('init', '-q', str(same_name), cwd=sandbox)
    (same_name / '.flow').mkdir()
    r, same_name_calls = run_pw(['t1', 'open'], same_name)
    assert r.returncode == 0 and same_name_calls[-1][-1] != calls[-1][-1], (r, same_name_calls)
    assert stat.S_IMODE(evidence.stat().st_mode) == 0o700
    r, calls = run_pw(['t1', 'close'], PW_VERSION='99.0.0')
    assert r.returncode == 0 and [call[0] for call in calls] == [['close']], (r, calls)
    for args, cwd, overrides, message in [
        (['t2', 'open'], sub, {'NODE_VERSION': 'v18.20.2'}, 'Node'),
        (['t2', 'open'], sub, {'PW_VERSION': '99.0.0'}, '0.1.26'),
        (['../escape', 'open'], sub, {}, 'run id'),
        (['t2'], sub, {}, 'usage'),
        (['t2', 'open'], sandbox, {}, 'git worktree'),
        (['t2', 'open'], fresh, {}, '.flow'),
    ]:
        r, calls = run_pw(args, cwd, **overrides)
        want = [['--version']] if 'PW_VERSION' in overrides else []
        assert r.returncode == 1 and message in r.stderr and [call[0] for call in calls] == want, (r, calls)
    assert not (evidence.parent / 't2').exists()
    print('PASS: pw isolates its worktree session and evidence, enforces pins, and rejects invalid runs')

    doctor_bin = sandbox / 'doctor-bin'
    doctor_bin.mkdir()
    doctor_home = sandbox / 'doctor-home'
    doctor_home.mkdir()
    sdk = sandbox / 'android sdk'
    (sdk / 'emulator').mkdir(parents=True)
    xcrun_log = sandbox / 'xcrun.log'
    tool(doctor_bin, 'uname', '#!/bin/sh\nprintf "%s\\n" "${FIXTURE_UNAME:-Linux}"\n')
    tool(doctor_bin, 'xcrun', '''#!/bin/sh
printf '%s\\t' "$@" >> "$FIXTURE_XCRUN_LOG"
printf '\\n' >> "$FIXTURE_XCRUN_LOG"
case "$*" in
    'simctl list runtimes') printf '%s\\n' "$FIXTURE_RUNTIMES" ;;
    'simctl list devices booted')
        if [ "$FIXTURE_DEVICES_FAIL" = 1 ]; then
            printf '%s\\n' 'fixture: unable to list booted simulators' >&2
            exit 7
        fi
        printf '%s\\n' "$FIXTURE_DEVICES" ;;
    *) exit 98 ;;
esac
''')
    doctor_env = dict(env, PATH=str(doctor_bin), HOME=str(doctor_home), ANDROID_HOME=str(sdk),
                      NODE_VERSION='v24.22.2', PW_VERSION='0.1.26', FIXTURE_MAESTRO_VERSION='2.13.0',
                      JAVA_VERSION='17.0.12', FIXTURE_XCRUN_LOG=str(xcrun_log),
                      FIXTURE_RUNTIMES='== Runtimes ==\niOS 27.0 (27.0 - TEST)')

    def doctor(*args, **overrides):
        xcrun_log.unlink(missing_ok=True)
        result = subprocess.run([REPO / 'bin/ass3m', 'doctor', *args], cwd=sandbox,
                                env=dict(doctor_env, **overrides), capture_output=True, text=True)
        assert not list(doctor_home.iterdir())
        return result

    def doctor_status(result):
        assert result.returncode == 0, (result.stdout, result.stderr)
        assert not xcrun_log.exists(), xcrun_log.read_text()
        return {tool: status for status, tool, _ in (line.split(' ', 2) for line in result.stdout.splitlines())}

    doctor_tools = {'node', 'playwright-cli', 'Chrome', 'maestro', 'Java', 'adb', 'AVDs'}
    missing = doctor_status(doctor())
    assert missing == dict.fromkeys(doctor_tools, 'missing') | {'iOS': 'skipped'}, missing
    for name, script in [
        ('node', 'echo "$NODE_VERSION"'),
        ('playwright-cli', 'echo "$PW_VERSION"'),
        ('google-chrome', 'echo "Google Chrome 159"'),
        ('maestro', 'echo "Upgrade notice"; echo "$FIXTURE_MAESTRO_VERSION"'),
        ('java', r'echo "java version \"$JAVA_VERSION\"" >&2'),
        ('adb', 'echo "Android Debug Bridge"'),
    ]:
        tool(doctor_bin, name, '#!/bin/sh\n' + script + '\n')
    tool(sdk / 'emulator', 'emulator', '#!/bin/sh\necho other-avd\necho ass3m-e2e\n')

    installed = doctor_status(doctor())
    assert installed == dict.fromkeys(doctor_tools, 'ok') | {'iOS': 'skipped'}, installed
    changed = doctor_status(doctor(NODE_VERSION='v18.20.2', PW_VERSION='0.1.27',
                                  FIXTURE_MAESTRO_VERSION='2.14.0', JAVA_VERSION='21.0.1'))
    assert changed == installed | dict.fromkeys(['node', 'playwright-cli', 'maestro', 'Java'], 'mismatch'), changed
    bad = doctor('--typo')
    assert bad.returncode == 1 and 'usage' in bad.stderr and not bad.stdout, bad

    runtime_call = ['simctl', 'list', 'runtimes']
    devices_call = ['simctl', 'list', 'devices', 'booted']

    def assert_ios_doctor(result, expected_lines, expected_calls):
        assert result.returncode == 0 and not result.stderr, (result.stdout, result.stderr)
        lines = result.stdout.splitlines()
        ios_lines = [line for line in lines if line.split(' ', 2)[1] in {'iOS', 'iOS-booted'}]
        assert ios_lines == expected_lines, ios_lines
        start = lines.index(expected_lines[0])
        assert lines[start:start + len(expected_lines)] == expected_lines, lines
        entries = xcrun_log.read_text().splitlines() if xcrun_log.exists() else []
        calls = [line.rstrip('\t').split('\t') for line in entries]
        assert calls == expected_calls, calls

    runtime_ok = 'ok iOS iOS 27.0 (27.0 - TEST)'
    iphone = 'iPhone 18 Pro Max (11111111-2222-3333-4444-555555555555)'
    ios_27 = f'-- iOS 27.0 --\n    {iphone} (Booted)'
    assert_ios_doctor(doctor(FIXTURE_UNAME='Darwin', FIXTURE_DEVICES=ios_27),
                      [runtime_ok, f'ok iOS-booted {iphone} on iOS 27.0'], [runtime_call, devices_call])
    older_iphone = 'iPhone 16 (66666666-7777-8888-9999-AAAAAAAAAAAA)'
    ios_18 = f'-- iOS 18.6 --\n    {older_iphone} (Booted)'
    watch = '-- watchOS 12.0 --\n    Apple Watch (AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE) (Booted)'
    for devices, expected in [
        ('-- iOS 18.6 --\n-- iOS 27.0 --', 'none'),
        (f'{ios_18}\n{watch}\n{ios_27}', f'{older_iphone} on iOS 18.6, {iphone} on iOS 27.0'),
        (watch, 'none'),
    ]:
        assert_ios_doctor(doctor(FIXTURE_UNAME='Darwin', FIXTURE_DEVICES=devices),
                          [runtime_ok, f'ok iOS-booted {expected}'], [runtime_call, devices_call])
    assert_ios_doctor(doctor(FIXTURE_UNAME='Darwin', FIXTURE_DEVICES_FAIL='1'),
                      [runtime_ok, 'missing iOS-booted could not list booted simulators'], [runtime_call, devices_call])
    assert_ios_doctor(doctor(FIXTURE_UNAME='Darwin', FIXTURE_RUNTIMES='== Runtimes =='),
                      ['missing iOS In Xcode Settings → Components, download the iOS 27.0 runtime.'], [runtime_call])
    assert_ios_doctor(doctor(), ['skipped iOS Simulator requires macOS'], [])
    print('PASS: doctor reports tools and booted iOS simulators with read-only calls and an empty HOME')

    installed_home = fresh_install_home()
    (sandbox / 'foreign.md').touch()
    foreign_links = {'.claude/CLAUDE.md': '../../foreign.md', '.codex/AGENTS.md': 'missing.md'}
    for name, target in foreign_links.items():
        dst = installed_home / name
        dst.parent.mkdir()
        dst.symlink_to(target)
    r = run_install(installed_home)
    assert r.returncode == 0, r.stderr
    for name, target in foreign_links.items():
        assert os.readlink(installed_home / name) == target, ('personal link changed', name)
    linked_pw = installed_home / '.agents/ass3m/e2e/pw'
    assert linked_pw.resolve() == (e2e / 'pw').resolve() and os.access(linked_pw, os.X_OK)
    assert not (installed_home / '.ass3m-backups').exists()
    r = run_install(installed_home, '--replace-instructions')
    assert r.returncode == 0, r.stderr
    backups = list((installed_home / '.ass3m-backups').glob('*'))
    assert len(backups) == 1, (r.stdout, backups)
    for name, target in foreign_links.items():
        assert os.readlink(backups[0] / name) == target
        assert (installed_home / name).resolve() == (REPO / 'agents/AGENTS.md').resolve()

    for args in [(), ('--status',)]:
        r = run_install(installed_home, *args)
        assert r.returncode == 0, (args, r.stdout, r.stderr)
        assert list((installed_home / '.ass3m-backups').glob('*')) == backups
    print('PASS: installer backs up foreign and dangling links, keeps repeat installs free of backups, and reports the install')

    original = 'Original user instructions\n'
    home3 = fresh_install_home()
    common = home3 / '.agents/AGENTS.md'
    common.parent.mkdir()
    common.write_text(original)
    r = run_install(home3, '--copy')
    assert r.returncode == 0 and common.read_text() == original, r
    copied_pw = home3 / '.agents/ass3m/e2e/pw'
    assert copied_pw.is_file() and not copied_pw.is_symlink() and os.access(copied_pw, os.X_OK)
    assert copied_pw.read_bytes() == linked_pw.read_bytes()
    status = run_install(home3, '--status')
    assert status.returncode == 0, (status.stdout, status.stderr)
    assert not os.path.lexists(home3 / '.codex/AGENTS.md')
    assert not os.path.lexists(home3 / '.claude/CLAUDE.md')
    r = run_install(home3, '--copy', '--replace-instructions')
    assert r.returncode == 0, r
    first, = (home3 / '.ass3m-backups').iterdir()
    assert (first / '.agents/AGENTS.md').read_text() == original
    inode = common.stat().st_ino
    assert run_install(home3, '--copy').returncode == 0
    assert list(first.parent.iterdir()) == [first] and common.stat().st_ino == inode
    assert run_install(home3).returncode == 0 and common.is_symlink()
    assert len(list(first.parent.iterdir())) == 2
    print('PASS: personal common instructions stay local; explicit replacement, repeat copy and mode change')

    def ok_install(h, *args):
        result = run_install(h, *args)
        assert result.returncode == 0, (args, result.stdout, result.stderr)
        return result.stdout

    def refused(h, *args, mentions):
        result = run_install(h, *args)
        assert result.returncode != 0 and str(mentions) in result.stderr, (args, result)

    for occupant in ('file', 'directory', 'dangling', 'exact', 'edited'):
        occupied_home = fresh_install_home()
        ok_install(occupied_home)
        dest = occupied_home / '.local/bin/ass3m'
        legacy = REPO / 'bin/ass3m'
        dest.rename(dest.with_name('managed-link'))
        if occupant in ('file', 'edited'):
            dest.write_text(original)
        elif occupant == 'directory':
            dest.mkdir()
        else:
            dest.symlink_to(legacy if occupant == 'exact' else 'missing')
        receipt = occupied_home / '.ass3m-install/state.json'
        if occupant != 'edited':
            state = json.loads(receipt.read_bytes())
            del state['owned']['.local/bin/ass3m']
            receipt.write_text(json.dumps(state))
        before = (dest.lstat().st_ino, legacy.lstat().st_ino, receipt.read_bytes())
        refused(occupied_home, '--copy', mentions=dest)
        assert (dest.lstat().st_ino, legacy.lstat().st_ino, receipt.read_bytes()) == before
        dest.rename(dest.with_name('personal-entry'))
        ok_install(occupied_home)
        assert dest.resolve() == legacy.resolve()

    # The older run cannot replace a newer successor. Uninstall keeps the originals available.
    refused(home3, '--restore', first.name, mentions=common)
    assert common.is_symlink() and (first / '.agents/AGENTS.md').read_text() == original
    ok_install(home3, '--uninstall')
    ok_install(home3, '--uninstall')
    ok_install(home3, '--restore', first.name)
    assert common.read_text() == original and (first / '.agents/AGENTS.md').read_text() == original
    assert not (home3 / '.local/bin/ass3m').exists()
    refused(home3, '--uninstall', mentions=common)
    assert common.read_text() == original
    for name in foreign_links:
        assert (installed_home / name).resolve() == REPO / 'agents/AGENTS.md'
    ok_install(installed_home, '--restore', backups[0].name)
    ok_install(installed_home, '--restore', backups[0].name)
    for name, target in foreign_links.items():
        assert os.readlink(installed_home / name) == os.readlink(backups[0] / name) == target
    assert (installed_home / '.local/bin/ass3m').exists()
    print('PASS: selected restore requires vacancy or its own successor and retains backups')

    edited = fresh_install_home()
    ok_install(edited, '--copy')
    ok_install(edited, '--status')
    extra = edited / '.agents/skills/tdd/personal.txt'
    extra.write_text('personal')
    launcher = edited / '.local/bin/ass3m'
    launcher.write_text('my launcher')
    alias = edited / '.claude/CLAUDE.md'
    alias.unlink()
    middle = edited / 'instructions'
    middle.symlink_to('.agents/AGENTS.md')
    alias.symlink_to('../instructions')
    refused(edited, '--uninstall', mentions=alias)
    assert extra.read_text() == 'personal' and launcher.read_text() == 'my launcher'
    assert alias.read_bytes() == (REPO / 'agents/AGENTS.md').read_bytes()
    assert not os.path.lexists(edited / '.codex/AGENTS.md')
    assert not (edited / '.orca/ass3m/runtime').exists()

    protected_home = fresh_install_home()
    alias = protected_home / '.claude/CLAUDE.md'
    alias.parent.mkdir()
    alias.symlink_to('../.agents/AGENTS.md')
    refused(protected_home, mentions=protected_home / '.agents/ass3m')
    assert not (protected_home / '.ass3m-install').exists()
    (protected_home / '.agents').mkdir()
    output = ok_install(protected_home)
    assert str(alias) in output and alias.is_symlink() and not alias.exists()
    assert not os.path.lexists(protected_home / '.codex/AGENTS.md')
    ok_install(protected_home, '--status')
    print('PASS: uninstall preserves edited copies, foreign aliases and their shared referent')

    for flags in [(), ('--copy',)]:
        route_home = fresh_install_home()
        (route_home / 'personal.md').write_text(original)
        alias = route_home / '.claude/CLAUDE.md'
        alias.parent.mkdir()
        alias.symlink_to('../.local/bin/../../personal.md')
        assert not alias.exists()
        result = run_install(route_home, *flags)
        assert result.returncode != 0, result
        assert not alias.exists(), 'creating launcher parents activated personal instructions'
        assert str(alias) in result.stderr and str(route_home / '.local/bin/ass3m') in result.stderr
        assert not (route_home / '.local').exists() and not (route_home / '.orca').exists()

    retained_home = fresh_install_home()
    ok_install(retained_home, '--copy')
    instruction = retained_home / '.claude/CLAUDE.md'
    instruction.unlink()
    instruction.symlink_to('../.local/bin/ass3m')
    refused(retained_home, '--uninstall', mentions=instruction)
    assert instruction.is_file() and (retained_home / '.orca/ass3m/models.conf').is_file()
    assert (retained_home / '.agents/ass3m/lead.md').is_file()

    previous_checkout = sandbox / 'previous-install-source'
    shutil.copytree(REPO, previous_checkout, symlinks=True, ignore=shutil.ignore_patterns('.git', '.flow'))
    old_cli = previous_checkout / 'bin/ass3m'
    old_cli.write_text(old_cli.read_text().replace('Usage: ass3m ', 'Usage: previous '))
    for mode in [(), ('--copy',)]:
        upgrade_home = fresh_install_home()
        before = run_install(upgrade_home, *mode, checkout=previous_checkout)
        assert before.returncode == 0, before.stderr
        canonical = upgrade_home / '.local/bin/ass3m'
        receipt = upgrade_home / '.ass3m-install/state.json'
        ok_install(upgrade_home, *mode)
        backup, = (upgrade_home / '.ass3m-backups').iterdir()
        first_receipt = receipt.read_bytes()
        ok_install(upgrade_home, *mode)
        assert receipt.read_bytes() == first_receipt and list(backup.parent.iterdir()) == [backup]
        ok_install(upgrade_home, '--restore', backup.name)
        for command in (canonical,):
            response = subprocess.run([command, '--help'], cwd=sandbox, env=dict(env, HOME=str(upgrade_home)),
                                      check=True, capture_output=True, text=True)
            assert 'Usage: previous ' in response.stdout

    customized_home = fresh_install_home()
    ok_install(customized_home, '--copy')
    live_runtime = customized_home / '.orca/ass3m'
    config = live_runtime / 'models.conf'
    customized = config.read_bytes() + b'\n# Local configuration\n'
    config.write_bytes(customized)
    for args in [('--copy',), (), ('--status',), ('--uninstall',), ('--copy',)]:
        ok_install(customized_home, *args)
        assert config.read_bytes() == customized
    assert (live_runtime / 'runtime/models.conf').read_bytes() != customized

    if hasattr(os, 'chflags') and hasattr(stat, 'UF_HIDDEN'):
        flags_home = fresh_install_home()
        dest = flags_home / '.agents/AGENTS.md'
        dest.parent.mkdir()
        dest.write_text(original)
        if sys.platform == 'darwin':
            subprocess.run(['/bin/chmod', '+a', 'everyone allow readattr', dest], check=True)
        ok_install(flags_home, '--copy', '--replace-instructions')
        backup, = (flags_home / '.ass3m-backups').iterdir()
        before = dest.lstat()
        os.chflags(dest, before.st_flags | stat.UF_HIDDEN)
        assert dest.lstat().st_flags & stat.UF_HIDDEN and dest.lstat().st_mtime_ns == before.st_mtime_ns
        refused(flags_home, '--restore', backup.name, mentions=dest)
        refused(flags_home, '--uninstall', mentions=dest)
        assert dest.lstat().st_ino == before.st_ino and dest.lstat().st_flags & stat.UF_HIDDEN
        assert (backup / '.agents/AGENTS.md').read_text() == original
        assert not (flags_home / '.orca/ass3m/runtime').exists()
        dest.unlink()
        ok_install(flags_home, '--restore', backup.name)
        if sys.platform == 'darwin':
            assert 'allow readattr' in subprocess.check_output(['/bin/ls', '-led', dest], text=True)
        print('PASS: restore and uninstall preserve a managed copy with only a BSD flag edit')
    else:
        print('SKIP: BSD file flags unavailable on this platform')

    attrs_home = fresh_install_home()
    dest = attrs_home / '.agents/AGENTS.md'
    dest.parent.mkdir()
    dest.write_text(original)

    def set_note(path, value):
        if sys.platform == 'darwin':
            subprocess.run(['/usr/bin/xattr', '-w', 'com.example.note', value, path], check=True, capture_output=True)
        else:
            os.setxattr(path, 'user.ass3m.note', value.encode())

    def note(path):
        if sys.platform == 'darwin':
            return subprocess.check_output(['/usr/bin/xattr', '-p', 'com.example.note', path]).rstrip(b'\n')
        return os.getxattr(path, 'user.ass3m.note')

    try:
        set_note(dest, 'original note')
    except (AttributeError, OSError, subprocess.CalledProcessError) as error:
        if isinstance(error, OSError) and error.errno not in (errno.ENOTSUP, errno.EOPNOTSUPP):
            raise
        if isinstance(error, subprocess.CalledProcessError) and b'not supported' not in error.stderr.lower():
            raise
        print('SKIP: extended attributes unavailable on disposable HOME', error)
    else:
        ok_install(attrs_home, '--copy', '--replace-instructions')
        saved, = (attrs_home / '.ass3m-backups').iterdir()
        set_note(dest, 'edited note')
        child = attrs_home / '.agents/skills/tdd/SKILL.md'
        set_note(child, 'personal skill metadata')
        refused(attrs_home, '--restore', saved.name, mentions=dest)
        refused(attrs_home, mentions=child.parent)
        refused(attrs_home, '--uninstall', mentions=dest)
        assert note(dest) == b'edited note' and note(child) == b'personal skill metadata'
        assert note(saved / '.agents/AGENTS.md') == b'original note'
        dest.unlink()
        ok_install(attrs_home, '--restore', saved.name)
        assert dest.read_text() == original and note(dest) == b'original note'
        print('PASS: managed copies retain xattr-only edits and selected restore preserves original metadata')

    unsafe_home = fresh_install_home()
    (unsafe_home / '.claude').mkdir()
    foreign = sandbox / 'other-skills'
    foreign.mkdir()
    (unsafe_home / '.claude/skills').symlink_to(foreign)
    refused(unsafe_home, mentions=unsafe_home / '.claude/skills')
    assert not list(foreign.iterdir()) and not (unsafe_home / '.orca').exists()

    legacy = fresh_install_home()
    old = legacy / '.ass3m-backups/20261216120000-abcdef'
    (old / '.agents').mkdir(parents=True)
    (old / '.agents/AGENTS.md').write_text('legacy')
    (old / '.mystery').write_text('unknown')
    refused(legacy, '--restore', old.name, mentions='Usage:')
    assert not (legacy / '.agents/AGENTS.md').exists()
    for selector in ('..', '/tmp/run', old.name + '/', ''):
        refused(legacy, '--restore', selector, mentions='Usage:')
    print('PASS: unsafe ancestors and selectors are refused; historical IDs require archived extraction')

    legacy_install = fresh_install_home()
    legacy_link = legacy_install / '.orca/ass3m/runtime'
    legacy_link.parent.mkdir(parents=True)
    legacy_link.symlink_to(REPO / 'ass3m')
    legacy_file = legacy_install / '.agents/AGENTS.md'
    legacy_file.parent.mkdir()
    shutil.copy2(REPO / 'agents/AGENTS.md', legacy_file)
    ok_install(legacy_install)
    refused(legacy_install, '--uninstall', mentions=legacy_file)
    assert os.readlink(legacy_link) == str(REPO / 'ass3m')
    assert legacy_file.read_bytes() == (REPO / 'agents/AGENTS.md').read_bytes()
    assert not os.path.lexists(legacy_install / '.codex/AGENTS.md')

    mixed = fresh_install_home()
    claude = mixed / '.claude/CLAUDE.md'
    claude.mkdir(parents=True)
    (claude / 'personal').write_text(original)
    ok_install(mixed, '--copy', '--replace-instructions')
    backup, = (mixed / '.ass3m-backups').iterdir()
    assert (backup / '.claude/CLAUDE.md/personal').read_text() == original
    claude.unlink()
    claude.write_text('later edit')
    refused(mixed, '--restore', backup.name, mentions=claude)
    assert claude.read_text() == 'later edit' and (backup / '.claude/CLAUDE.md/personal').read_text() == original
    print('PASS: pre-receipt matches remain unowned and edited instruction successors survive restore')

    checkout = sandbox / 'disposable-install-checkout'
    shutil.copytree(REPO, checkout, ignore=shutil.ignore_patterns('.git', '.flow'))
    linked_home = fresh_install_home()
    assert run_install(linked_home, checkout=checkout).returncode == 0
    shutil.rmtree(checkout)
    dangling = linked_home / '.local/bin/ass3m'
    assert dangling.is_symlink() and not dangling.exists()
    ok_install(linked_home, '--uninstall')
    assert not os.path.lexists(dangling)

    # Stop the child process precisely between saving the original and publishing the replacement.
    injection = sandbox / 'interrupted-install'
    injection.mkdir()
    wrapper = injection / 'python3'
    wrapper.write_text('#!' + shutil.which('python3') + '\n' + """import json, os, sys
from pathlib import Path
def interrupt(event, args):
    home = Path(os.environ['HOME'])
    if event == 'os.rename' and os.environ.get('STOP_RECEIPT') and args[1] == str(home / '.ass3m-install/state.json'):
        os._exit(71)
    stop_entry = os.environ.get('STOP_ENTRY')
    if stop_entry and event in ('ctypes.dlopen', 'os.rename'):
        receipt = home / '.ass3m-install/state.json'
        if receipt.is_file():
            pending = json.loads(receipt.read_bytes()).get('pending')
            if pending and pending['name'] == stop_entry:
                stage = os.environ.get('STOP_STAGE', 'moved')
                work = home / '.ass3m-install' / pending['work']
                staged = work / 'new'
                is_uninstall = '--uninstall' in pending.get('args', [])
                outgoing = (work / 'previous') if is_uninstall else (home / '.ass3m-backups' / pending['run'] / stop_entry)
                if stage == 'staged' and event == 'ctypes.dlopen' and (os.path.lexists(staged) or is_uninstall) and not os.path.lexists(outgoing):
                    os._exit(71)
                if stage == 'moved' and os.path.lexists(outgoing) and (
                        (event == 'ctypes.dlopen' and os.path.lexists(staged))
                        or (is_uninstall and event == 'os.rename')):
                    os._exit(71)
                if stage == 'published' and event == 'os.rename' and not os.path.lexists(staged) and (pending.get('before') is None or os.path.lexists(outgoing)):
                    os._exit(71)
    elif '--restore' in sys.argv:
        if os.environ.get('STOP_AFTER_PUBLISH'):
            if event == 'os.rename' and list(home.glob('.ass3m-install/*/previous')):
                os._exit(71)
        elif event == 'ctypes.dlopen' and list(home.glob('.ass3m-install/*/new')):
            os._exit(71)
    elif event == 'ctypes.dlopen' and not os.path.lexists(home / '.agents/AGENTS.md'):
        if list(home.glob('.ass3m-backups/*/.agents/AGENTS.md')):
            os._exit(71)
sys.addaudithook(interrupt)
sys.argv = sys.argv[sys.argv.index('-'):]
exec(sys.stdin.read())
""")
    wrapper.chmod(0o755)
    audit = {'PATH': str(injection) + os.pathsep + env['PATH']}
    for history in (False, True):
        h = fresh_install_home()
        private = h / '.ass3m-install'
        journal = private / 'migration.json'
        if history:
            if not os.environ.get('ASS3M_TEST_V070'):
                continue
            release = Path(os.environ['ASS3M_TEST_V070'])
            assert run_install(h, '--copy', checkout=release).returncode == 0
            key = run_install(h, '--migrate').stdout.split()[1]
            assert run_install(h, '--rollback-migration', key).returncode == 0
            assert run_install(h, '--uninstall', checkout=release).returncode == 0
            archive = h / '.ass3m-backups' / ('migration-' + key) / 'models.conf'
            before = journal.read_bytes(), archive.read_bytes()
        args = ('--copy', '--plugin')
        stopped = run_install(h, *args, extra_env={**audit, 'STOP_RECEIPT': '1'})
        assert stopped.returncode == 71 and not (private / 'state.json').exists(), stopped
        orphan, = private.glob('tmp*')
        raw = orphan.read_bytes()
        assert json.loads(raw)['owned'] == {}
        def refuse_orphan():
            for flags in [('--copy',), (*args, '--dry-run')]:
                result = run_install(h, *flags)
                assert result.returncode and str(private) in result.stderr and not (private / 'state.json').exists(), result
        orphan.write_bytes(raw.replace(b'"version": 4', b'"version": 3'))
        refuse_orphan()
        orphan.write_bytes(raw)
        private.chmod(0o777)
        refuse_orphan()
        private.chmod(0o700)
        other = h / 'other'
        os.link(orphan, other)
        refuse_orphan()
        other.unlink()
        orphan.rename(other)
        orphan.symlink_to(other)
        refuse_orphan()
        orphan.unlink()
        other.rename(orphan)
        orphan.chmod(0o666)
        refuse_orphan()
        orphan.chmod(0o600)
        if history:
            orphan.write_bytes(b'')
        preview = run_install(h, *args, '--dry-run')
        assert preview.returncode == 0 and json.loads(preview.stdout.splitlines()[-1])['state'] == 'missing', preview
        assert not (private / 'state.json').exists()
        retry = run_install(h, *(args if history else ('--copy',)))
        assert retry.returncode == 0 and run_install(h, '--status').returncode == 0, retry
        if history:
            assert before == (journal.read_bytes(), archive.read_bytes())
        print('PASS: first receipt interrupted before publication, safe retry with history', history)

    if os.environ.get('ASS3M_TEST_V070'):
        h = fresh_install_home()
        assert run_install(h, '--copy', checkout=release).returncode == 0
        assert run_install(h, '--uninstall', '--plugin', checkout=release).returncode == 0
        args = ('--copy', '--replace-instructions')
        stopped = run_install(h, *args, extra_env={**audit, 'STOP_ENTRY': '.agents/AGENTS.md', 'STOP_STAGE': 'moved'})
        assert stopped.returncode == 71, stopped
        alias = h / '.claude/CLAUDE.md'
        alias.unlink()
        alias.symlink_to(h / 'other-link')
        (h / 'other-link').symlink_to(h / '.agents/AGENTS.md')
        blocked = run_install(h, *args)
        assert blocked.returncode and str(alias) in blocked.stderr and not (h / '.agents/AGENTS.md').exists(), blocked
        alias.unlink()
        alias.symlink_to(h / '.agents/AGENTS.md')
        retry = run_install(h, *args)
        assert retry.returncode == 0 and run_install(h, '--status').returncode == 0, retry
        print('PASS: explicit v3 instruction replacement resumes with retained aliases')

    for concurrent in (False, True):
        interrupted = fresh_install_home()
        dest = interrupted / '.agents/AGENTS.md'
        dest.parent.mkdir()
        dest.write_text(original)
        result = run_install(interrupted, '--replace-instructions', extra_env={'PATH': str(injection) + os.pathsep + env['PATH']})
        assert result.returncode == 71 and not os.path.lexists(dest), result
        saved, = interrupted.glob('.ass3m-backups/*/.agents/AGENTS.md')
        assert saved.read_text() == original
        if concurrent:
            dest.write_text('new occupant')
            refused(interrupted, '--replace-instructions', mentions=dest)
            assert dest.read_text() == 'new occupant' and saved.read_text() == original
        else:
            ok_install(interrupted, '--replace-instructions')
            assert dest.is_symlink() and saved.read_text() == original
            assert len(list(interrupted.glob('.ass3m-backups/*/.agents/AGENTS.md'))) == 1
    print('PASS: uninstall after checkout deletion; interrupted install retries safely or preserves concurrent edits')

    for phase in ('staged', 'published'):
        interrupted = fresh_install_home()
        result = run_install(interrupted, extra_env={'PATH': str(injection) + os.pathsep + env['PATH'],
                                                      'STOP_ENTRY': '.local/bin/ass3m', 'STOP_STAGE': phase})
        assert result.returncode == 71, result
        canonical = interrupted / '.local/bin/ass3m'
        assert canonical.is_symlink() == (phase == 'published')
        legacy = interrupted / '.agents/ass3m'
        receipt = interrupted / '.ass3m-install/state.json'
        pending = receipt.read_bytes()
        previous = legacy.rename(legacy.with_name('saved-launcher'))
        refused(interrupted, mentions=legacy)
        assert receipt.read_bytes() == pending
        previous.rename(legacy)
        if phase == 'staged':
            canonical.symlink_to(legacy)
            refused(interrupted, mentions=canonical)
            assert canonical.is_symlink() and receipt.read_bytes() == pending
            canonical.unlink()
        ok_install(interrupted)
        assert canonical.resolve() == REPO / 'bin/ass3m' and json.loads(receipt.read_bytes())['pending'] is None

    for scenario in ('unchanged', 'changed stage', 'published'):
        interrupted = fresh_install_home()
        live = interrupted / '.agents/AGENTS.md'
        live.parent.mkdir()
        live.write_text(original)
        ok_install(interrupted, '--copy', '--replace-instructions')
        backup, = interrupted.glob('.ass3m-backups/*/.agents/AGENTS.md')
        restore = ('--restore', backup.parents[1].name)
        live_inode = live.lstat().st_ino
        backup_inode = backup.stat().st_ino
        inject = {'PATH': str(injection) + os.pathsep + env['PATH'], 'STOP_AFTER_PUBLISH': ''}
        if scenario == 'published':
            inject['STOP_AFTER_PUBLISH'] = '1'
        result = run_install(interrupted, *restore, extra_env=inject)
        assert result.returncode == 71, result
        receipt = interrupted / '.ass3m-install/state.json'
        pending = receipt.read_bytes()
        if scenario == 'published':
            published_inode = live.stat().st_ino
            assert published_inode != live_inode and live.read_text() == original
            ok_install(interrupted, *restore)
            assert live.stat().st_ino == published_inode
        else:
            assert live.lstat().st_ino == live_inode
            staged, = receipt.parent.glob('*/new')
            if scenario == 'changed stage':
                staged.chmod(staged.stat().st_mode ^ stat.S_IXUSR)
                altered = staged.stat()
                refused(interrupted, *restore, mentions=live)
                assert os.path.lexists(live) and live.lstat().st_ino == live_inode, 'retry displaced the live successor'
                assert not os.path.lexists(staged.with_name('previous')) and receipt.read_bytes() == pending
                assert staged.stat().st_ino == altered.st_ino and staged.stat().st_mode == altered.st_mode
                assert staged.read_text() == original
            else:
                ok_install(interrupted, *restore)
                assert live.read_text() == original
        assert backup.read_text() == original and backup.stat().st_ino == backup_inode
    print('PASS: interrupted restore verifies the staged original before moving the live successor')

    # I1: terminal --copy upgrade interrupted midway through guides or runtime, retried from a newer package.
    v1_pkg, v2_pkg, v3_pkg = sandbox / 'pkg-v1', sandbox / 'pkg-v2', sandbox / 'pkg-v3'
    for pkg, tag in [(v1_pkg, 'v1'), (v2_pkg, 'v2'), (v3_pkg, 'v3')]:
        shutil.copytree(REPO, pkg, symlinks=True, ignore=shutil.ignore_patterns('.git', '.flow'))
        (pkg / 'agents/ass3m/lead.md').write_text((pkg / 'agents/ass3m/lead.md').read_text() + f'\n<!-- {tag} -->\n')
        (pkg / 'ass3m/track.sh').write_text((pkg / 'ass3m/track.sh').read_text() + f'\n# {tag}\n')
        (pkg / 'skills/tdd/SKILL.md').write_text((pkg / 'skills/tdd/SKILL.md').read_text() + f'\n<!-- {tag} -->\n')
    for target in ('.agents/ass3m', '.orca/ass3m/runtime'):
        h = fresh_install_home()
        assert run_install(h, '--copy', checkout=v1_pkg).returncode == 0
        stopped = run_install(h, '--copy', checkout=v2_pkg, extra_env={**audit, 'STOP_ENTRY': target, 'STOP_STAGE': 'moved'})
        assert stopped.returncode == 71, (target, stopped)
        resumed = run_install(h, '--copy', checkout=v3_pkg)
        assert resumed.returncode == 0, (target, resumed.stderr)
        assert json.loads((h / '.ass3m-install/state.json').read_bytes())['pending'] is None
        assert '<!-- v3 -->' in (h / '.agents/ass3m/lead.md').read_text()
        assert '# v3' in (h / '.orca/ass3m/runtime/track.sh').read_text()
        saved = list(h.glob(f'.ass3m-backups/*/{target}'))
        assert len(saved) == 2, (target, saved)
        check_file = 'lead.md' if target == '.agents/ass3m' else 'track.sh'
        markers = {(p / check_file).read_text().splitlines()[-1] for p in saved}
        assert markers == ({'<!-- v1 -->', '<!-- v2 -->'} if target == '.agents/ass3m' else {'# v1', '# v2'}), (target, markers)
    # I2: terminal --copy first install interrupted before/after ass3m publication, retried from a newer package.
    for stage in ('staged', 'published'):
        h = fresh_install_home()
        stopped = run_install(h, '--copy', checkout=v1_pkg, extra_env={**audit, 'STOP_ENTRY': '.local/bin/ass3m', 'STOP_STAGE': stage})
        assert stopped.returncode == 71, (stage, stopped)
        resumed = run_install(h, '--copy', checkout=v2_pkg)
        assert resumed.returncode == 0, (stage, resumed.stderr)
        assert json.loads((h / '.ass3m-install/state.json').read_bytes())['pending'] is None
        assert (h / '.local/bin/ass3m').is_file()
        assert '<!-- v2 -->' in (h / '.agents/ass3m/lead.md').read_text()
        assert '# v2' in (h / '.orca/ass3m/runtime/track.sh').read_text()
    print('PASS: I1/I2 interrupted terminal --copy runs recover from a newer package')

    # I3–I14: plugin mode (--copy --plugin, --copy --plugin --dry-run, --uninstall --plugin).
    def dry_json(home, checkout=REPO):
        r = run_install(home, '--copy', '--plugin', '--dry-run', checkout=checkout)
        assert r.returncode == 0, r.stderr
        return json.loads(r.stdout.strip().splitlines()[-1]), r

    def tree_snapshot(root):
        snap = {}
        for dirpath, dirnames, filenames in os.walk(root):
            dirnames.sort()
            for name in [*dirnames, *sorted(filenames)]:
                p = Path(dirpath) / name
                st = p.lstat()
                rel = p.relative_to(root).as_posix()
                data = None
                if stat.S_ISLNK(st.st_mode):
                    data = os.readlink(p)
                elif stat.S_ISREG(st.st_mode) and st.st_mode & stat.S_IRUSR:
                    data = p.read_bytes()
                snap[rel] = (st.st_mode, st.st_ino, st.st_mtime_ns, data)
        return snap

    # I3: empty HOME dry-run missing + no writes; install creates no global instructions; next dry-run ready.
    h3 = fresh_install_home()
    j3, _ = dry_json(h3)
    assert j3['state'] == 'missing' and j3['changes'] and not list(h3.iterdir()), j3
    r3 = run_install(h3, '--copy', '--plugin')
    assert r3.returncode == 0, r3.stderr
    for inst in ('.agents/AGENTS.md', '.claude/CLAUDE.md', '.codex/AGENTS.md'):
        assert not os.path.lexists(h3 / inst), inst
    j3_after, _ = dry_json(h3)
    assert j3_after['state'] == 'ready' and not j3_after['changes'], j3_after

    # I4: personal skill and edited ASS3M skill stay byte-for-byte; exit 0; path printed.
    h4 = fresh_install_home()
    personal_skill = h4 / '.claude/skills/tdd'
    personal_skill.mkdir(parents=True)
    (personal_skill / 'SKILL.md').write_text('personal tdd\n')
    r4 = run_install(h4, '--copy', '--plugin')
    assert r4.returncode == 0 and str(personal_skill) in r4.stdout, (r4.stdout, r4.stderr)
    assert (personal_skill / 'SKILL.md').read_text() == 'personal tdd\n'
    edited_skill = h4 / '.agents/skills/tdd/SKILL.md'
    edited_skill.write_text('user edited ass3m tdd\n')
    r4b = run_install(h4, '--copy', '--plugin', checkout=v2_pkg)
    assert r4b.returncode == 0 and str(edited_skill.parent) in r4b.stdout, (r4b.stdout, r4b.stderr)
    assert edited_skill.read_text() == 'user edited ass3m tdd\n'
    assert (personal_skill / 'SKILL.md').read_text() == 'personal tdd\n'

    # I5: edited models.conf kept across same package and upgrade with new defaults + changed script.
    h5 = fresh_install_home()
    assert run_install(h5, '--copy', '--plugin', checkout=v1_pkg).returncode == 0
    custom_models = (h5 / '.orca/ass3m/models.conf').read_text() + '\n# custom user edit\n'
    (h5 / '.orca/ass3m/models.conf').write_text(custom_models)
    j5_same, _ = dry_json(h5, checkout=v1_pkg)
    assert j5_same['state'] == 'ready', j5_same
    assert run_install(h5, '--copy', '--plugin', checkout=v1_pkg).returncode == 0
    assert (h5 / '.orca/ass3m/models.conf').read_text() == custom_models
    v2_models_pkg = sandbox / 'pkg-v2-models'
    shutil.copytree(v2_pkg, v2_models_pkg, symlinks=True)
    (v2_models_pkg / 'ass3m/models.conf').write_text((v2_models_pkg / 'ass3m/models.conf').read_text() + '\n# new default\n')
    assert run_install(h5, '--copy', '--plugin', checkout=v2_models_pkg).returncode == 0
    assert (h5 / '.orca/ass3m/models.conf').read_text() == custom_models
    assert '# v2' in (h5 / '.orca/ass3m/runtime/track.sh').read_text()
    assert dry_json(h5, checkout=v2_models_pkg)[0]['state'] == 'ready'

    # I6: another file in runtime edited -> whole folder backed up before upgrade.
    h6 = fresh_install_home()
    assert run_install(h6, '--copy', '--plugin', checkout=v1_pkg).returncode == 0
    (h6 / '.orca/ass3m/runtime/track.sh').write_text('# user hacked track.sh\n')
    assert run_install(h6, '--copy', '--plugin', checkout=v2_pkg).returncode == 0
    assert '# v2' in (h6 / '.orca/ass3m/runtime/track.sh').read_text()
    b6 = list(h6.glob('.ass3m-backups/*/.orca/ass3m/runtime/track.sh'))
    assert any(p.read_text() == '# user hacked track.sh\n' for p in b6), b6

    # I7: terminal --copy first, plugin mode leaves changed AGENTS.md untouched, terminal --copy updates it.
    h7 = fresh_install_home()
    assert run_install(h7, '--copy', checkout=v1_pkg).returncode == 0
    orig_agents = (h7 / '.agents/AGENTS.md').read_text()
    v2_agents_pkg = sandbox / 'pkg-v2-agents'
    shutil.copytree(v2_pkg, v2_agents_pkg, symlinks=True)
    (v2_agents_pkg / 'agents/AGENTS.md').write_text(orig_agents + '\n<!-- v2 agents -->\n')
    assert run_install(h7, '--copy', '--plugin', checkout=v2_agents_pkg).returncode == 0
    assert (h7 / '.agents/AGENTS.md').read_text() == orig_agents
    assert run_install(h7, '--copy', checkout=v2_agents_pkg).returncode == 0
    assert '<!-- v2 agents -->' in (h7 / '.agents/AGENTS.md').read_text()

    # I8: dry-run during interruption for plugin install, plugin Remove, terminal copy, terminal linked install.
    for label, setup_args, stop_args, stop_entry, stop_stage, want_args in [
        ('plugin-install', None, ['--copy', '--plugin'], '.agents/ass3m', 'staged', ['--copy', '--plugin']),
        ('plugin-remove', ['--copy', '--plugin'], ['--uninstall', '--plugin'], '.agents/ass3m', 'moved', ['--uninstall', '--plugin']),
        ('term-copy', None, ['--copy'], '.agents/ass3m', 'staged', ['--copy']),
        ('term-link', None, [], '.local/bin/ass3m', 'staged', []),
    ]:
        h8 = fresh_install_home()
        if setup_args is not None:
            assert run_install(h8, *setup_args, checkout=v1_pkg).returncode == 0
        st = run_install(h8, *stop_args, checkout=v1_pkg, extra_env={**audit, 'STOP_ENTRY': stop_entry, 'STOP_STAGE': stop_stage})
        assert st.returncode == 71, (label, st)
        before_snap = tree_snapshot(h8)
        j8, _ = dry_json(h8, checkout=v2_pkg)
        assert j8 == {'state': 'interrupted', 'pendingArgs': want_args}, (label, j8)
        assert tree_snapshot(h8) == before_snap, f'{label}: dry-run mutated HOME'

    # I9: linked install -> dry-run reports linked with all links; install/remove refuse; dead checkout reports exists: False.
    h9 = fresh_install_home()
    link_co = sandbox / 'linked-co-i9'
    shutil.copytree(v1_pkg, link_co, symlinks=True)
    assert run_install(h9, checkout=link_co).returncode == 0
    j9, _ = dry_json(h9)
    assert j9['state'] == 'linked' and len(j9['links']) == 3 and all(l['exists'] for l in j9['links']), j9
    assert run_install(h9, '--copy', '--plugin').returncode == 1
    assert run_install(h9, '--uninstall', '--plugin').returncode == 1
    assert all((h9 / d).is_symlink() for d in ('.local/bin/ass3m', '.orca/ass3m/runtime', '.agents/ass3m'))
    shutil.rmtree(link_co)
    j9_dead, _ = dry_json(h9)
    assert j9_dead['state'] == 'linked' and all(not l['exists'] for l in j9_dead['links']), j9_dead

    # I10: models.conf missing -> backup & complete; models.conf unreadable or runtime regular file -> exit 1, unchanged, nothing pending.
    h10a = fresh_install_home()
    assert run_install(h10a, '--copy', '--plugin', checkout=v1_pkg).returncode == 0
    (h10a / '.orca/ass3m/models.conf').unlink()
    assert run_install(h10a, '--copy', '--plugin', checkout=v2_pkg).returncode == 0
    assert (h10a / '.orca/ass3m/models.conf').is_file()
    assert json.loads((h10a / '.ass3m-install/state.json').read_bytes())['pending'] is None
    assert list(h10a.glob('.ass3m-backups/*/.orca/ass3m/runtime'))

    h10b = fresh_install_home()
    assert run_install(h10b, '--copy', '--plugin', checkout=v1_pkg).returncode == 0
    models10b = h10b / '.orca/ass3m/models.conf'
    bytes10b = models10b.read_bytes()
    models10b.chmod(0)
    try:
        before10b = tree_snapshot(h10b)
        r10b = run_install(h10b, '--copy', '--plugin', checkout=v2_pkg)
        assert r10b.returncode == 1 and 'models.conf' in r10b.stderr, r10b
        assert json.loads((h10b / '.ass3m-install/state.json').read_bytes())['pending'] is None
        assert tree_snapshot(h10b) == before10b
    finally:
        models10b.chmod(0o644)
    assert models10b.read_bytes() == bytes10b

    h10c = fresh_install_home()
    (h10c / '.orca').mkdir()
    (h10c / '.orca/ass3m').write_text('plain file\n')
    before10c = tree_snapshot(h10c)
    r10c = run_install(h10c, '--copy', '--plugin', checkout=v2_pkg)
    assert r10c.returncode == 1 and '.orca/ass3m/runtime' in r10c.stderr, r10c
    assert (h10c / '.orca/ass3m').read_text() == 'plain file\n'
    assert not os.path.lexists(h10c / '.ass3m-install')
    assert tree_snapshot(h10c) == before10c

    # I11: plugin-mode interruption recovery matrix (parallelised to stay well under 60s).
    from concurrent.futures import ThreadPoolExecutor
    def run_i11_case(case):
        mode, entry, stage, mutation = case
        h = fresh_install_home()
        custom_mc = (v1_pkg / 'ass3m/models.conf').read_text() + '\n# i11 custom\n'
        if mode == 'upgrade':
            assert run_install(h, '--copy', '--plugin', checkout=v1_pkg).returncode == 0
            (h / '.orca/ass3m/models.conf').write_text(custom_mc)
            st = run_install(h, '--copy', '--plugin', checkout=v2_pkg,
                             extra_env={**audit, 'STOP_ENTRY': entry, 'STOP_STAGE': stage})
        else:
            st = run_install(h, '--copy', '--plugin', checkout=v1_pkg,
                             extra_env={**audit, 'STOP_ENTRY': entry, 'STOP_STAGE': stage})
        assert st.returncode == 71, (case, st.returncode, st.stderr)
        live = h / entry
        mc = h / '.orca/ass3m/models.conf'
        marker = f'user-mutation-{mode}-{entry}-{stage}-{mutation}'
        wrote_marker = False
        edited_models = mutation == 'edit-models' and mc.is_file()
        if mutation == 'edit-models':
            if edited_models:
                custom_mc = mc.read_text() + f'\n# {marker}\n'
                mc.write_text(custom_mc)
        elif mutation == 'edit-entry':
            if live.is_dir() and not live.is_symlink():
                (live / 'user-edit.txt').write_text(marker)
                wrote_marker = True
            elif live.is_symlink():
                live.unlink()
                live.write_text(marker)
                wrote_marker = True
        elif mutation == 'delete':
            if os.path.lexists(live):
                shutil.rmtree(live) if live.is_dir() and not live.is_symlink() else live.unlink()
        elif mutation == 'occupy':
            if os.path.lexists(live):
                shutil.rmtree(live) if live.is_dir() and not live.is_symlink() else live.unlink()
            live.parent.mkdir(parents=True, exist_ok=True)
            live.write_text(marker)
            wrote_marker = True
        res = run_install(h, '--copy', '--plugin', checkout=v3_pkg)
        state_data = json.loads((h / '.ass3m-install/state.json').read_bytes())
        assert state_data['pending'] is None, (case, state_data['pending'], res.stderr)
        if mutation in ('none', 'edit-models'):
            assert res.returncode == 0, (case, res.returncode, res.stderr)
            assert '<!-- v3 -->' in (h / '.agents/ass3m/lead.md').read_text(), case
            assert '# v3' in (h / '.orca/ass3m/runtime/track.sh').read_text(), case
            if mode == 'upgrade' or edited_models:
                assert mc.read_text() == custom_mc, case
        else:
            if res.returncode != 0:
                assert entry in res.stderr or str(live) in res.stderr, (case, res.stderr)
            if wrote_marker:
                # User's bytes must be live or preserved in a backup.
                in_live = (live.is_file() and not live.is_symlink() and live.read_text() == marker) or (
                    live.is_dir() and not live.is_symlink() and (live / 'user-edit.txt').is_file()
                    and (live / 'user-edit.txt').read_text() == marker)
                in_backup = any(
                    (p.is_file() and not p.is_symlink() and p.read_text() == marker) or
                    (p.is_dir() and not p.is_symlink() and (p / 'user-edit.txt').is_file() and (p / 'user-edit.txt').read_text() == marker)
                    for p in h.glob(f'.ass3m-backups/*/{entry}'))
                assert in_live or in_backup, (case, 'user bytes lost')
        if mode == 'upgrade':
            candidates = [mc, *h.glob('.ass3m-backups/*/.orca/ass3m/models.conf')]
            assert any(p.is_file() and p.read_text() == custom_mc for p in candidates), (case, 'model settings lost')
        return case

    i11_cases = []
    for mode in ('first', 'upgrade'):
        for entry in ('.orca/ass3m/runtime', '.agents/ass3m', '.agents/skills/tdd', '.local/bin/ass3m'):
            if mode == 'upgrade' and entry == '.local/bin/ass3m':
                continue
            stages = ('staged', 'published') if mode == 'first' else ('staged', 'moved', 'published')
            for stage in stages:
                for mutation in ('none', 'edit-models', 'edit-entry', 'delete', 'occupy'):
                    if mutation == 'edit-models' and mode == 'first' and entry == '.orca/ass3m/runtime' and stage == 'staged':
                        continue
                    i11_cases.append((mode, entry, stage, mutation))
    with ThreadPoolExecutor(max_workers=8) as pool:
        for _ in pool.map(run_i11_case, i11_cases):
            pass

    # I12: empty or tmp*-only ~/.ass3m-install counts as no state in plugin mode; any other file refuses.
    for variant in ('empty', 'tmp-only', 'stray'):
        h12 = fresh_install_home()
        priv = h12 / '.ass3m-install'
        priv.mkdir(mode=0o700)
        if variant == 'tmp-only':
            (priv / 'tmp123abc').mkdir()
        elif variant == 'stray':
            (priv / 'keep.txt').write_text('do not touch\n')
        r12 = run_install(h12, '--copy', '--plugin', checkout=v1_pkg)
        if variant == 'stray':
            assert r12.returncode == 1 and (priv / 'keep.txt').read_text() == 'do not touch\n', r12
        else:
            assert r12.returncode == 0, (variant, r12.stderr)

    # I13: --uninstall --plugin rules.
    h13_preview = fresh_install_home()
    assert run_install(h13_preview, '--copy', '--plugin').returncode == 0
    (h13_preview / '.orca/ass3m/models.conf').write_text('# custom\n')
    kept_skill = h13_preview / '.agents/skills/tdd'
    (kept_skill / 'SKILL.md').write_text('personal tdd\n')
    before13_preview = tree_snapshot(h13_preview)
    r13_preview = run_install(h13_preview, '--uninstall', '--plugin', '--dry-run')
    assert r13_preview.returncode == 1 and str(kept_skill) in r13_preview.stderr, r13_preview
    remove_paths = {c['path'] for c in json.loads(r13_preview.stdout.splitlines()[-1])['changes']}
    assert str(h13_preview / '.local/bin/ass3m') in remove_paths, remove_paths
    assert str(h13_preview / '.orca/ass3m/runtime') in remove_paths and str(kept_skill) not in remove_paths, remove_paths
    assert tree_snapshot(h13_preview) == before13_preview

    for after_upgrade in (False, True):
        h13 = fresh_install_home()
        assert run_install(h13, '--copy', '--plugin', checkout=v1_pkg).returncode == 0
        custom13 = (h13 / '.orca/ass3m/models.conf').read_text() + '\n# saved on remove\n'
        (h13 / '.orca/ass3m/models.conf').write_text(custom13)
        pkg13 = v2_pkg if after_upgrade else v1_pkg
        if after_upgrade:
            assert run_install(h13, '--copy', '--plugin', checkout=v2_pkg).returncode == 0
        r13 = run_install(h13, '--uninstall', '--plugin', checkout=pkg13)
        assert r13.returncode == 0, (after_upgrade, r13.stderr)
        assert not os.path.lexists(h13 / '.orca/ass3m/runtime')
        saved_models = [p for p in h13.glob('.ass3m-backups/*/models.conf') if p.read_text() == custom13]
        assert len(saved_models) == 1 and str(saved_models[0]) in r13.stdout, (after_upgrade, saved_models, r13.stdout)
    # Default models.conf -> no models.conf backup copy.
    h13_def = fresh_install_home()
    assert run_install(h13_def, '--copy', '--plugin', checkout=v1_pkg).returncode == 0
    assert run_install(h13_def, '--uninstall', '--plugin', checkout=v1_pkg).returncode == 0
    assert not list(h13_def.glob('.ass3m-backups/*/models.conf'))
    # Another runtime file edited -> folder kept, exit 1.
    h13_ed = fresh_install_home()
    assert run_install(h13_ed, '--copy', '--plugin', checkout=v1_pkg).returncode == 0
    (h13_ed / '.orca/ass3m/runtime/track.sh').write_text('# edited\n')
    r13_ed = run_install(h13_ed, '--uninstall', '--plugin', checkout=v1_pkg)
    assert r13_ed.returncode == 1 and (h13_ed / '.orca/ass3m/runtime/track.sh').read_text() == '# edited\n'
    # Backup folder is a link or not writable -> exit 1, HOME unchanged.
    for bad_bk in ('symlink', 'ro'):
        h13_bk = fresh_install_home()
        assert run_install(h13_bk, '--copy', '--plugin', checkout=v1_pkg).returncode == 0
        (h13_bk / '.orca/ass3m/models.conf').write_text('# custom\n')
        bk = h13_bk / '.ass3m-backups'
        if bad_bk == 'symlink':
            target = sandbox / 'bk-target-i13'
            target.mkdir(exist_ok=True)
            bk.symlink_to(target)
        else:
            bk.mkdir(mode=0o500)
        try:
            before13 = tree_snapshot(h13_bk)
            r13_bk = run_install(h13_bk, '--uninstall', '--plugin', checkout=v1_pkg)
            assert r13_bk.returncode == 1 and (h13_bk / '.orca/ass3m/runtime').is_dir() and (h13_bk / '.local/bin/ass3m').is_file(), (bad_bk, r13_bk)
            assert tree_snapshot(h13_bk) == before13, bad_bk
        finally:
            if bad_bk == 'ro':
                bk.chmod(0o700)
    # Instruction files from an earlier terminal --copy are kept by --uninstall --plugin.
    h13_inst = fresh_install_home()
    assert run_install(h13_inst, '--copy', checkout=v1_pkg).returncode == 0
    r13_inst = run_install(h13_inst, '--uninstall', '--plugin', checkout=v1_pkg)
    assert r13_inst.returncode == 0, r13_inst.stderr
    for inst in ('.agents/AGENTS.md', '.claude/CLAUDE.md', '.codex/AGENTS.md'):
        assert os.path.lexists(h13_inst / inst), inst
    # Stopped --uninstall --plugin before and after moving each kind of entry -> one retry finishes.
    skills = ('diagnosing-bugs', 'scoped-verify', 'tdd', 'verification-before-completion')
    skill_paths = [f'{folder}/skills/{skill}' for folder in ('.agents', '.claude') for skill in skills]
    for entry in ('.local/bin/ass3m', '.orca/ass3m/runtime', '.agents/ass3m', '.agents/skills/tdd'):
        for stage in ('staged', 'moved'):
            h13_stop = fresh_install_home()
            assert run_install(h13_stop, '--copy', '--plugin', checkout=v1_pkg).returncode == 0
            st = run_install(h13_stop, '--uninstall', '--plugin', checkout=v1_pkg,
                             extra_env={**audit, 'STOP_ENTRY': entry, 'STOP_STAGE': stage})
            assert st.returncode == 71, (entry, stage, st)
            res = run_install(h13_stop, '--uninstall', '--plugin', checkout=v1_pkg)
            assert res.returncode == 0, (entry, stage, res.stderr)
            assert json.loads((h13_stop / '.ass3m-install/state.json').read_bytes())['pending'] is None
            for removed in ('.local/bin/ass3m', '.orca/ass3m/runtime', '.agents/ass3m', *skill_paths):
                assert not os.path.lexists(h13_stop / removed), (entry, stage, removed)

    # I14: models.conf is a link -> after upgrade it is the same link and its target is unchanged.
    h14 = fresh_install_home()
    assert run_install(h14, '--copy', '--plugin', checkout=v1_pkg).returncode == 0
    ext_models = h14 / 'my-models.conf'
    ext_models.write_text((v1_pkg / 'ass3m/models.conf').read_text() + '\n# linked models\n')
    (h14 / '.orca/ass3m/models.conf').unlink()
    (h14 / '.orca/ass3m/models.conf').symlink_to(ext_models)
    assert run_install(h14, '--copy', '--plugin', checkout=v2_pkg).returncode == 1
    assert (h14 / '.orca/ass3m/models.conf').is_symlink()
    assert os.readlink(h14 / '.orca/ass3m/models.conf') == str(ext_models)
    assert '# linked models' in ext_models.read_text()
    print(f'PASS: I3–I14 plugin mode install, preview, recovery ({len(i11_cases)} matrix cases) and remove')

    for args, want in [(('--help',), 0), (('-h',), 0), (('--stauts',), 1), (('--copy', 'extra'), 1), (('',), 1)]:
        install_home = fresh_install_home()
        r = run_install(install_home, *args)
        assert (r.returncode != 0) == (want != 0) and 'Usage:' in r.stdout + r.stderr, (args, r)
        assert not list(install_home.iterdir()), args
    print('PASS: installer help and invalid arguments leave HOME empty')

    # ass3m start resolves the override in its target worktree: the cwd, a path or an Orca selector.
    git('config', '--local', 'ass3m.reviewer', 'codex/m-rev/e-rev', cwd=fresh)
    git('config', '--local', 'ass3m.builder', 'claude/m-b/e-b', cwd=fresh)
    git('config', '--local', 'ass3m.tester', 'agy/org/m-t/e-t', cwd=fresh)
    fenv['ASS3M_NEW_PATH'] = str(linked)   # what `orca worktree show` answers
    for role, want in [('reviewer', ['codex', '--model', 'm-rev', '--effort', 'e-rev']),
                       ('builder', ['claude', '--model', 'm-b', '--effort', 'e-b']),
                       ('tester', ['antigravity', '--model', 'org/m-t', '--effort', 'e-t'])]:
        req.write_text(head(role))
        for cwd, extra, sel in [(linked, [], 'current'), (sandbox, [str(linked)], 'path:' + str(linked)),
                                (sandbox, [str(linked / 'sub')], 'path:' + str(linked)), (sandbox, ['id:wt-2'], 'id:wt-2')]:
            r, calls, _ = ass3m_cmd(['start', role, str(req), *extra], cwd)
            assert r.returncode == 0 and calls[-1][2:8] == ['--agent', *want] and value(calls[-1], '--worktree') == sel, (role, extra, r.stderr, calls)
            assert value(calls[-1], '--task-title') == task_title(role), calls
        # ASS3M_<ROLE> beats the worktree's git config in ass3m start, for both antigravity and agy.
        for agy_name in ['antigravity', 'agy']:
            r, calls, _ = ass3m_cmd(['start', role, str(req)], linked,
                                         extra_env={f'ASS3M_{role.upper()}': f"{agy_name}/org/m 'env'/e-env"})
            assert r.returncode == 0 and calls[-1][2:8] == ['--agent', 'antigravity', '--model', "org/m 'env'", '--effort', 'e-env'], (role, agy_name, calls)
        r, calls, _ = ass3m_cmd(['start', role, str(req)], linked,
                                     extra_env={f'ASS3M_{role.upper()}': 'codex/org/m-env/e-env'})
        assert r.returncode == 0 and calls[-1][2:8] == ['--agent', 'codex', '--model', 'org/m-env', '--effort', 'e-env'], (role, r.stderr, calls)
        # Empty ASS3M_<ROLE> falls through to the worktree's git config.
        r, calls, _ = ass3m_cmd(['start', role, str(req)], linked, extra_env={f'ASS3M_{role.upper()}': ''})
        assert r.returncode == 0 and calls[-1][2:8] == ['--agent', *want], (role, calls)
        r, calls, _ = ass3m_cmd(['start', role, str(req)], sandbox)   # another target: models.conf
        assert r.returncode == 0 and value(calls[-1], '--model') == MODELS[role.upper()][0], (r.stderr, calls)
    req.write_text(head('builder'))
    for bad in ['codex/m-rev', 'vim/m/e']:
        git('config', '--local', 'ass3m.builder', bad, cwd=fresh)
        r, calls, _ = ass3m_cmd(['start', 'builder', str(req)], linked)
        assert r.returncode != 0 and not calls and not r.stdout, (bad, r.stderr, calls)
    for bad_env in ['antigravity/m', 'antigravity//e', '/m/e', 'antigravity/m/', 'vim/m/e']:
        r, calls, _ = ass3m_cmd(['start', 'builder', str(req)], linked, extra_env={'ASS3M_BUILDER': bad_env})
        assert r.returncode != 0 and not calls and not r.stdout and ('ASS3M_BUILDER' in r.stderr or 'unknown agent' in r.stderr), (bad_env, r.stderr, calls)
    git('config', '--local', '--remove-section', 'ass3m', cwd=fresh)
    fenv['ASS3M_NEW_PATH'] = str(wt_path)
    print('PASS: ass3m start passes ASS3M_<ROLE> or target worktree git config (cwd, path, Orca selector) for claude, codex and antigravity/agy; bad values stop before Orca')

    # Extension: a new role is its role file plus three models.conf lines; no other file changes.
    copy, home2 = sandbox / 'copy', sandbox / 'home2'
    for d in ['bin', 'ass3m', 'agents', 'skills']:
        shutil.copytree(REPO / d, copy / d, symlinks=True)
    (home2 / '.orca').mkdir(parents=True)
    (home2 / '.agents').mkdir()
    (home2 / '.orca/ass3m').mkdir()
    (home2 / '.orca/ass3m/runtime').symlink_to(copy / 'ass3m')
    (home2 / '.agents/ass3m').symlink_to(copy / 'agents/ass3m')
    (copy / 'agents/ass3m/scribe.md').write_text('# ASS3M — Story Scribe\n\nTest the change.\n')
    (copy / 'agents/ass3m/scribe-request.template.md').write_text(head('scribe'))
    with (copy / 'ass3m/models.conf').open('a') as f:
        f.write('SCRIBE_AGENT=antigravity\nSCRIBE_MODEL=t-test\nSCRIBE_EFFORT=e-test\n')
    shutil.copy(copy / 'ass3m/models.conf', home2 / '.orca/ass3m/models.conf')
    assert roles_and_skills(copy) == roles_and_skills(REPO) | {'scribe'}
    r, calls, _ = ass3m_cmd(['model', 'scribe'], sandbox, copy, home2)
    assert r.returncode == 0 and r.stdout.split() == ['agy', '--model', 't-test', '--effort', 'e-test'], (r.stdout, r.stderr)
    req.write_text(head('scribe'))
    r, calls, _ = ass3m_cmd(['start', 'scribe', str(req)], sandbox, copy, home2)
    assert r.returncode == 0 and calls == [['orchestration', 'worker-start', '--agent', 'antigravity', '--model', 't-test',
                                            '--effort', 'e-test', '--worktree', 'current', '--spec-file', str(req),
                                            '--task-title', task_title('scribe'), '--json']], (r.stderr, calls)
    r, calls, _ = ass3m_cmd(['start', 'scribe', str(req)], sandbox, copy, home2,
                                 extra_env={'ASS3M_SCRIBE': 'agy/t-env/e-env'})
    assert r.returncode == 0 and calls == [['orchestration', 'worker-start', '--agent', 'antigravity', '--model', 't-env',
                                            '--effort', 'e-env', '--worktree', 'current', '--spec-file', str(req),
                                            '--task-title', task_title('scribe'), '--json']], (r.stderr, calls)
    (copy / 'agents/ass3m/scribe.md').unlink()
    r, calls, _ = ass3m_cmd(['start', 'scribe', str(req)], sandbox, copy, home2)
    assert r.returncode != 0 and not calls and 'role file' in r.stderr, (r.stderr, calls)
    try:
        roles_and_skills(copy)
        raise SystemExit('FAIL: a models.conf role without a role file passed the extension check')
    except AssertionError:
        pass
    (copy / 'agents/ass3m/scribe.md').write_text('# ASS3M — Story Editor\n')
    try:
        roles_and_skills(copy)
        raise SystemExit('FAIL: a role heading with the wrong key passed the extension check')
    except AssertionError:
        pass
    (copy / 'agents/ass3m/scribe.md').write_text('# ASS3M — Scribe\n')
    for bad in [None, '# Scribe request\n\n' + head('scribe'), head('builder')]:
        t = copy / 'agents/ass3m/scribe-request.template.md'
        t.unlink() if bad is None else t.write_text(bad)
        try:
            roles_and_skills(copy)
            raise SystemExit('FAIL: a role without a request template opening with its role file passed the extension check')
        except AssertionError:
            pass
    (copy / 'agents/ass3m/scribe-request.template.md').write_text(head('scribe'))
    new_skill = copy / 'skills/new-skill'
    (new_skill / 'agents').mkdir(parents=True)
    (new_skill / 'agents/openai.yaml').write_text('policy:\n  allow_implicit_invocation: true\n')
    (new_skill / 'SKILL.md').write_text('---\nname: new-skill\ndescription: Use when testing.\n---\n')
    roles_and_skills(copy)   # a dropped-in skill folder needs nothing else
    for broken in ['---\nname: new-skill\ndescription:\n---\n', '---\nname: other\ndescription: x\n---\n']:
        (new_skill / 'SKILL.md').write_text(broken)
        try:
            roles_and_skills(copy)
            raise SystemExit('FAIL: a skill with bad frontmatter passed the extension check')
        except AssertionError:
            pass
    (new_skill / 'SKILL.md').write_text('---\nname: new-skill\ndescription: Use when testing.\n---\n')
    (new_skill / 'agents/openai.yaml').write_text('interface:\n  display_name: "New"\n')
    try:
        roles_and_skills(copy)
        raise SystemExit('FAIL: a skill without an explicit Codex policy passed the extension check')
    except AssertionError:
        pass
    print('PASS: a new role (role file, request template, three models.conf lines) works with ass3m model/start; a new skill folder needs only SKILL.md and openai.yaml; missing parts are caught')

# Rule files: AGENTS.md points to role files and the shared naming policy; each rule has one source.
agents = (REPO / 'agents/AGENTS.md').read_text()
for section in ['# Verification', '# Skills', '# ASS3M']:
    assert section in agents, section
assert not re.search(r'^## (Lead|Builder|Reviewer|Commit policy)', agents, re.M), 'role rules back in AGENTS.md'
assert '`~/.agents/ass3m/<role>.md`' in agents, 'role-file convention missing from AGENTS.md'
assert set(re.findall(r'ass3m/([\w.-]+\.md)', agents)) == {'commit-policy.md'}, 'AGENTS.md should only name the shared policy'
docs = [REPO / 'README.md', REPO / 'README.vi.md', *sorted((REPO / 'agents').rglob('*.md'))]
texts = {d.relative_to(REPO).as_posix(): d.read_text() for d in docs}
installed = {'~/.agents/ass3m/': REPO / 'agents/ass3m', '~/.orca/ass3m/runtime/': ROOT}
stray = sorted(p.name for p in ROOT.iterdir() if p.suffix != '.sh' and p.name not in ('models.conf', 'receipts.py', 'ui', 'VERSION'))
assert not stray, ('ass3m/ is installed whole: only runtime files belong there', stray)
manifest_version = json.loads((REPO / 'orca-plugin.json').read_text())['version']
assert (ROOT / 'VERSION').read_text().strip() == manifest_version, 'ass3m/VERSION must match orca-plugin.json version'
ui_dir = ROOT / 'ui'
assert ui_dir.is_dir() and not ui_dir.is_symlink(), 'ass3m/ui/ must be a runtime directory'
ui_stray = sorted(
    p.relative_to(ROOT).as_posix()
    for p in ui_dir.rglob('*')
    if p.name.startswith('.') or p.is_symlink() or (not p.is_dir() and p.suffix not in ('.mjs', '.html', '.css', '.js')
        and p != ui_dir / 'static/ass3m-logo.svg')
)
assert not ui_stray, ('ass3m/ui/ holds only runtime web assets', ui_stray)
# Package hygiene: tracked files cannot be symlinks, submodules, or under .flow/ (Orca inspect refuses symlinks).
git_ls = subprocess.run(['git', '-C', str(REPO), 'ls-files', '--stage'], capture_output=True, text=True)
if git_ls.returncode == 0:
    bad_entries = []
    for line in git_ls.stdout.splitlines():
        meta, path = line.split('\t', 1)
        mode = meta.split()[0]
        if mode in ('120000', '160000') or path == '.flow' or path.startswith('.flow/'):
            bad_entries.append((mode, path))
    assert not bad_entries, ('tracked files must not be symlinks, submodules or under .flow/', bad_entries)
else:
    # Fallback when .git is unavailable (e.g. archive/sandbox): check working tree for symlinks.
    symlinks = [p.relative_to(REPO).as_posix() for p in REPO.rglob('*')
                if not p.relative_to(REPO).parts[0] in ('.git', '.flow') and p.is_symlink()]
    assert not symlinks, ('repo files must not be symlinks', symlinks)

# Match complete steps in Verify's block style so a skipped or masked command cannot pass.
workflow = (REPO / '.github/workflows/verify.yml').read_text()
workflow = re.sub(r'^[ \t]*#.*\n?', '', workflow, flags=re.M)
plugin_job = re.search(r'^  verify-orca-plugin:\n(.*?)(?=^ {0,2}\S|\Z)', workflow, re.M | re.S)
assert plugin_job, 'missing verify-orca-plugin job'
job = plugin_job.group(1)
assert '    runs-on: ubuntu-24.04' in job.splitlines(), 'plugin CI runner'
assert not re.search(r'^    (?:if|continue-on-error):', job, re.M), 'plugin CI job must be blocking'
steps = [s.rstrip() for s in re.findall(r'^      - (.*?)(?=^      - |^    \S|\Z)', job, re.M | re.S)]


def plugin_step(header):
    matches = [step for step in steps if step.partition('\n')[0] == header]
    assert len(matches) == 1, ('expected one plugin CI step', header)
    return matches[0]


prepare = plugin_step('name: Prepare Orca CLI')
launcher = '"$RUNNER_TEMP/extracted/opt/Orca/resources/bin/orca-ide"'
for verb in ('validate', 'check', 'inspect', 'test'):
    header = f'name: {verb.title()} Tracker plugin'
    step = plugin_step(header)
    timeout = '\n        timeout-minutes: 5' if verb == 'test' else ''
    flags = ' --json' if verb in ('inspect', 'test') else ''
    assert step == f"{header}{timeout}\n        run: '{launcher} plugin {verb} .{flags}'", ('plugin CI command', verb)
    assert steps.index(prepare) < steps.index(step), ('prepare Orca before', verb)

install_zsh = plugin_step('name: Install zsh')
assert install_zsh == """name: Install zsh
        run: |
          if ! command -v zsh >/dev/null 2>&1; then
            sudo apt-get update
            sudo apt-get install -y --no-install-recommends zsh
          fi""", 'plugin CI zsh installation'
setup_node = next(i for i, step in enumerate(steps) if step.startswith('uses: actions/setup-node@'))
assert setup_node < steps.index(install_zsh) < steps.index(plugin_step('name: Test Tracker plugin')), 'plugin CI zsh order'

for name, text in texts.items():
    for prefix, name_ref in re.findall(r'(~/\.agents/ass3m/|~/\.orca/ass3m/(?:runtime/)?)([\w.-]+)', text):
        if prefix == '~/.orca/ass3m/':
            assert name_ref in ('runtime', 'models.conf'), (name, prefix + name_ref)
        else:
            assert (installed[prefix] / name_ref).exists(), (name, prefix + name_ref)
for role in ['builder', 'tester', 'reviewer']:
    assert f'~/.agents/ass3m/{role}-request.template.md' in texts['agents/ass3m/lead.md'], role
tester = texts['agents/ass3m/tester.md']
assert all(field in tester for field in ['Tested SHA:', 'Result:', 'including untouched cases', 'original tested SHA',
                                          '`FAIL` if any failed', '`BLOCKED` if any are blocked or lack evidence'])
tool_rules = tester.split('## Tools\n', 1)[1].split('## Report\n', 1)[0]
for phrase in ['~/.agents/ass3m/e2e/pw', 'ass3m doctor', '.flow/test/evidence/']:
    assert phrase in tool_rules, phrase
# Device ownership is part of the Tester handoff contract.
for phrase in ['devices.txt', 'pending boot', 'booted by this run', 'unresolved']:
    assert phrase in tool_rules, phrase
e2e_guide = texts['agents/ass3m/e2e/README.md']
for phrase in [
    'xcrun simctl shutdown <device-id>',
    'Never run `xcrun simctl shutdown all`.',
    'adb -s <serial> emu kill',
    'If the assigned AVD is already running, leave it untouched, do not treat it as reuse or use another serial, and report the affected cases as `BLOCKED`.',
]:
    assert phrase in e2e_guide, phrase
tester_request = texts['agents/ass3m/tester-request.template.md']
assert tester_request.splitlines()[0] == 'Read ~/.agents/ass3m/tester.md before anything else.'
assert 'boot for this run' in tester_request
assert '## Task resource cleanup' in texts['agents/ass3m/builder.md'].splitlines()
for role in ['lead', 'reviewer', 'tester']:
    assert '](builder.md#task-resource-cleanup)' in texts[f'agents/ass3m/{role}.md'], role
assert tester_request.splitlines().index('## Cleanup') > tester_request.splitlines().index('## Cases')
assert '~/.agents/ass3m/tester.md' in texts['agents/ass3m/lead.md'].split('## Plan')[0]
assert '## Impact' in texts['agents/ass3m/plan.template.md']
for phrase in ['duplicate full', 'unpublished', 'two-endpoint', 'merge-base', 'that impact missed', 'fill its impact']:
    found = [n for n, t in texts.items() if phrase in t.lower()]
    assert len(found) == 1, (phrase, found)
for field in ['Diff base:', 'Reviewed SHA:', 'Blocking findings:', 'Reused Builder evidence:', 'Run by reviewer:']:
    found = [n for n, t in texts.items() if field in t]
    assert found == ['agents/ass3m/review.template.md'], ('review format outside its template', field, found)
assert '~/.agents/ass3m/repo-profile.template.md' in texts['agents/ass3m/lead.md']
for heading in ['## Environment', '## Verify', '## Scoped checks', '## Pitfalls']:
    assert heading in texts['agents/ass3m/repo-profile.template.md'], heading
for role in ['agents/ass3m/reviewer.md', 'agents/ass3m/lead.md']:
    assert '~/.agents/ass3m/review.template.md' in texts[role], role
assert 'Report: .flow/review-r<n>.md' in texts['agents/ass3m/reviewer-request.template.md']
assert 'exact `Report:` path in the request' in texts['agents/ass3m/reviewer.md']
for role in ['agents/ass3m/builder.md', 'agents/ass3m/reviewer.md', 'agents/ass3m/lead.md']:
    assert 'ass3m set-status' in texts[role], role
hand_set = [n for n, t in texts.items() if re.search(r'Status: (building|built|review-pass|changes)', t)]
assert not hand_set, ('status set by hand instead of ass3m set-status', hand_set)
print('PASS: AGENTS.md points to role files, hand-offs start with them, each moved rule lives in one file')

# Acceptance and the request templates are the handoff interface for linked evidence.
plan_template = texts['agents/ass3m/plan.template.md']
acceptance = plan_template.split('## Acceptance\n', 1)[1].split('\n## ', 1)[0]
builder_request = texts['agents/ass3m/builder-request.template.md']
plan_check, build_request = builder_request.split('Files allowed to change:', 1)
assert 'A-ID' not in plan_check, 'plan-check requests end before the build evidence mapping'
evidence_fields = [
    ('Acceptance index', acceptance, ['A1', 'T1', 'Result', 'Tested SHA', 'Evidence', 'Scope or gap', 'UNVERIFIED']),
    ('Builder request', build_request, ['A-ID', 'T-ID']),
    ('Tester request', texts['agents/ass3m/tester-request.template.md'], ['A-ID', 'T-ID', 'Previous report:']),
    ('Reviewer request', texts['agents/ass3m/reviewer-request.template.md'],
     ['Acceptance', 'A-ID', 'Head SHA:', 'Builder evidence:', 'Tester report:']),
]
missing_evidence_fields = [
    (label, field) for label, text, fields in evidence_fields for field in fields if field not in text
]
assert not missing_evidence_fields, ('acceptance and handoff evidence fields', missing_evidence_fields)

# Check stable fields and IDs here. The walkthrough checks reconciliation ownership and timing.
evidence_roles = {
    'lead': ['Acceptance', 'UNVERIFIED'],
    'builder': ['A-IDs', 'Build log', 'UNVERIFIED'],
    'tester': ['A-ID', 'T-ID'],
    'reviewer': ['A-ID'],
}
for name, fields in evidence_roles.items():
    for field in fields:
        assert field in texts[f'agents/ass3m/{name}.md'], ('role evidence guidance', name, field)
review_checks, review_limits = texts['agents/ass3m/review.template.md'].split('Limitations:\n', 1)
assert re.search(r'^- Run by reviewer:.*A-ID', review_checks, re.M)
assert 'A-ID/T-ID' in review_limits

handoffs = (REPO / 'docs/handoffs.md').read_text()
retrospective = handoffs.split('## AND-14 retrospective\n', 1)[1]
assert '(https://github.com/andiez02dev/ass3m/pull/17)' in retrospective
source_notes = retrospective.split('### AND-14 source notes\n', 1)[1]
note_targets = set(re.findall(r'\]\(#([a-z0-9-]+)\)', retrospective))
note_headings = set(re.findall(r'^#### (.+)$', source_notes, re.M))
assert note_targets and note_targets == {heading.lower().replace(' ', '-') for heading in note_headings}
for report in ['test-report-14.md', 'test-report-15.md', 'review-r2.md']:
    assert report in source_notes, ('AND-14 source notes', report)
tracker_row = next(row for row in retrospective.splitlines() if row.startswith('| A1 · T5'))
assert all(field in tracker_row for field in ['1.4.313', 'PASS', '1.4.312', 'BLOCKED'])
print('PASS: Acceptance links stable IDs to role evidence and the AND-14 source notes')

# The shared policy supplies naming examples and both READMEs show the names accepted by the CLI.
policy = texts['agents/ass3m/commit-policy.md']
for example in ['fix(invites): reject a second pending invite (FNX-60)',
                'fix(invites): prevent duplicate invitations (FNX-60)', 'docs: explain model selection']:
    assert f'`{example}`' in policy, example
for doc in ['README.md', 'README.vi.md']:
    for name in ['FNX-60-prevent-duplicate-invitations', 'explain-model-selection']:
        assert f'ass3m new {name}' in texts[doc], (doc, name)
assert '`commit-policy.md` § Naming' in texts['agents/ass3m/lead.md'].split('## Finish after PASS', 1)[1]
assert 'Ticket: <uppercase key or none>' in texts['agents/ass3m/plan.template.md']
plan_header = texts['agents/ass3m/plan.template.md'].split('## Goal', 1)[0]
lead_plan = texts['agents/ass3m/lead.md'].split('## Plan\n', 1)[1].split('\n## ', 1)[0]
assert '\nBranch: <' in plan_header and 'Branch:' in lead_plan
for section in [plan_header, lead_plan]:
    assert 'git symbolic-ref --quiet HEAD' in section and 'git branch --show-current' not in section
print('PASS: ticketed and ticketless naming examples and the Lead handoff use the shared policy')

# All published role names match their guide headings.
display_names = {'lead': 'Tech Lead', 'builder': 'Builder',
                 'tester': 'QA Tester', 'reviewer': 'Code Reviewer'}
for key, label in display_names.items():
    suffix = ' (fresh session)' if key == 'reviewer' else ''
    assert texts[f'agents/ass3m/{key}.md'].splitlines()[0] == f'# ASS3M — {label}{suffix}'
for doc in ['README.md', 'README.vi.md']:
    assert all(f'**{label}** (`{key}`' in texts[doc] for key, label in display_names.items()), doc
    assert not any(f'**{label}**' in texts[doc] for label in ['Lead', 'Tester', 'Reviewer']), doc

for surface in ['ass3m/ui/static/app.js', 'plugins/ass3m-tracker/agents.mjs']:
    source = (REPO / surface).read_text()
    for key, label in display_names.items():
        assert f"['{key}', '{label}']" in source, (surface, key, label)

# The save summary uses display names while its command previews use role keys.
app = (ui_dir / 'static/app.js').read_text()
preview = app.split('function renderModelsPreviewAndControls() {', 1)[1].split('function renderModelsTable()', 1)[0]
assert '<strong>${escapeHtml(roleName(update.role))} ${field}</strong>' in preview
assert 'const upper = upd.role.toUpperCase()' in preview and '${upper}_AGENT=' in preview
assert 'ass3m.${upd.role}' in preview

# Models: only models.conf names a role's model or effort; every agent the Lead starts takes the helper's flags.
code = {p.relative_to(REPO).as_posix(): p.read_text() for p in [
    REPO / 'bin/ass3m',
    ROOT / 'receipts.py',
    *sorted(ROOT.glob('*.sh')),
    *sorted(p for p in ui_dir.rglob('*') if p.is_file()),
]}
for name, text in {**texts, **code}.items():
    for model_id in {v for k, v in real.items() if k.endswith('_MODEL')}:
        assert model_id not in text, ('model id outside models.conf', name, model_id)
    assert not re.search(r'(?i)\bopus\b|gpt-\d|(--effort |reasoning_effort=)(minimal|low|medium|high|xhigh|max)\b', text), ('model/effort outside models.conf', name)
for role in real_roles:   # models.conf picks each role's agent, so a role title names none
    title = texts[f'agents/ass3m/{role}.md'].split('\n', 1)[0]
    assert not any(a in title.lower() for a in {v for k, v in real.items() if k.endswith('_AGENT')}), ('agent in role title', title)
lead = texts['agents/ass3m/lead.md']
assert '~/.orca/ass3m/models.conf' in lead
for flags in ['ass3m start reviewer <request-path>', 'ass3m start tester <request-path>',
              'ass3m start --keep-open builder <request-path>',
              '--command "$(ass3m model builder)"']:
    assert flags in lead, flags
assert not re.search(r'--agent \w|--command "?(claude|codex|agy|antigravity)\b', lead), 'agent started without models.conf'
for name, text in code.items():
    assert not re.search(r'--command "?(claude|codex|agy|antigravity)\b', text), ('launcher hard-codes an agent', name)
print('PASS: role models and efforts live only in models.conf; the Lead starts agents with ass3m start/model')
