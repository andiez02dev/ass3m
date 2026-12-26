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
args = sys.argv[2:]
usage = 'Usage: install.sh [[--copy] [--replace-instructions] | --copy --plugin [--dry-run] | --status | --uninstall [--plugin [--dry-run]] | --restore <backup-id> | -h | --help]'
if args in (['-h'], ['--help']):
    print(usage)
    sys.exit()
run_pattern = r'[0-9]{14}-[0-9a-f]{32}'
legacy_pattern = r'[0-9]{14}-[A-Za-z0-9]{6}'
if len(args) == 2 and args[0] == '--restore' and re.fullmatch(run_pattern + '|' + legacy_pattern, args[1]):
    action = 'restore'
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
common = '.agents/AGENTS.md'
aliases = ('.claude/CLAUDE.md', '.codex/AGENTS.md')
instructions = (common, *aliases)
runtime = '.orca/mergecraft'
guides = '.agents/mergecraft'
launcher = '.local/bin/mergecraft'
canonical = '.local/bin/ass3m'
sources = {runtime: repo / 'mergecraft', common: repo / 'agents/AGENTS.md',
           guides: repo / 'agents/mergecraft', launcher: repo / 'bin/mergecraft'}
for skill in sorted((repo / 'skills').iterdir()):
    if skill.is_dir():
        for parent in ('.agents/skills', '.claude/skills'):
            sources[parent + '/' + skill.name] = skill
sources.update(dict.fromkeys(aliases, home / common))
sources[canonical] = home / launcher
dependencies = {
    launcher: [('.', os.X_OK)],
    runtime: [('models.conf', os.R_OK), ('layout.sh', os.X_OK), ('track.sh', os.X_OK),
              ('review.sh', os.R_OK), ('ui/server.mjs', os.R_OK)],
    guides: [('lead.md', os.R_OK), ('builder.md', os.R_OK), ('reviewer.md', os.R_OK),
             ('tester.md', os.R_OK), ('e2e/versions.conf', os.R_OK)],
}
private = home / '.mergecraft-install'
receipt = private / 'state.json'
backups = home / '.mergecraft-backups'
run = datetime.datetime.now().strftime('%Y%m%d%H%M%S-') + uuid.uuid4().hex
state = {'version': 3, 'owned': {}, 'backups': {}, 'restored': {}, 'pending': None}
problems = []


def require(condition, message):
    if not condition:
        raise ValueError(message)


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


def valid_name(name):
    return isinstance(name, str) and (name in sources or re.fullmatch(r'\.(?:claude|agents)/skills/[^./][^/]*', name))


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


def valid_record(record):
    if not isinstance(record, list) or len(record) != 4:
        return False
    run_id, dev, inode, digest = record
    return (isinstance(run_id, str) and re.fullmatch(run_pattern, run_id)
            and type(dev) is int and type(inode) is int and isinstance(digest, str) and re.fullmatch('[a-f0-9]{64}', digest))


def load_state():
    if not lexists(private):
        return
    if plugin and private.is_dir() and not private.is_symlink() and all(p.name.startswith('tmp') for p in private.iterdir()):
        return
    require(private.is_dir() and not private.is_symlink() and receipt.is_file() and not receipt.is_symlink(),
            f'unrecognized installer state: {private}')
    data = json.loads(receipt.read_text())
    require(isinstance(data, dict) and data.keys() == state.keys() and data['version'] == state['version']
            and all(isinstance(data[k], dict) for k in ('owned', 'backups', 'restored')), f'unsupported or invalid ownership state; retained {receipt}')
    for name, record in data['owned'].items():
        require(valid_name(name) and valid_record(record), f'invalid ownership entry: {name}')
    for name, record in data['restored'].items():
        require(valid_name(name) and isinstance(record, list) and len(record) == 4 and isinstance(record[0], str)
                and re.fullmatch(run_pattern + '|' + legacy_pattern, record[0]) and valid_record([run, *record[1:]]),
                f'invalid restored entry: {name}')
    for key, entries in data['backups'].items():
        require(re.fullmatch(run_pattern, key) and isinstance(entries, dict), f'invalid backup ID: {key}')
        for name, entry in entries.items():
            require(valid_name(name) and isinstance(entry, list) and len(entry) == 2
                    and isinstance(entry[0], str) and re.fullmatch('[a-f0-9]{64}', entry[0])
                    and (entry[1] is None or valid_record(entry[1])), f'invalid backup entry: {key}/{name}')
    state.update(data)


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
    if plugin and path == home / runtime and config_bytes(path / 'models.conf') is not None:
        return image(path, package=True, without=path / 'models.conf') == image(src, package=True, without=src / 'models.conf')
    return image(path, package=True) == image(src, package=True)


def require_dependencies(changes, protected_routes, resuming=False):
    for name, files in dependencies.items():
        live = home / name
        safe_path(live)
        src = sources[name]
        location = src if name in changes else live
        if name not in changes and not (resuming and owned(name)) and not matches_install(live, src, '--copy' not in args):
            owner = next((home / key for key, route in protected_routes.items() if route_conflict(route, live)), None)
            detail = f'; retained to preserve {owner}' if owner else ''
            raise ValueError(f'{home / canonical} requires {live} in the selected install mode{detail}')
        for relative, mode in files:
            path = location / relative
            require(path.is_file() and os.access(path, mode), f'{home / canonical} requires an accessible {path}')


def same_config(old, new):
    if old.is_symlink() or new.is_symlink():
        return old.is_symlink() and new.is_symlink() and os.readlink(old) == os.readlink(new)
    return config_bytes(old) is not None and config_bytes(old) == config_bytes(new)


def config_bytes(path):
    try:
        if path.is_file():
            return path.read_bytes()
    except OSError:
        pass
    return None


def preserve_runtime():
    live = home / runtime
    if not lexists(live):
        return
    if plugin:
        config = live / 'models.conf'
        require(live.is_dir() and not live.is_symlink(), f'{live} is not a folder; retained')
        require(not lexists(config) or config.is_file() and os.access(config, os.R_OK), f'cannot read model settings in {config}; retained')
        return
    src = sources[runtime]
    link = '--copy' not in args
    if not live.is_symlink():
        require(owned(runtime) if runtime in state['owned'] else matches_install(live, src, link),
                f'{live} is an edited or unverified runtime copy; retained')
    if not matches_install(live, src, link):
        current, candidate = live / 'models.conf', src / 'models.conf'
        message = f'cannot verify matching model settings in {current} and {candidate}; retained {live}'
        prior = config_bytes(current)
        require(prior is not None and prior == config_bytes(candidate), message)


def runtime_config(entry, live):
    # A moved relative link must be interpreted from its original runtime directory.
    if entry != live and entry.is_symlink():
        target = Path(os.readlink(entry))
        if not target.is_absolute():
            return live.parent / target / 'models.conf'
    return entry / 'models.conf'


def restore_entries():
    key = args[1]
    folder = backups / key
    safe_path(folder)
    require(folder.is_dir() and not folder.is_symlink(), f'unknown or unsafe backup: {folder}')
    if key in state['backups']:
        return state['backups'][key]
    require(re.fullmatch(legacy_pattern, key), f'missing backup record for {key}')
    entries = {}
    parents = {parent for name in sources for parent in Path(name).parents}
    def scan(path):
        for child in path.iterdir():
            rel = child.relative_to(folder)
            if str(rel) in sources:
                entries[str(rel)] = [image(child), None]
            elif rel in parents and child.is_dir() and not child.is_symlink():
                scan(child)
            else:
                conflict(child, 'unrecognized legacy backup entry; recover manually')
    scan(folder)
    return entries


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
    replacing_runtime = action == 'install' and name == runtime and before is not None
    outgoing = backups / run / name if action == 'install' and before else work / 'previous'
    for leaf in (path, staged, outgoing):
        safe_path(leaf)
    require(work.is_dir() and not work.is_symlink(), f'missing staging directory: {work}')
    routes = {}
    if resuming or replacing_runtime or (action == 'install' and name == canonical):
        for instruction in instructions:
            safe_path(home / instruction)
            if instruction != name and (home / instruction).is_symlink() and not owned(instruction):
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
    def compare_runtime(prior, replacement):
        if not replacing_runtime:
            return
        old_config = runtime_config(prior, path)
        new_config = runtime_config(replacement, path)
        if plugin and (not lexists(old_config) or same_config(old_config, new_config)):
            return
        old_bytes = config_bytes(old_config)
        if old_bytes is not None and old_bytes == config_bytes(new_config):
            return
        if replacement == path and old_bytes is not None:
            require(identity(path) == after and identity(outgoing) == before, message)
            place(path, staged)
            require(identity(staged) == after and identity(outgoing) == before, message)
            require(config_bytes(old_config) is not None, f'cannot read {old_config}; {message}')
            place(outgoing, path)
        raise ValueError(f'cannot verify matching model settings in {old_config} and {new_config}; '
                         f'inspect {work}, {outgoing} and {receipt}; retry the same invocation once settings agree')

    current = identity(path) if lexists(path) else None
    if before is not None and not lexists(outgoing):
        replacement = identity(staged) if lexists(staged) else None
        require(current == before and replacement == after, message)
        compare_runtime(path, staged)
        place(path, outgoing)
        current = None
    saved = identity(outgoing) if lexists(outgoing) else None
    require(saved == before, message)
    if lexists(staged):
        require(current is None and identity(staged) == after, message)
        compare_runtime(outgoing, staged)
        place(staged, path)
    require((identity(path) if lexists(path) else None) == after, message)
    if replacing_runtime:
        require(identity(outgoing) == before, message)
        compare_runtime(outgoing, path)
    old = state['owned'].pop(name, None)
    if action == 'install' and before:
        prior = old if old and old[1:] == before else None
        state['backups'].setdefault(run, {})[name] = [before[-1], prior]
    if action == 'install' or previous:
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
        if published:
            state['owned'][name] = [key, *after]
        state['restored'].pop(name, None)
    state['pending'] = None
    save()
    for leaf, token in ((staged, after), (work / 'previous', before)):
        if token and lexists(leaf) and identity(leaf) == token:
            shutil.rmtree(leaf) if leaf.is_dir() and not leaf.is_symlink() else leaf.unlink()
    if work.is_dir() and not any(work.iterdir()):
        work.rmdir()


def main():
    global run
    safe_path(private)
    safe_path(backups)
    fd = os.open(home, os.O_RDONLY)
    try:
        fcntl.flock(fd, (fcntl.LOCK_SH if action == 'status' or dry_run else fcntl.LOCK_EX) | fcntl.LOCK_NB)
    except BlockingIOError:
        raise ValueError(f'another installer is active in {home}')
    load_state()
    if dry_run and state['pending'] is not None:
        print(json.dumps({'state': 'interrupted', 'pendingArgs': state['pending'].get('args')}))
        return
    if state['pending'] is not None:
        settle(state['pending']) if plugin else finish(state['pending'], resuming=True)
    if plugin:
        links = [home / name for name in dependencies if (home / name).is_symlink()]
        if links and dry_run:
            print(json.dumps({'state': 'linked', 'links': [{'path': str(p), 'target': os.readlink(p), 'exists': p.exists()} for p in links]}))
            return
        require(not links, f'{links and links[0]} is linked to {links and os.readlink(links[0])}; use install.sh in that checkout')
    entries = restore_entries() if action == 'restore' else {}
    legacy_warnings = len(problems)
    names = dict.fromkeys([*sources, *state['owned'], *entries])
    for name in names:
        require(valid_name(name), f'unsafe destination: {name}')
        safe_path(home / name)
    require(len({path_key(name) for name in names}) == len(names), 'overlapping installer destination names')
    require(not lexists(backups) or (not backups.is_symlink() and backups.is_dir()), f'unsafe backup root: {backups}')
    if action == 'install':
        require(not lexists(home / canonical) or owned(canonical), f'{home / canonical} is occupied or edited; retained')
        preserve_runtime()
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
        protected = name in instructions and exists and not managed
        skip_alias = name in aliases and personal_common and not exists
        if action == 'status':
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
            if plugin and name == runtime and record and exists and not managed and matches_install(path, src, False):
                state['owned'][name] = record = [record[0], *identity(path)]   # only models.conf differs
                managed = True
            if managed:
                changes[name] = (None, False, record[1:])
            elif exists or record:
                conflict(path, 'unowned or changed; retained' if exists else 'managed entry already absent')
        elif src:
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
            link = name in (*aliases, canonical) or '--copy' not in args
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
        if canonical not in changes and not (owned(canonical) and matches_install(home / canonical, home / launcher, True)):
            detail = f'; retained to preserve {home / owner}' if owner else ''
            raise ValueError(f'cannot publish {home / canonical}{detail}')
        require_dependencies(changes, {name: route for name, route in protected_routes.items() if name not in changes})
    if action == 'uninstall' and canonical not in changes and lexists(home / canonical) and (owner := dependent(canonical)):
        for name in dependencies:
            if name in changes:
                del changes[name]
                conflict(home / name, f'{home / canonical} retained to preserve {home / owner}')
    if dry_run:
        print(json.dumps({'state': 'ready' if not changes else 'update' if lexists(home / canonical) else 'missing',
                          'changes': [{'path': str(home / n), 'replaces': bool(c[2])} for n, c in changes.items()], 'kept': kept}))
        return
    if action == 'restore' and len(problems) > legacy_warnings:
        return
    if changes and not private.exists():
        private.mkdir(mode=0o700)
        save()
    if plugin and action == 'uninstall' and runtime in changes:
        config = home / runtime / 'models.conf'
        data = config_bytes(config)
        require(data is not None or not lexists(config), f'cannot read model settings in {config}; nothing was removed')
        if data is not None and data != config_bytes(sources[runtime] / 'models.conf'):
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
        if action == 'install' and name == runtime:
            preserve_runtime()
        work = Path(tempfile.mkdtemp(dir=private))
        staged = work / 'new'
        installed = None
        if src is not None:
            if link:
                staged.symlink_to(src)
            else:
                copy_entry(src, staged)
                if plugin and name == runtime and lexists(path / 'models.conf'):
                    (staged / 'models.conf').unlink()
                    copy_entry(path / 'models.conf', staged / 'models.conf')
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
    pending = state['pending']
    if action == 'install' and isinstance(pending, dict) and pending.get('name') == runtime and pending.get('before'):
        live = home / runtime
        active = 'active runtime could not be verified'
        try:
            safe_path(live)
            if not lexists(live):
                active = 'no runtime is active'
            else:
                fingerprint = identity(live)
                if fingerprint == pending.get('after'):
                    active = 'replacement runtime is active'
                elif fingerprint == pending['before']:
                    active = 'prior runtime is active'
        except (OSError, ValueError, RuntimeError):
            pass
        sys.exit(f'Installer: {error}; {active} at {live}; pending retained in {receipt}; '
                 'retry the same invocation after resolving the reported conflict')
    sys.exit(f'Installer: {error}')
sys.exit(1 if problems else 0)
PY
