#!/bin/zsh
# Install from this checkout, or use its installer to maintain a previous install.
exec python3 -I - "${0:A:h}" "$@" <<'PY'
import ctypes
import datetime
import errno
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import sys
import subprocess
import tempfile
import uuid
import unicodedata

repo = Path(sys.argv[1])
sys.dont_write_bytecode = True
sys.path.insert(0, str(repo / 'ass3m'))
from receipts import (aliases, canonical, common, guides, instructions, legacy_status, models, old_backups,
                      old_bin, old_guides, old_names, old_runtime, old_state, read_receipt, require,
                      run_pattern, runtime, valid_name, valid_record)
sys.path.pop(0)
args = sys.argv[2:]
usage = 'Usage: install.sh [[--copy] [--replace-instructions] | --copy --plugin [--dry-run] | --migrate | --rollback-migration <id> | --status | --uninstall [--plugin [--dry-run]] | --restore <backup-id> | -h | --help]'
if args in (['-h'], ['--help']):
    print(usage)
    sys.exit()
if len(args) == 2 and args[0] == '--restore' and re.fullmatch(run_pattern, args[1]):
    action = 'restore'
elif args == ['--migrate']:
    action = 'migrate'
elif len(args) == 2 and args[0] == '--rollback-migration' and re.fullmatch(run_pattern, args[1]):
    action = 'rollback'
elif args in (['--uninstall'], ['--uninstall', '--plugin'], ['--uninstall', '--plugin', '--dry-run'], ['--status']):
    action = args[0][2:]
elif args in (['--copy', '--plugin'], ['--copy', '--plugin', '--dry-run']) or \
        len(args) == len(set(args)) and set(args) <= {'--copy', '--replace-instructions'}:
    action = 'install'
else:
    sys.exit(usage)

plugin = '--plugin' in args
dry_run = '--dry-run' in args

home = Path(os.environ['HOME']).resolve(strict=True)
sources = {runtime: repo / 'ass3m', models: repo / 'ass3m/models.conf',
           common: repo / 'agents/AGENTS.md', guides: repo / 'agents/ass3m'}
for skill in sorted((repo / 'skills').iterdir()):
    if skill.is_dir():
        for parent in ('.agents/skills', '.claude/skills'):
            sources[parent + '/' + skill.name] = skill
sources.update(dict.fromkeys(aliases, home / common))
sources[canonical] = repo / 'bin/ass3m'
dependencies = {
    models: [('.', os.R_OK)],
    runtime: [('models.conf', os.R_OK), ('layout.sh', os.X_OK), ('track.sh', os.X_OK),
              ('review.sh', os.R_OK), ('receipts.py', os.R_OK), ('ui/server.mjs', os.R_OK)],
    guides: [('lead.md', os.R_OK), ('builder.md', os.R_OK), ('reviewer.md', os.R_OK),
             ('tester.md', os.R_OK), ('e2e/versions.conf', os.R_OK)],
}
private = home / '.ass3m-install'
receipt = private / 'state.json'
backups = home / '.ass3m-backups'
run = datetime.datetime.now().strftime('%Y%m%d%H%M%S-') + uuid.uuid4().hex
state = {'version': 4, 'owned': {}, 'backups': {}, 'restored': {}, 'pending': None}
problems = []


def conflict(name, reason):
    problems.append(name)
    print(f'{name}: {reason}', file=sys.stderr)


def lexists(path):
    return os.path.lexists(path)


def path_key(path):
    return unicodedata.normalize('NFD', str(path).casefold())


def safe_path(path):
    # Leaf links are data. Following a parent link can write into another install or checkout.
    for parent in path.relative_to(home).parents:
        node = home / parent
        require(not node.is_symlink() and (not node.exists() or node.is_dir()), f'unsafe parent {node} for {path}')
    # macOS volumes may compare names case-insensitively.
    dst, checkout = (Path(path_key(p)) for p in (path, repo))
    require(dst != checkout and checkout not in dst.parents and dst not in checkout.parents,
            f'{path} overlaps checkout {repo}')


if sys.platform == 'darwin':
    # Python exposes the Linux xattr API only. Darwin accepts XATTR_NOFOLLOW as its final argument.
    libc = ctypes.CDLL(None, use_errno=True)

    def read_attr(function, node, *name):
        function.restype = ctypes.c_ssize_t
        prefix = (os.fsencode(node), *name)
        suffix = (0, 1) if name else (1,)

        def read(buffer, size):
            count = function(*prefix, buffer, ctypes.c_size_t(size), *suffix)
            if count < 0:
                error = ctypes.get_errno()
                raise OSError(error, os.strerror(error), str(node))
            return count

        size = read(None, 0)
        buffer = ctypes.create_string_buffer(size)
        count = read(buffer, size)
        require(count <= size, f'attribute changed during inspection: {node}')
        return buffer.raw[:count]

    def acl_bytes(node):
        # Darwin's extended ACL is separate from listxattr. ENOENT means no ACL.
        libc.acl_get_link_np.restype = ctypes.c_void_p
        acl = ctypes.c_void_p(libc.acl_get_link_np(os.fsencode(node), 0x100))  # ACL_TYPE_EXTENDED
        if not acl:
            error = ctypes.get_errno()
            if error == errno.ENOENT:
                return b''
            raise OSError(error, os.strerror(error), str(node))
        try:
            libc.acl_size.restype = libc.acl_copy_ext.restype = ctypes.c_ssize_t
            size = libc.acl_size(acl)
            if size >= 0:
                buf = ctypes.create_string_buffer(size)
                count = libc.acl_copy_ext(buf, acl, ctypes.c_ssize_t(size))
                if count >= 0:
                    return buf.raw[:count]
            error = ctypes.get_errno()
            raise OSError(error, os.strerror(error), str(node))
        finally:
            libc.acl_free(acl)

    def attributes(node):
        names = read_attr(libc.listxattr, node).split(b'\0')
        for name in sorted(filter(None, names)):
            yield name, read_attr(libc.getxattr, node, name)
else:
    def attributes(node):
        for name in sorted(os.listxattr(node, follow_symlinks=False)):
            yield os.fsencode(name), os.getxattr(node, name, follow_symlinks=False)


def image(path, *, package=False, without=None):
    """Fingerprint the leaf without following links, including modes and directory membership."""
    digest = hashlib.sha256()

    def field(value):
        digest.update(len(value).to_bytes(8, 'big'))
        digest.update(value)

    def visit(node):
        info = node.lstat()
        mode = info.st_mode
        field(str(mode).encode())
        field(str(getattr(info, 'st_flags', 0)).encode())
        if not package:
            # Ownership and modification time can differ across checkouts of the same package.
            field(str((info.st_uid, info.st_gid, info.st_mtime_ns)).encode())
        if sys.platform == 'darwin':
            field(acl_bytes(node))
        for name, value in attributes(node):
            field(name)
            field(value)
        field(b'')
        if stat.S_ISLNK(mode):
            field(os.fsencode(os.readlink(node)))
        elif stat.S_ISDIR(mode):
            for child in sorted(node.iterdir()):
                if child == without:
                    continue
                field(os.fsencode(child.name))
                visit(child)
            field(b'')
        elif stat.S_ISREG(mode):
            with node.open('rb') as stream:
                data = hashlib.sha256()
                for chunk in iter(lambda: stream.read(65536), b''):
                    data.update(chunk)
                field(data.digest())
        else:
            raise ValueError(f'unsupported entry: {node}')

    visit(path)
    return digest.hexdigest()


def identity(path):
    info = path.lstat()
    return [info.st_dev, info.st_ino, image(path)]


def load_state():
    if not lexists(private):
        return
    require(private.is_dir() and not private.is_symlink(), f'unsafe installer state: {private}')
    if not lexists(receipt):
        folder = private.stat()
        require(folder.st_uid == os.getuid() and not folder.st_mode & 0o022,
                f'Check ownership and write permissions before using {private}.')
        entries = set(private.iterdir())
        if plugin and all(p.name.startswith('tmp') and not p.is_symlink() and p.is_dir()
                          and not any(p.iterdir()) for p in entries):
            return
        if journal in entries:
            tx = read_transaction()
            require(tx and tx['phase'] == 'rolled-back' and tx.get('index') == 0,
                    f'missing native receipt {receipt}. Preserve and inspect {journal} before continuing.')
            entries.remove(journal)
        # A stop before the first replace can leave an empty or fully flushed initial receipt.
        initial = json.dumps(state).encode()
        for path in entries:
            info = path.lstat()
            require(re.fullmatch(r'tmp[a-z0-9_]{8}', path.name) and stat.S_ISREG(info.st_mode)
                    and info.st_nlink == 1 and info.st_uid == folder.st_uid and info.st_dev == folder.st_dev
                    and stat.S_IMODE(info.st_mode) == 0o600
                    and info.st_size in (0, len(initial)) and path.read_bytes() in (b'', initial),
                    f'unrecognized installer state: {path}. Preserve it and verify the original receipt before retrying.')
        return
    state.update(read_receipt(receipt, 4))


def save():
    with tempfile.NamedTemporaryFile('w', dir=private, delete=False) as stream:
        json.dump(state, stream)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(stream.name, receipt)


def copy_entry(src, dst):
    if sys.platform == 'darwin':
        subprocess.run(['/bin/cp', '-pPR', src, dst], check=True)
    elif not src.is_symlink() and src.is_dir():
        shutil.copytree(src, dst, symlinks=True)
    else:
        shutil.copy2(src, dst, follow_symlinks=False)


def place(src, dst):
    # os.rename overwrites a destination that appears after preflight. Publish exclusively.
    libc = ctypes.CDLL(None, use_errno=True)
    if sys.platform == 'darwin':
        result = libc.renamex_np(os.fsencode(src), os.fsencode(dst), 4)  # RENAME_EXCL
    else:
        result = libc.renameat2(-100, os.fsencode(src), -100, os.fsencode(dst), 1)  # RENAME_NOREPLACE
    if result:
        err = ctypes.get_errno()
        raise OSError(err, os.strerror(err), str(dst))


def owned(name):
    record = state['owned'].get(name)
    path = home / name
    return bool(record and lexists(path) and identity(path) == record[1:])


def link_route(path):
    """All prefixes traversed by an instruction, including missing targets and link chains."""
    parts = list(path.parts[1:])
    cursor = Path('/')
    route = set()
    hops = 0
    while parts:
        part = parts.pop(0)
        cursor = cursor.parent if part == '..' else cursor / part
        route.add(path_key(cursor))
        if cursor.is_symlink():
            hops += 1
            require(hops <= 40, f'cyclic or excessively deep link: {path}')
            target = Path(os.readlink(cursor))
            cursor = Path('/') if target.is_absolute() else cursor.parent
            parts = list(target.parts[1:] if target.is_absolute() else target.parts) + parts
    return route


def route_conflict(route, *leaves):
    # mkdir(parents=True) can activate a link even when its final target is elsewhere.
    for leaf in leaves:
        node = leaf
        while True:
            if path_key(node) in route:
                return True
            node = node.parent
            if lexists(node):
                break
    return False


def matches_install(path, src, link):
    if link:
        return path.is_symlink() and os.readlink(path) == str(src)
    if path.is_symlink() or not lexists(path):
        return False
    return image(path, package=True) == image(src, package=True)


def require_dependencies(changes, protected_routes, resuming=False):
    for name, files in dependencies.items():
        live = home / name
        safe_path(live)
        src = sources[name]
        location = src if name in changes else live
        if name == models and name not in changes:
            check_models(live)
            continue
        if name not in changes and not (resuming and owned(name)) and not matches_install(live, src, '--copy' not in args):
            owner = next((home / key for key, route in protected_routes.items() if route_conflict(route, live)), None)
            detail = f'; retained to preserve {owner}' if owner else ''
            raise ValueError(f'{home / canonical} requires {live} in the selected install mode{detail}')
        for relative, mode in files:
            path = location / relative
            require(path.is_file() and os.access(path, mode), f'{home / canonical} requires an accessible {path}')


def check_models(path):
    safe_path(path)
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == os.getuid()
            and os.access(path, os.R_OK), f'unsafe model settings: {path}; retained')


def restore_entries():
    key = args[1]
    folder = backups / key
    safe_path(folder)
    require(folder.is_dir() and not folder.is_symlink(), f'unknown or unsafe backup: {folder}')
    require(key in state['backups'], f'missing backup record for {key}')
    return state['backups'][key]


def finish(pending, resuming=False):
    # A pending entry identifies both sides of the exclusive rename. Any other occupant wins.
    global run
    require(isinstance(pending, dict) and valid_name(pending.get('name'))
            and isinstance(pending.get('run'), str) and re.fullmatch(run_pattern, pending['run'])
            and isinstance(pending.get('work'), str) and re.fullmatch(r'tmp[a-zA-Z0-9_-]+', pending['work']),
            f'invalid pending operation in {receipt}')
    name, run = pending['name'], pending['run']
    path = home / name
    work = private / pending['work']
    require(pending.get('args') == args, f'interrupted operation at {path}; inspect {receipt} and retry {pending.get("args")}')
    before, after = pending.get('before'), pending.get('after')
    for token in (before, after):
        require(token is None or isinstance(token, list) and valid_record([run, *token]), f'invalid fingerprint for {path}')
    require((after is None) == (action == 'uninstall') and action != 'status', f'invalid pending action at {path}')
    staged = work / 'new'
    outgoing = backups / run / name if action == 'install' and before else work / 'previous'
    for leaf in (path, staged, outgoing):
        safe_path(leaf)
    require(work.is_dir() and not work.is_symlink(), f'missing staging directory: {work}')
    routes = {}
    if resuming or (action == 'install' and name == canonical):
        for instruction in instructions:
            safe_path(home / instruction)
            if instruction != name and (home / instruction).is_symlink() and not owned(instruction):
                # An explicit replacement also installs these exact aliases to the shared file.
                if (name == common and '--replace-instructions' in args and instruction in aliases
                        and os.readlink(home / instruction) == str(path) and (home / instruction).lstat().st_nlink == 1):
                    continue
                routes[instruction] = route = link_route(home / instruction)
                if resuming and action == 'uninstall' and name in dependencies and lexists(home / canonical):
                    require(not route_conflict(route, home / canonical),
                            f'interrupted at {path}; {home / canonical} retained to preserve {home / instruction}')
                require(not route_conflict(route, path, work, outgoing, receipt),
                        f'interrupted at {path}; dependent {home / instruction}, retained {work} and {outgoing}')
    if action == 'install' and name == canonical:
        require_dependencies({}, routes, resuming)
    previous = None
    if action == 'uninstall' or (action == 'restore' and before):
        owner = state['owned'].get(name)
        require(owner and owner[1:] == before and (action != 'restore' or args[1] == owner[0]),
                f'unverified pending removal at {path}')
    if action == 'restore':
        previous = state['backups'].get(args[1], {}).get(name, [None, None])[1]
    message = f'interrupted or changed at {path}; inspect {work}, {outgoing} and {receipt}'
    current = identity(path) if lexists(path) else None
    if before is not None and not lexists(outgoing):
        replacement = identity(staged) if lexists(staged) else None
        require(current == before and replacement == after, message)
        place(path, outgoing)
        current = None
    saved = identity(outgoing) if lexists(outgoing) else None
    require(saved == before, message)
    if lexists(staged):
        require(current is None and identity(staged) == after, message)
        place(staged, path)
    require((identity(path) if lexists(path) else None) == after, message)
    old = state['owned'].pop(name, None)
    if action == 'install' and before:
        prior = old if old and old[1:] == before else None
        state['backups'].setdefault(run, {})[name] = [before[-1], prior]
    if (action == 'install' and name != models) or previous:
        state['owned'][name] = [run if action == 'install' else previous[0], *after]
    if action == 'restore':
        state['restored'][name] = [args[1], *after]
    else:
        state['restored'].pop(name, None)
    state['pending'] = None
    save()
    if before and outgoing.parent == work:
        if outgoing.is_symlink() or not outgoing.is_dir():
            outgoing.unlink()
        else:
            shutil.rmtree(outgoing)
    work.rmdir()
    print(action, path)


def settle(pending):
    """Plugin runs: undo a step that was not published, record one that was. Live entries are never overwritten or deleted."""
    require(isinstance(pending, dict) and pending.get('args') == args and valid_name(pending.get('name'))
            and isinstance(pending.get('run'), str) and re.fullmatch(run_pattern, pending['run'])
            and isinstance(pending.get('work'), str) and re.fullmatch(r'tmp[a-zA-Z0-9_-]+', pending['work']),
            f'interrupted operation needs {pending.get("args") if isinstance(pending, dict) else None}; inspect {receipt}')
    name, key, before, after = pending['name'], pending['run'], pending.get('before'), pending.get('after')
    for token in (before, after):
        require(token is None or isinstance(token, list) and valid_record([key, *token]), f'invalid fingerprint for {name}')
    require((after is None) == (action == 'uninstall'), f'invalid pending action at {name}')
    path, work = home / name, private / pending['work']
    staged = work / 'new'
    outgoing = backups / key / name if action == 'install' and before else work / 'previous'
    for leaf in (path, staged, outgoing):
        safe_path(leaf)
    published = action == 'install' and not lexists(staged) and (before is None or lexists(outgoing))
    if action == 'install' and not published and lexists(outgoing) and not lexists(path):
        place(outgoing, path)
    if before and lexists(outgoing) or published:
        old = state['owned'].pop(name, None)
        if action == 'install' and before:
            state['backups'].setdefault(key, {})[name] = [before[-1], old if old and old[1:] == before else None]
        if published and name != models:
            state['owned'][name] = [key, *after]
        state['restored'].pop(name, None)
    state['pending'] = None
    save()
    for leaf, token in ((staged, after), (work / 'previous', before)):
        if token and lexists(leaf) and identity(leaf) == token:
            shutil.rmtree(leaf) if leaf.is_dir() and not leaf.is_symlink() else leaf.unlink()
    if work.is_dir() and not any(work.iterdir()):
        work.rmdir()


journal = private / 'migration.json'
intent = private / 'migration.intent'

# Hash the installed runtime (except personal settings), guides and launcher together.
producers = {
    ('f9b9988648ed682519192aeb4e15d80a91aa6afe1eb935dfa920152b3ebf4fa5',
     '502a9464a5b72505ac2fa76707678b1e24622f1d4ad88b2868a53697b4d0a885',
     'b51729d4b621f713e463cf73ce6e1b939bcaf9f8a9690e771e0b3dbb0093100b'): 'v0.1.0',
    ('30c0ffa69321a594561b1defeaf76e30d970f113883fb31edfca81fbe1e00771',
     '60eb19dc1b6598c2ee54dc854a3a9118e199421c89ef6467e7a091c049a663de',
     '171d103ac3eec2215ae02b1667b81c1fd905bb9d77c4dfa7edef334c248d6ebe'): 'v0.2.0',
    ('39b4114d4b531ad41b73fbbb0db33b19a1d6a37cedf0110a758c1977b40b9560',
     '85674450e828eb22488c7c7b261d237ebf100df21c3e6e509edff68fab5c419c',
     '441a6228d524eb6f7ff016b97b9bbde9db2112f7fff7756468a2860ae91a9f29'): 'v0.6.0',
    ('58d2e1722bb8f75a7eedf7871db694f6d7b6a56300e2bfda8ade13e4eeaf144f',
     '7fe7cc0d8a4c84bb0cee657309b796f065a5228f0e76f7138606b9502381e50e',
     '3c485d6a6bbba6505f986499391ef156f271ea11da9721bafaf0f3bac95502a9'): 'v0.7.0',
}


def supported_metadata(path):
    # macOS attaches provenance to fresh exports. Pin it with the original, never synthesize it.
    return (not getattr(path.lstat(), 'st_flags', 0)
            and (sys.platform != 'darwin' or not acl_bytes(path))
            and all(sys.platform == 'darwin' and name == b'com.apple.provenance' for name, _ in attributes(path)))


def shipped(path, *, candidate=False):
    recovery = ('For a group-writable new release, extract it again with umask 022 in a fresh directory.'
                if candidate else 'For a clean group-writable v3 copy, back up settings and rerun --copy '
                'from the same verified old release extracted with umask 022. See README.')
    digest = hashlib.sha256()
    for node in [path, *sorted(path.rglob('*'))]:
        if path.name == 'mergecraft' and node == path / 'models.conf':
            continue
        info = node.lstat()
        directory = stat.S_ISDIR(info.st_mode)
        require(directory or stat.S_ISREG(info.st_mode) and info.st_nlink == 1, f'unsupported package entry: {node}')
        executable = bool(info.st_mode & 0o111)
        require(info.st_uid == os.getuid() and stat.S_IMODE(info.st_mode) == (0o755 if directory or executable else 0o644)
                and supported_metadata(node),
                f'unsupported package metadata: {node}. {recovery}')
        digest.update(os.fsencode(node.relative_to(path)) + b'\0')
        digest.update(b'd' if directory else (b'x' if executable else b'f') + hashlib.sha256(node.read_bytes()).digest())
    return digest.hexdigest()


def snapshot(path):
    if not lexists(path):
        return None
    # A v3 aggregate does not identify individual descendants after a byte-identical replacement.
    nodes = [path]
    if not path.is_symlink() and path.is_dir():
        nodes.extend(sorted(path.rglob('*')))
    ids = []
    for node in nodes:
        info = node.lstat()
        require(info.st_dev == home.stat().st_dev and not os.path.ismount(node)
                and (stat.S_ISDIR(info.st_mode) or info.st_nlink == 1), f'unsupported link or device at {node}')
        ids.append(info.st_ino)
    return [*identity(path), hashlib.sha256(str(ids).encode()).hexdigest()]


def sync(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def checksum(data):
    return hashlib.sha256(json.dumps(data, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()


def synced_record(tx, folder):
    with tempfile.NamedTemporaryFile('w', dir=folder, delete=False, encoding='utf-8') as out:
        json.dump(dict(tx, checksum=checksum(tx)), out, sort_keys=True, ensure_ascii=False, separators=(',', ':'))
        out.flush()
        os.fsync(out.fileno())
    return Path(out.name)


def checkpoint(tx, phase, index):
    require(read_transaction() == tx, f'changed journal at {journal}')
    tx.update(phase=phase, index=index)
    os.replace(synced_record(tx, private), journal)
    sync(private)


def read_transaction(journal=journal):
    if not lexists(journal):
        return None
    require(not journal.is_symlink() and journal.is_file() and journal.stat().st_nlink == 1,
            f'unsafe migration journal {journal}')
    damaged = f'Damaged migration record {journal}. Preserve all files and recover a verified record before retrying.'
    try:
        tx = json.loads(journal.read_bytes())
        require(isinstance(tx, dict) and tx.pop('checksum', None) == checksum(tx)
                and tx.get('phase') in ('forward', 'committed', 'reverse', 'rolled-back')
                and isinstance(tx.get('source'), str) and isinstance(tx.get('id'), str)
                and re.fullmatch(run_pattern, tx['id']), damaged)
    except (OSError, ValueError, RecursionError) as error:
        raise ValueError(damaged) from error
    return tx


def check_destination(path):
    safe_path(path)
    for node in reversed(path.relative_to(home).parents):
        parent = home / node
        if lexists(parent):
            require(parent.stat().st_dev == home.stat().st_dev and not os.path.ismount(parent) or parent == home,
                    f'cross-device parent {parent}')
            require(not any(name != path.relative_to(parent).parts[0] and
                            path_key(name) == path_key(path.relative_to(parent).parts[0]) for name in os.listdir(parent)),
                    f'case or Unicode collision at {path}')


def check_routes(protected, changes):
    names = set(protected)
    for folder in ('.agents/skills', '.claude/skills'):
        parent = home / folder
        safe_path(parent / 'entry')
        if parent.is_dir():
            names.update(str(p.relative_to(home)) for p in parent.iterdir() if p not in changes)
    check_links(names, changes)


def check_links(names, changes):
    for name in names:
        path = home / name
        safe_path(path)
        for node in [path, *([] if path.is_symlink() else path.rglob('*'))]:
            if node.is_symlink():
                require(not route_conflict(link_route(node), *changes), f'reconcile dependent link {node}')


def prepare():
    legacy = home / old_state
    for name in (*old_names, old_state, old_backups, '.orca/ass3m', guides, *instructions):
        check_destination(home / name)
    require(not lexists(receipt) and not lexists(home / '.orca/ass3m') and not lexists(home / guides),
            f'occupied destination: inspect {receipt}, {home / ".orca/ass3m"} and {home / guides}')
    for folder in (private, backups, legacy, home / old_backups):
        require(not lexists(folder) or folder.is_dir() and not folder.is_symlink(), f'unsafe folder {folder}')
    before = {name: snapshot(home / name) for name in (*old_names, old_state, old_backups)}
    data = read_receipt(legacy / 'state.json', 3)
    if data['pending'] is not None:
        invocation = data['pending'].get('args') if isinstance(data['pending'], dict) else None
        raise ValueError(f'finish pending v3 operation {invocation} with the verified old installer at its original source')
    linked = (home / old_runtime).is_symlink()
    paths = [home / name for name in old_names]
    pins = {}
    def pin(path):
        pins[str(path)] = snapshot(path)
    require_dependencies(sources, {})
    require(sources[canonical].is_file() and os.access(sources[canonical], os.X_OK),
            f'missing or non-executable launcher {sources[canonical]}')
    for path in [repo / 'install.sh', repo / 'orca-plugin.json', *set(sources.values()) - {home / common}]:
        require(path.exists() and path.resolve(strict=True) == path, f'missing or redirected source {path}')
        pin(path)
    for path in paths:
        name = str(path.relative_to(home))
        token = data['owned'].get(name)
        require(token and lexists(path), f'missing v3 ownership: {path}')
        actual = before[name][:3]
        require(actual == token[1:] or (not linked and name == old_runtime and actual[:2] == token[1:3]),
                f'changed v3 entry {path}')
        require(path.is_symlink() == (linked or name == canonical), f'inconsistent install mode at {path}')
    require(os.readlink(home / canonical) == str(home / old_bin), f'unexpected alias at {home / canonical}')
    if linked:
        old_repo = Path(os.readlink(paths[0])).parent
        require(old_repo.is_absolute() and old_repo.resolve(strict=True) == old_repo
                and old_repo != repo and old_repo not in repo.parents and repo not in old_repo.parents,
                f'unsafe or overlapping legacy checkout {old_repo}')
        for i, rel in enumerate(('mergecraft', 'agents/mergecraft', 'bin/mergecraft')):
            target = old_repo / rel
            require(os.readlink(paths[i]) == str(target) and target.resolve(strict=True) == target,
                    f'changed legacy source for {paths[i]}')
            paths[i] = target
            pin(target)
    config = paths[0] / 'models.conf'
    info = config.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == os.getuid()
            and supported_metadata(config), f'unsupported {config}; preserve and normalize manually')
    require(not lexists(config.with_suffix('.conf.lock')), f'busy writer at {config}')
    with os.fdopen(os.open(config, os.O_RDONLY | os.O_NOFOLLOW), 'rb') as stream:
        require(os.path.samestat(info, os.fstat(stream.fileno())), f'changed {config}')
        content = stream.read()
    require(b'\x00' not in content and b'\r' not in content, f'unsupported bytes in {config}')
    for line in content.decode().split('\n'):
        require(re.fullmatch(r"""[ \t]*(?:[A-Z][A-Z0-9_]*_(?:AGENT|MODEL|EFFORT)=(['"]?)[a-zA-Z0-9_./:@+-]+\1(?:[ \t]+#.*|[ \t]*)|#.*)?""", line),
                f'unsupported syntax in {config}; preserve original and normalize literal assignments manually')
    version = producers.get(tuple(shipped(path) for path in paths[:3]))
    require(version, f'unrecognized or edited legacy package at {paths[0]}, {paths[1]}, {paths[2]}')
    archive = backups / ('migration-' + run)
    fresh, saved = archive / 'new', archive / 'legacy'
    require(not lexists(archive), f'occupied archive: {archive}')
    replace = {guides: sources[guides], canonical: sources[canonical]}
    personal = {}
    protected = set()
    for name in dict.fromkeys([*sources, *data['owned'], *data['restored']]):
        if name in (*old_names, guides, runtime, models):
            continue
        path = home / name
        check_destination(path)
        token = data['owned'].get(name)
        if not token or not lexists(path) or token[1:] != identity(path):
            protected.add(name)
            continue
        before[name] = snapshot(path)
        require(before[name][:3] == token[1:], f'changed {path}')
        if name in aliases:
            require(path.is_symlink() and os.readlink(path) == str(home / common), f'unknown alias {path}')
        elif name in sources:
            if path.is_symlink():
                require(linked and os.readlink(path) == str(old_repo / sources[name].relative_to(repo)), f'unknown source {path}')
                pin(Path(os.readlink(path)))
            expected = '770034c5b6825946b76dcb7cf6c3250f4bee8d606d03ab654db90a6bb382ca8d' if name == common else shipped(sources[name], candidate=True)
            require(shipped(path.resolve(strict=True)) == expected, f'changed shipped payload {path}')
            if linked or name == common:
                replace[name] = sources[name]
                continue
        else:
            require(path.exists(), f'missing obsolete skill {path}')
            protected.add(name)
        state['owned'][name] = token
        pin(path)
    for suffix in ('-repos', '-lessons.md'):
        src, dst = home / (old_guides + suffix), home / (guides + suffix)
        check_destination(dst)
        if lexists(src):
            pin(src)
            require(all(not node.is_symlink() for node in [src, *src.rglob('*')]), f'check personal links manually: {src}')
            if lexists(dst):
                require(image(src) == image(dst), f'conflicting private data at {dst}')
                pin(dst)
            else:
                personal[guides + suffix] = src
    retire = [name for name in replace if name not in (canonical, guides)]
    retire.extend([canonical, old_bin, old_runtime, old_guides, old_state])
    if lexists(home / old_backups):
        retire.append(old_backups)
    else:
        pin(home / old_backups)
    changes = [home / n for n in [*retire, *replace, *personal, '.orca/ass3m']] + [receipt, journal, intent, archive]
    require(len(set(map(path_key, changes))) == len(set(changes)), 'overlapping legacy names')
    for source in pins:
        require(not any(Path(source) == path or path in Path(source).parents for path in changes),
                f'source would move during migration: {source}')
    check_routes(protected, changes)
    check_destination(archive)
    check_destination(journal)
    check_destination(intent)
    require(not lexists(private) or lexists(journal) or not any(private.iterdir()), f'unknown installer files in {private}')
    private.mkdir(mode=0o700, exist_ok=True)
    backups.mkdir(mode=0o700, exist_ok=True)
    archive.mkdir(mode=0o700)
    fresh.mkdir()
    saved.mkdir()
    (archive / 'models.conf').write_bytes(content)
    (archive / 'models.conf').chmod(0o600)
    pin(archive / 'models.conf')
    for name, src in {runtime: sources[runtime], **replace, **personal}.items():
        dst = fresh / name
        dst.parent.mkdir(parents=True, exist_ok=True)
        if linked and name not in personal:
            dst.symlink_to(src)
        else:
            copy_entry(src, dst)
        if name not in personal:
            state['owned'][name] = [run, *identity(dst)]
        else:
            require(image(dst) == image(src), f'cannot preserve {src}')
    (fresh / models).write_bytes(content)
    (fresh / models).chmod(0o600)
    (fresh / 'state.json').write_text(json.dumps(state))
    moves = []
    def move(src, dst, token):
        dst.parent.mkdir(parents=True, exist_ok=True)
        moves.append([str(src.relative_to(home)), str(dst.relative_to(home)), token])
    for name in ['.orca/ass3m', guides, *personal]:
        move(fresh / name, home / name, snapshot(fresh / name))
    for name in retire:
        move(home / name, saved / name, before[name])
        if name in replace:
            move(fresh / name, home / name, snapshot(fresh / name))
    move(fresh / 'state.json', receipt, snapshot(fresh / 'state.json'))
    parents = {}
    for src, dst, _ in moves:
        for name in (src, dst):
            check_destination(home / name)
            for parent in Path(name).parents:
                st = (home / parent).stat()
                parents[str(parent)] = [st.st_dev, st.st_ino]
    for node in [*reversed(list(archive.rglob('*'))), archive, backups, private, home]:
        if not node.is_symlink():
            sync(node)
    tx = dict(id=run, source=str(repo), mode='link' if linked else 'copy', producer=version,
              moves=moves, pins=pins, protected=sorted(protected), parents=parents, index=0, phase='forward')
    verify_position(tx)
    place(synced_record(tx, archive), intent)
    sync(archive)
    sync(private)
    return tx


def verify_position(tx):
    require(tx['source'] == str(repo), f'use the pinned source {tx["source"]}')
    for name, expected in tx['parents'].items():
        parent = home / name
        safe_path(parent / 'entry')
        st = parent.lstat()
        require([st.st_dev, st.st_ino] == expected, f'changed parent {parent}')
    check_routes(tx['protected'], [home / n for move in tx['moves'] for n in move[:2]] + [journal, intent])
    for name, expected in tx['pins'].items():
        require(snapshot(Path(name)) == expected, f'changed {name}; export and reconcile before recovery')
    current = {}
    expected = {}
    for src, dst, token in tx['moves']:
        expected.setdefault(src, token)
        expected.setdefault(dst, None)
    for name in expected:
        path = home / name
        check_destination(path)
        current[name] = snapshot(path)
    index = tx['index']
    for src, dst, token in tx['moves'][:index]:
        expected[src], expected[dst] = None, token
    if current != expected and tx['phase'] in ('forward', 'reverse'):
        step = 1 if tx['phase'] == 'forward' else -1
        if 0 <= index + step <= len(tx['moves']):
            src, dst, token = tx['moves'][index if step == 1 else index - 1]
            if step < 0:
                src, dst = dst, src
            if current[src] is None and current[dst] == token:
                expected[src], expected[dst] = None, token
                index += step
    for name, token in expected.items():
        require(current[name] == token, f'changed or occupied {home / name}; export and reconcile, archive retained')
    return index


def migrate(tx):
    reverse = action == 'rollback'
    if reverse:
        require(tx and tx['id'] == args[1], f'unknown rollback ID {args[1]} at {journal}')
        if tx['phase'] == 'rolled-back':
            print('Already rolled back', tx['id'])
            return
    elif tx and tx['phase'] == 'committed':
        require(tx['source'] == str(repo), f'use the pinned source {tx["source"]}')
        print('Already migrated', tx['id'])
        return
    elif not tx or tx['phase'] == 'rolled-back':
        if not any(lexists(home / name) for name in old_names[:3]):
            reason, _ = legacy_status(home)
            raise ValueError(reason or f'Legacy install absent or removed. Use ./install.sh or Setup. Keep {home / old_state}.')
        tx = prepare()
    else:
        require(tx['phase'] == 'forward', f'resume ./install.sh --rollback-migration {tx["id"]}')
    index = verify_position(tx)
    if lexists(intent):
        prior = read_transaction()
        require(read_transaction(intent) == tx and tx['phase'] == 'forward' and index == 0 and
                (not prior or prior['phase'] == 'rolled-back'), f'conflicting migration intent at {intent}')
        os.replace(intent, journal)
        sync(private)
    phase = 'reverse' if reverse else 'forward'
    if index != tx['index']:
        src, dst, _ = tx['moves'][min(index, tx['index'])]
        sync((home / src).parent)
        sync((home / dst).parent)
    checkpoint(tx, phase, index)
    while index != (0 if reverse else len(tx['moves'])):
        src, dst, token = tx['moves'][index - 1 if reverse else index]
        if reverse:
            src, dst = dst, src
        src, dst = home / src, home / dst
        require(read_transaction() == tx and verify_position(tx) == index, f'changed transaction at {src}')
        require(snapshot(src) == token and not lexists(dst), f'changed move {src} to {dst}')
        place(src, dst)
        sync(src.parent)
        sync(dst.parent)
        index += -1 if reverse else 1
        checkpoint(tx, phase, index)
    verify_position(tx)
    checkpoint(tx, 'rolled-back' if reverse else 'committed', index)
    print('Rolled back' if reverse else 'Migrated', tx['id'], tx['producer'], tx['mode'])


def migration_gate():
    safe_path(journal)
    tx = read_transaction()
    if lexists(intent):
        require(not tx or tx['phase'] == 'rolled-back', f'conflicting migration intent at {intent}')
        tx = read_transaction(intent)
        require(tx['phase'] == 'forward' and tx.get('index') == 0,
                f'invalid migration intent at {intent}. Preserve all files and recover a verified record before retrying.')
    if action in ('migrate', 'rollback'):
        try:
            migrate(tx)
        except (OSError, ValueError, RuntimeError, shutil.Error, subprocess.CalledProcessError) as error:
            pending = read_transaction(intent) or read_transaction()
            if pending and pending['phase'] in ('forward', 'reverse'):
                command = '--migrate' if pending['phase'] == 'forward' else '--rollback-migration ' + pending['id']
                record = intent if lexists(intent) else journal
                raise ValueError(f'{error}. Recovery required for {pending["phase"]} {pending["id"]} at {record}. '
                                 f'Reconcile paths, then use {pending["source"]}/install.sh {command}') from error
            raise
        return
    if tx and tx['phase'] in ('forward', 'reverse'):
        command = '--migrate' if tx['phase'] == 'forward' else '--rollback-migration ' + tx['id']
        record = intent if lexists(intent) else journal
        message = f'Migration {tx["phase"]} pending {tx["id"]} at {record}. From {tx["source"]} run ./install.sh {command}'
        phase = 'migration-pending'
    else:
        message, personal = legacy_status(home)
        if not message:
            return personal
        phase = 'legacy'
    if not dry_run:
        raise ValueError(message)
    print(json.dumps(dict(state=phase, message=message)))


def main():
    global run
    safe_path(private)
    safe_path(backups)
    fd = os.open(home, os.O_RDONLY)
    try:
        fcntl.flock(fd, (fcntl.LOCK_SH if action == 'status' or dry_run else fcntl.LOCK_EX) | fcntl.LOCK_NB)
    except BlockingIOError:
        raise ValueError(f'another installer is active in {home}')
    retained = migration_gate()
    if retained is None:
        return
    load_state()
    personal_skills = retained.difference(instructions)
    require(personal_skills.isdisjoint(state['owned']), f'conflicting ownership in {receipt} and {home / old_state}')
    if dry_run and state['pending'] is not None:
        print(json.dumps({'state': 'interrupted', 'pendingArgs': state['pending'].get('args')}))
        return
    if state['pending'] is not None:
        pending = state['pending']
        if personal_skills and isinstance(pending, dict) and valid_name(pending.get('name')):
            check_links(personal_skills, [home / pending['name'], private, backups])
        settle(pending) if plugin else finish(pending, resuming=True)
    retained.difference_update(state['owned'])
    if plugin:
        links = [home / name for name in (runtime, guides, canonical) if (home / name).is_symlink()]
        if links and dry_run:
            print(json.dumps({'state': 'linked', 'links': [{'path': str(p), 'target': os.readlink(p), 'exists': p.exists()} for p in links]}))
            return
        require(not links, f'{links and links[0]} is linked to {links and os.readlink(links[0])}; use install.sh in that checkout')
    entries = restore_entries() if action == 'restore' else {}
    legacy_warnings = len(problems)
    names = dict.fromkeys([*sources, *state['owned'], *entries, *sorted(retained)])
    for name in names:
        require(valid_name(name), f'unsafe destination: {name}')
        safe_path(home / name)
    require(len({path_key(name) for name in names}) == len(names), 'overlapping installer destination names')
    require(not lexists(backups) or (not backups.is_symlink() and backups.is_dir()), f'unsafe backup root: {backups}')
    if action == 'install':
        require(not lexists(home / canonical) or owned(canonical), f'{home / canonical} is occupied or edited; retained')
    personal_common = lexists(home / common) and not owned(common)
    protected_routes = {}
    for name in instructions:
        if (home / name).is_symlink() and not owned(name):
            protected_routes[name] = link_route(home / name)
    def dependent(target):
        return next((owner for owner, route in protected_routes.items() if owner != target
                     and route_conflict(route, home / target)), None)
    common_blocked = not lexists(home / common) and dependent(common)
    replacing = '--replace-instructions' in args
    changes = {}
    kept = []
    for name in names:
        path = home / name
        src = sources.get(name)
        exists = lexists(path)
        managed = owned(name)
        record = state['owned'].get(name)
        if name == models and (exists or action != 'install'):
            if exists:
                check_models(path)
                print('preserved model settings', path)
            elif action == 'status':
                conflict(path, 'missing model settings')
            continue
        protected = name in instructions and exists and not managed
        skip_alias = name in aliases and personal_common and not exists
        if action == 'status':
            if not record and (name in instructions or '/skills/' in name):
                print('unmanaged' if exists else 'not installed', path)
                continue
            if managed:
                if path.is_symlink() and not path.exists():
                    conflict(path, 'dangling managed link')
                elif src and not path.is_symlink() and image(path, package=True) != image(src, package=True):
                    conflict(path, 'managed copy differs from checkout')
                else:
                    print('managed link' if path.is_symlink() else 'managed copy', path)
            elif record:
                conflict(path, 'changed or missing managed entry')
            elif protected or skip_alias:
                print('preserved instructions' if protected else 'skipped alias', path)
            elif not exists and (owner := dependent(name) or (name in aliases and common_blocked)):
                print(path, 'skipped to preserve', home / owner)
            elif src and exists and (path.is_symlink() and os.readlink(path) == str(src) or image(path, package=True) == image(src, package=True)):
                print('unverified match', path)
            else:
                conflict(path, 'different or missing')
            continue
        if action == 'restore':
            if name not in entries:
                continue
            saved = backups / args[1] / name
            safe_path(saved)
            digest = entries[name][0]
            require(lexists(saved) and image(saved) == digest, f'missing or altered backup: {saved}')
            if exists and state['restored'].get(name) == [args[1], *identity(path)]:
                print('already restored', path)
                continue
            if exists and not (managed and record[0] == args[1]):
                conflict(path, f'occupied; retained backup {saved}')
                continue
            changes[name] = (saved, False, identity(path) if exists else None)
        elif action == 'uninstall':
            if plugin and name in instructions:
                if exists:
                    print('preserved instructions', path)
                continue
            if name in retained:
                continue
            if managed:
                changes[name] = (None, False, record[1:])
            elif exists or record:
                conflict(path, 'unowned or changed; retained' if exists else 'managed entry already absent')
        elif src:
            if name in retained:
                if not replacing or name not in instructions:
                    if exists:
                        print('preserved personal entry', path)
                        if name not in instructions:
                            kept.append(str(path))
                    continue
                if exists:
                    info = path.lstat()
                    require(info.st_nlink == 1 and (stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode)),
                            f'Inspect unsafe instructions at {path} and back them up separately before replacing.')
            if plugin and name in instructions:
                continue
            if plugin and '/skills/' in name and exists and not managed and not matches_install(path, src, False):
                kept.append(str(path))
                print('kept existing skill', path)
                continue
            if name == canonical and exists:
                require(managed, f'{path} is occupied or edited; retained')
            if (protected or skip_alias) and not replacing:
                print('preserved instructions' if exists else 'skipped alias', path)
                continue
            if record and not managed and exists and not (replacing and name in instructions) and not (plugin and name == runtime):
                conflict(path, 'edited managed entry; retained')
                continue
            link = name in aliases or name != models and '--copy' not in args
            if exists and not (replacing and protected) and matches_install(path, src, link):
                if not managed:
                    print('unverified match', path)
                continue
            before = record[1:] if managed else identity(path) if exists else None
            changes[name] = (src, link, before)

    if action == 'install' and any(c[2] and lexists(backups / run / name) for name, c in changes.items()):
        run = datetime.datetime.now().strftime('%Y%m%d%H%M%S-') + uuid.uuid4().hex   # the resumed run already saved an older version

    # A skipped alias can depend on another skipped alias. Close the protected set before writes.
    while changes:
        before = len(changes)
        for name, route in protected_routes.items():
            if name in changes:
                continue
            for target in list(changes):
                leaves = [home / target]
                if action == 'install' and changes[target][2]:
                    leaves.append(backups / run / target)
                if route_conflict(route, *leaves):
                    del changes[target]
                    message = f'retained to preserve {home / name}'
                    if action == 'install':
                        print(home / target, message)
                    else:
                        conflict(home / target, message)
        if len(changes) == before:
            break
    if changes:
        for name, route in protected_routes.items():
            if name not in changes:
                require(not route_conflict(route, receipt),
                        f'installer storage overlaps personal instructions: {home / name}')
    if action == 'install' and common not in changes and not (home / common).exists():
        for alias in aliases:
            if alias in changes:
                del changes[alias]
                print('skipped alias without common instructions', home / alias)
    if action == 'install':
        owner = dependent(canonical)
        if canonical not in changes and not (owned(canonical) and matches_install(home / canonical, sources[canonical], '--copy' not in args)):
            detail = f'; retained to preserve {home / owner}' if owner else ''
            raise ValueError(f'cannot publish {home / canonical}{detail}')
        require_dependencies(changes, {name: route for name, route in protected_routes.items() if name not in changes})
    if action == 'uninstall' and canonical not in changes and lexists(home / canonical) and (owner := dependent(canonical)):
        for name in dependencies:
            if name in changes:
                del changes[name]
                conflict(home / name, f'{home / canonical} retained to preserve {home / owner}')
    if changes and personal_skills:
        targets = [home / name for name in changes] + [receipt]
        if action == 'install':
            targets.extend(backups / run / name for name, change in changes.items() if change[2])
        check_links(personal_skills, targets)
    if dry_run:
        print(json.dumps({'state': 'ready' if not changes else 'update' if lexists(home / canonical) else 'missing',
                          'changes': [{'path': str(home / n), 'replaces': bool(c[2])} for n, c in changes.items()], 'kept': kept}))
        return
    if action == 'restore' and len(problems) > legacy_warnings:
        return
    if changes and not lexists(receipt):
        if not lexists(private):
            private.mkdir(mode=0o700)
        save()
    if plugin and action == 'uninstall' and runtime in changes and lexists(home / models):
        data = (home / models).read_bytes()
        if data != sources[models].read_bytes():
            backups.mkdir(mode=0o700, exist_ok=True)
            (backups / run).mkdir(mode=0o700)
            saved = backups / run / 'models.conf'
            with saved.open('xb') as stream:
                stream.write(data)
                stream.flush()
                os.fsync(stream.fileno())
            require(saved.read_bytes() == data, f'cannot verify {saved}; nothing was removed')
            print('saved model settings', saved, flush=True)
    if action == 'uninstall':
        # Remove managed aliases before their common target, including on interruption.
        changes = {name: changes[name] for name in dict.fromkeys([canonical, *aliases, *changes]) if name in changes}
    for name, (src, link, before) in changes.items():
        path = home / name
        safe_path(path)
        require((identity(path) if lexists(path) else None) == before, f'changed during preflight: {path}')
        work = Path(tempfile.mkdtemp(dir=private))
        staged = work / 'new'
        installed = None
        if src is not None:
            if link:
                staged.symlink_to(src)
            else:
                copy_entry(src, staged)
                if name == models:
                    check_models(staged)
                    staged.chmod(0o600)
            installed = identity(staged)
            if action == 'restore':
                require(installed[-1] == entries[name][0], f'backup changed during restore: {src}')
        if action == 'install' and before:
            outgoing = backups / run / name
            safe_path(outgoing)
            backups.mkdir(mode=0o700, exist_ok=True)
            if run not in state['backups']:
                (backups / run).mkdir(mode=0o700)
            outgoing.parent.mkdir(parents=True, exist_ok=True)
            print('Backup', run, outgoing, flush=True)
        path.parent.mkdir(parents=True, exist_ok=True)
        require(path.parent.stat().st_dev == work.stat().st_dev, f'cannot stage across filesystems: {path}')
        state['pending'] = dict(args=args, name=name, run=run, work=work.name, before=before,
                                after=installed)
        save()
        finish(state['pending'])
    if action == 'install' and str(home / '.local/bin') not in os.get_exec_path():
        print("Add ~/.local/bin to PATH to use the 'ass3m' command.")
    if action == 'uninstall' and backups.exists():
        print('Backups retained at', backups)


try:
    main()
except (OSError, ValueError, RuntimeError, shutil.Error, subprocess.CalledProcessError) as error:
    sys.exit(f'Installer: {error}')
sys.exit(1 if problems else 0)
PY
