"""Read-only ownership checks shared by the installer, launcher and Console."""
import json
import os
from pathlib import Path
import re
import sys

run_pattern = r'[0-9]{14}-[0-9a-f]{32}'
legacy_pattern = r'[0-9]{14}-[A-Za-z0-9]{6}'
common = '.agents/AGENTS.md'
aliases = ('.claude/CLAUDE.md', '.codex/AGENTS.md')
instructions = (common, *aliases)
canonical = '.local/bin/ass3m'
runtime = '.orca/ass3m/runtime'
models = '.orca/ass3m/models.conf'
guides = '.agents/ass3m'
old_runtime = '.orca/mergecraft'
old_guides = '.agents/mergecraft'
old_bin = '.local/bin/mergecraft'
old_state = '.mergecraft-install'
old_backups = '.mergecraft-backups'
old_names = (old_runtime, old_guides, old_bin, canonical)


def require(condition, message):
    if not condition:
        raise ValueError(message)


def valid_record(record, pattern=run_pattern):
    if not isinstance(record, list) or len(record) != 4:
        return False
    run_id, dev, inode, digest = record
    return (isinstance(run_id, str) and re.fullmatch(pattern, run_id)
            and type(dev) is int and type(inode) is int and isinstance(digest, str) and re.fullmatch('[a-f0-9]{64}', digest))


def valid_name(name, version=4):
    core = old_names if version == 3 else (runtime, guides, canonical, models)
    return isinstance(name, str) and (name in (*core, *instructions)
                                      or re.fullmatch(r'\.(?:claude|agents)/skills/[^./][^/]*', name))


def read_receipt(receipt, version):
    require(receipt.is_file() and not receipt.is_symlink() and receipt.stat().st_nlink == 1, f'unsafe or missing {receipt}')
    def allowed(name):
        return name != models and valid_name(name, version)
    def unique(pairs):
        require(len(dict(pairs)) == len(pairs), f'duplicate key in {receipt}')
        return dict(pairs)
    try:
        data = json.loads(receipt.read_bytes(), object_pairs_hook=unique)
    except (ValueError, RecursionError) as error:
        raise ValueError(f'Damaged receipt {receipt}. Preserve it and recover a verified copy before continuing.') from error
    require(isinstance(data, dict) and data.keys() == {'version', 'owned', 'restored', 'backups', 'pending'} and data['version'] == version
            and all(isinstance(data[k], dict) for k in ('owned', 'backups', 'restored')), f'unsupported or invalid ownership state; retained {receipt}')
    for name, record in data['owned'].items():
        require(allowed(name) and valid_record(record), f'invalid ownership entry in {receipt}: {name}')
    for name, record in data['restored'].items():
        require(allowed(name) and valid_record(record, run_pattern + '|' + legacy_pattern),
                f'invalid restored entry in {receipt}: {name}')
    for key, entries in data['backups'].items():
        require(re.fullmatch(run_pattern, key) and isinstance(entries, dict), f'invalid backup ID in {receipt}: {key}')
        for name, entry in entries.items():
            require(allowed(name) and isinstance(entry, list) and len(entry) == 2
                    and isinstance(entry[0], str) and re.fullmatch('[a-f0-9]{64}', entry[0])
                    and (entry[1] is None or valid_record(entry[1])), f'invalid backup entry in {receipt}: {key}/{name}')
    return data


def legacy_status(home):
    root = home / old_state
    receipt = root / 'state.json'
    endpoints = [os.path.lexists(home / name) for name in (old_runtime, old_guides, old_bin)]
    if not any(endpoints) and not os.path.lexists(root):
        return None, set()
    try:
        require(not root.is_symlink() and root.is_dir(), f'unsafe or missing {receipt}')
        data = read_receipt(receipt, 3)
        require(data['pending'] is None,
                f'Pending v3 operation in {receipt}. Finish it with the original installer and source.')
        owned = data['owned']
        launcher = home / canonical
        if all(endpoints) and launcher.is_symlink() and os.readlink(launcher) == str(home / old_bin) and all(name in owned for name in old_names):
            return 'Legacy installation. From the pinned new release run ./install.sh --migrate in a terminal.', set()
        require(not any(endpoints) and owned.keys().isdisjoint(old_names),
                f'Incomplete legacy installation. Check {receipt} and run the original ./install.sh --status.')
        if os.path.lexists(launcher):
            native = home / '.ass3m-install/state.json'
            reason = f'Check the remaining launcher {launcher} before reinstalling.'
            require(not native.parent.is_symlink() and native.is_file(), reason)
            current = read_receipt(native, 4)
            token = current['owned'].get(canonical)
            pending = current['pending']
            info = launcher.lstat()
            require((token and token[1:3] == [info.st_dev, info.st_ino])
                    or (isinstance(pending, dict) and pending.get('name') == canonical), reason)
        # v3 Remove keeps instructions and edited skills. Never import ownership of these files.
        for name, record in owned.items():
            path = home / name
            for parent in path.relative_to(home).parents:
                require(not (home / parent).is_symlink(), f'unsafe parent {home / parent}')
            info = path.lstat()
            require([info.st_dev, info.st_ino] == record[1:3], f'stale ownership of {path}')
            if name in aliases:
                require(info.st_nlink == 1 and path.is_symlink() and os.readlink(path) == str(home / common), f'unsafe alias {path}')
            elif name == common:
                require(not path.is_symlink() and path.is_file() and info.st_nlink == 1, f'unsafe instructions {path}')
            else:
                require(not path.is_symlink() and path.is_dir(), f'unsafe skill {path}')
                for child in path.rglob('*'):
                    require(not child.is_symlink() and (child.is_dir() or child.is_file() and child.stat().st_nlink == 1),
                            f'unsafe retained skill entry {child}')
        return None, set(owned)
    except (ValueError, OSError) as error:
        return f'{error} Preserve {receipt} and reconcile the retained files before reinstalling.', set()


if __name__ == '__main__':
    message, _ = legacy_status(Path(sys.argv[1]).resolve(strict=True))
    if message:
        sys.exit(message)
