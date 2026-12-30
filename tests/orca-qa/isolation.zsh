ORCA_VERSION=1.4.324
ORCA_ZIP_HASH=72c3ca861edbde112128a5a7702ac51e7fe55503ac4985c99a82a58391961216
ORCA_TEAM=6CX3WHS9HZ
ORCA_INSTALLED=/Applications/Orca.app/Contents/Resources/bin/orca
LSREGISTER=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister
OLD_COMMIT=d32961980e603f3a66b7ae410559cd780582e5d2
OLD_HASH=4a677001b7cb4ef35695cd94796ce3d4f9b6bd3c2ec31cf3c2558221c2a547a8
APP_RESERVE=25
WINDOW_RESERVE=15
EXIT_RESERVE=5
LOCK_RESERVE=5
CLEANUP_MAX=60

desktop_preflight() {
  [[ $(uname -s) == Darwin && $(uname -m) == arm64 ]] || { qa_error 'requires macOS arm64'; return; }
  local tool
  for tool in git python3 jq lsof launchctl osascript curl ditto codesign lipo shasum; do
    command -v "$tool" >/dev/null || { qa_error "required tool missing: $tool"; return; }
  done
  [[ -x $ORCA_INSTALLED && -x $LSREGISTER ]] || qa_error 'installed Orca CLI or lsregister missing'
}

clock_now() { python3 -c 'import time; print(time.monotonic())'; }
tick() { zselect -t 10 || :; }
# Ends the command at its limit, or as soon as the caller's "abort_file" exists.
bounded() {
  local remaining=$1
  shift
  (( remaining > 0 )) || return 124
  python3 -c 'import os, subprocess, sys, time
end, abort = time.monotonic() + float(sys.argv[1]), sys.argv[2]
child = subprocess.Popen(sys.argv[3:])
code = None
try:
    while code is None:
        left = end - time.monotonic()
        if left <= 0 or abort and os.path.exists(abort):
            sys.exit(124)
        try:
            code = child.wait(min(left, 0.1))
        except subprocess.TimeoutExpired:
            pass
finally:
    if code is None:
        child.kill()
        child.wait()
sys.exit(code if code >= 0 else 128 - code)' "$remaining" "${abort_file:-}" "$@"
}
host_command() {
  if [[ -n ${command_limit:-} ]]; then
    bounded "$(( command_limit - $(clock_now) ))" "$@"
  else
    "$@"
  fi
}

root_identity() { /usr/bin/stat -f '%d:%i:%u:%Lp' "$1"; }
verify_root() {
  [[ $root == /private/tmp/ass3m-qa.?????? && -d $root && ! -L $root && -O $root &&
     ${root:A} == "$root" && $root_id == *":$UID:700" && $(root_identity "$root") == "$root_id" ]]
}
read_root() {
  [[ -f $E/root && ! -L $E/root ]] || return 3
  { IFS= read -r root; IFS= read -r root_id; } < "$E/root"
  verify_root
}
remove_root() {
  verify_root && rm -rf -- "$root" && [[ ! -e $root && ! -L $root ]] || return 3
  record "Absent: $root ($root_id)"
}
make_private_env() {
  mkdir -p -- "$root"/{home,tmp,codex,log} && print -r -- "$ORCA_VERSION" > "$E/orca-version"
}
private_env() {
  local -a environment=(env -i HOME="$root/home" CFFIXED_USER_HOME="$root/home" USER="$USER" LOGNAME="$USER" SHELL=/bin/zsh
    PATH="$root/home/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin" LANG=en_US.UTF-8 TMPDIR="$root/tmp" \
    CODEX_HOME="$root/codex" ORCA_USER_DATA_PATH="$root/profile" XDG_CONFIG_HOME="$root/home/.config" \
    XDG_STATE_HOME="$root/home/.local/state" XDG_CACHE_HOME="$root/home/.cache" XDG_DATA_HOME="$root/home/.local/share" \
    GIT_CONFIG_NOSYSTEM=1 DO_NOT_TRACK=1 ORCA_TELEMETRY_DISABLED=1 ORCA_DISABLE_MACOS_LOGIN_SHELL=1)
  if [[ ${launching:-0} == 1 ]]; then
    # Orca 1.4.324 code: no main window and no Dock icon. The menu bar icon still appears.
    (( ! hidden )) || environment+=(ORCA_BACKGROUND_LAUNCH=1)
    exec "${environment[@]}" "$@"
  elif [[ -n ${command_limit:-} ]]; then
    bounded "$(( command_limit - $(clock_now) ))" "${environment[@]}" "$@"
  else
    "${environment[@]}" "$@"
  fi
}
private_cli() { private_env "$root/Orca.app/Contents/Resources/bin/orca" "$@"; }
bundle_version() { host_command /usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' "$root/Orca.app/Contents/Info.plist"; }
fetch_orca() {
  local url="https://github.com/stablyai/orca/releases/download/v$ORCA_VERSION/Orca-$ORCA_VERSION-arm64-mac.zip"
  private_env /usr/bin/curl -fLsS --max-time 600 -o "$root/orca.zip" "$url" &&
    print -r -- "$ORCA_ZIP_HASH  $root/orca.zip" | shasum -a 256 -c - &&
    ditto -x -k "$root/orca.zip" "$root" &&
    codesign --verify --deep --strict "$root/Orca.app" &&
    codesign -dv "$root/Orca.app" 2>&1 | awk -v team="$ORCA_TEAM" '$0=="TeamIdentifier="team {ok=1} END{exit !ok}' &&
    [[ $(lipo -archs "$root/Orca.app/Contents/MacOS/Orca") == arm64 &&
       $(bundle_version) == "$ORCA_VERSION" &&
       $(private_cli --version) == "$ORCA_VERSION" ]]
}
stopped_status() {
  private_cli status --json | jq -e '
    .ok and .result.app.running == false and .result.app.pid == null and
    .result.runtime.state == "not_running" and .result.runtime.runtimeId == null
  ' > "$E/stopped-$1.json"
}
inspect_package() {
  local folder=$1 hash=$2 version
  version=$(<"$folder/mergecraft/VERSION")
  [[ $version =~ '^[0-9]+\.[0-9]+\.[0-9]+([+-][a-zA-Z0-9.-]+)?$' ]] || return 2
  jq -e --arg v "$version" '.id=="ass3m" and .version==$v' "$folder/orca-plugin.json" >/dev/null &&
    "$4" plugin inspect "$folder" --json > "$3" &&
    jq -e --arg h "$hash" --arg v "$version" '
      .ok and .result.contentHash==$h and .result.plugin.pluginKey=="local.ass3m" and .result.plugin.version==$v
    ' "$3" >/dev/null
}
prepare_packages() {
  local identity=$candidate folder links
  mkdir -- "$root/old" "$root/new" || return
  git archive "$OLD_COMMIT" | tar -xf - -C "$root/old" || return
  if [[ -d $candidate ]]; then
    identity='package only, no commit'
    [[ $root != "$candidate/"* ]] || return 2
    cp -R -P -- "$candidate/." "$root/new" || return
  else
    git archive "$candidate" | tar -xf - -C "$root/new" || return
  fi
  for folder in old new; do
    links=$(find "$root/$folder" ! -type d ! -type f -print) || return
    [[ -z $links ]] || return 2
  done
  inspect_package "$root/old" "$OLD_HASH" "$E/inspect-old.json" private_cli &&
    [[ $(<"$root/old/mergecraft/VERSION") == 0.6.0 ]] &&
    inspect_package "$root/new" "$candidate_hash" "$E/inspect-new.json" private_cli &&
    print -rl -- "$identity" "$(<"$root/new/mergecraft/VERSION")" "$candidate_hash" > "$E/package"
}
seed_hashes() {
  shasum -a 256 "$root/home/.agents/skills/tdd/SKILL.md" "$root/home/.agents/AGENTS.md" \
    "$root/home/.claude/CLAUDE.md" "$root/home/.mergecraft-backups/20200101000000-abcdef/note" "$root/demo-t1/.flow/plan.md"
}
seed_demo() {
  local home="$root/home" tracker="$root/home/.local/state/mergecraft/ASS3M"
  mkdir -p "$home/.agents/skills/tdd" "$home/.claude" "$tracker" "$home/.mergecraft-backups/20200101000000-abcdef" &&
    print 'my own tdd' > "$home/.agents/skills/tdd/SKILL.md" && print 'my rules' > "$home/.agents/AGENTS.md" &&
    print 'my claude rules' > "$home/.claude/CLAUDE.md" &&
    print 'old backup' > "$home/.mergecraft-backups/20200101000000-abcdef/note" &&
    print '*' > "$tracker/.gitignore" && touch "$tracker/ASS3M Tracker" &&
    private_env git init -q --template= -b main "$root/demo" &&
    print '# Storefront checkout demo' > "$root/demo/README.md" && private_env git -C "$root/demo" add README.md &&
    private_env git -C "$root/demo" -c user.name='ASS3M Fixture' -c user.email=fixture@example.invalid commit -qm 'Add synthetic storefront checkout' &&
    private_env git -C "$root/demo" worktree add -qb guest-checkout-demo-t1 "$root/demo-t1" HEAD &&
    mkdir "$root/demo-t1/.flow" || return
  local base
  base=$(private_env git -C "$root/demo" rev-parse HEAD) || return
  cat > "$root/demo-t1/.flow/plan.md" <<PLAN
# Guest checkout demo T1

Status: built
Next: QA Tester — review the synthetic checkout
Ticket: none
Branch: refs/heads/guest-checkout-demo-t1
Base branch: main
Base SHA: $base

## Goal

Check whether a guest can review an invented storefront order.
PLAN
  seed_hashes > "$E/seeds.sha256"
}

# A rejected scan prints the first bad row's structure instead of the rows, never its command.
process_list() {
  local rows format=pid=,ppid=,uid=,lstart=,command= offset=0
  if [[ ${1:-} == state ]]; then format="stat=,$format" offset=1; fi
  rows=$(LC_ALL=C host_command ps -ww -axo "$format") || return 3
  # macOS ps prints UIDs as signed integers, so nobody is -2.
  print -r -- "$rows" | awk -v offset="$offset" '
    function number(value) {return value ~ /^-?[0-9]+$/ ? value : "invalid"}
    NF && !bad {
      pid=$(1+offset)
      if(pid==1) seen=1
      if(pid !~ /^[0-9]+$/) bad="pid"
      else if($(2+offset) !~ /^[0-9]+$/) bad="parent"
      else if($(3+offset) !~ /^-?[0-9]+$/) bad="uid"
      else if(NF<9+offset) bad="fields"
      else if(found[pid]++) bad="duplicate"
      if(bad) {
        state=offset ? $1 : "not-read"; if(state !~ /^[A-Z?][A-Za-z+<>-]*$|^not-read$/) state="invalid"
        start=$(4+offset) " " $(5+offset) " " $(6+offset) " " $(7+offset) " " $(8+offset)
        if(start !~ /^[A-Z][a-z][a-z] [A-Z][a-z][a-z] [0-9]+ [0-9:]+ [0-9]+$/) start="invalid"
        printf "pid=%s parent=%s uid=%s state=%s start=%s check=%s\n", number(pid), number($(2+offset)), number($(3+offset)), state, start, bad
      }
    }
    END {if(!seen && !bad) print "check=pid-1-missing"; exit (!seen||bad!="")}' || return 3
  print -r -- "$rows"
}
# Structure of accepted rows that start with a state column.
row_note() {
  print -r -- "$1" | awk -v check="$2" 'NF {
    printf "pid=%s parent=%s uid=%s state=%s start=%s %s %s %s %s check=%s\n", $2,$3,$4,$1,$5,$6,$7,$8,$9,check
  }'
}
row_for() { print -r -- "$1" | awk -v pid="$2" '$1==pid'; }
row_identity() {
  print -r -- "$1" | awk 'NF { sub(/^[[:space:]]+/,""); printf "%s ",$1; sub(/^[0-9]+[[:space:]]+[0-9]+[[:space:]]+/,""); print }'
}
pid_of() { print -r -- "$1" | awk 'NR==1 {print $1}'; }
tree_rows() {
  print -r -- "$1" | awk -v roots="$2" '
    NF {row[$1]=$0; parent[$1]=$2}
    END {
      n=split(roots, ids, " "); for (i=1;i<=n;i++) if(ids[i]!="") owned[ids[i]]=1
      changed=1; while(changed) {
        changed=0; for (pid in parent) if(!owned[pid] && owned[parent[pid]]) {owned[pid]=1; changed=1}
      }
      for (pid in owned) if(owned[pid] && pid in row) print row[pid]
    }'
}

# 0 exact and signalable, 1 absent, 2 different identity, 3 unreadable or exiting, 4 exited but unreaped,
# 5 same PID, user and start time with another command. Only 0 may be signalled. While a process exits, ps can
# show 5 with a normal state, so callers may wait on 3, 4 and 5 once its shutdown has begun.
# Sets the caller's "observed" to the structure of a row that caused 2, 3, 4 or 5.
process_match() {
  local wanted=$1 pid rows row state remainder current check
  local -a expected_fields actual_fields
  observed=''
  pid=$(pid_of "$wanted")
  [[ $pid == <1-> && -n $wanted ]] || return 3
  rows=$(process_list state) || { observed=$rows; return 3; }
  row=$(print -r -- "$rows" | awk -v pid="$pid" '$2==pid') || return 3
  [[ -n $row ]] || return 1
  read -r state remainder <<< "$row"
  [[ $state =~ '^[IRSTUZ][A-Za-z+<>-]*$' ]] || { observed=$(row_note "$row" state); return 3; }
  current=$(print -r -- "$row" | sed -E 's/^[[:space:]]*[^[:space:]]+[[:space:]]+//' | row_identity_stream) || return 3
  if [[ $state != Z* && $current == "$wanted" ]]; then return 0; fi
  expected_fields=(${=wanted}) actual_fields=(${=current})
  if [[ $actual_fields[2] != $expected_fields[2] ]]; then check=uid
  elif [[ "${(j: :)actual_fields[3,7]}" != "${(j: :)expected_fields[3,7]}" ]]; then check=start
  elif [[ $state == Z* ]]; then check=awaiting-reap
  elif [[ $actual_fields[8] == '('* && $actual_fields[-1] == *')' &&
          "${(j: :)expected_fields[8,-1]}" == *"${${(j: :)actual_fields[8,-1]}[2,-2]}"* ]]; then check=exiting-name
  else check=other-program; fi
  observed=$(row_note "$row" "$check")
  case $check in
    awaiting-reap) return 4 ;;
    exiting-name|other-program) return 5 ;;
  esac
  return 2
}
signal_owned() {
  process_match "$2" || return
  record "signal $1 to $2" && kill "-$1" "$(pid_of "$2")"
}
service_names() {
  local prefix rows
  prefix=$(print -rn -- "$root/profile" | shasum -a 256 | cut -c1-16) && rows=$(host_command launchctl list) || return 3
  print -r -- "$rows" | awk -v p="com.stablyai.orca.terminal.$prefix." '
    NR==1 {if($1!="PID" || $3!="Label") exit 3}
    index($3,p)==1 {print $3}
    END {if(!NR) exit 3}'
}
service_info() {
  local info program
  info=$(host_command launchctl print "gui/$UID/$1") || return 3
  program=$(service_program "$info")
  [[ $program == "$root/profile/daemon-host/"* && ${program:A} == "$program" ]] || return 3
  print -r -- "$info"
}
service_program() { print -r -- "$1" | sed -n 's/^[[:space:]]*program = //p'; }
service_pid() { print -r -- "$1" | awk '$1=="pid" && $2=="=" {print $3}'; }
service_root_identity() {
  local info=$1 rows=$2 pid row program ppid uid day month date time year argv
  pid=$(service_pid "$info")
  [[ -n $pid ]] || return 0
  [[ $pid == <1-> ]] || return 3
  row=$(row_for "$rows" "$pid") || return 3
  [[ -n $row ]] || return 0
  program=$(service_program "$info")
  read -r pid ppid uid day month date time year argv <<< "$row"
  [[ $uid == "$UID" && $program == "$root/profile/daemon-host/"* &&
     $argv == "$program "* && $argv == *" --socket $root/profile/daemon/"* ]] || return 3
  row_identity "$row"
}

listener_list() {
  local fields rc
  fields=$(host_command lsof -nP -iTCP -sTCP:LISTEN -Fpcuftn 2>&1) || {
    rc=$?
    print -ru2 -- "lsof numeric TCP listener snapshot failed (exit $rc)"
    return 3
  }
  print -r -- "$fields" | awk '
    /^p/ {pid=substr($0,2); uid=""}
    /^u/ {uid=substr($0,2)}
    /^f/ {type=""}
    /^t/ {type=substr($0,2)}
    /^n/ {
      if(pid !~ /^[0-9]+$/ || uid !~ /^[0-9]+$/ || type !~ /^IPv[46]$/) bad=1
      else print pid,uid,type,substr($0,2)
      n++
    }
    !/^[pcuftn]/ {bad=1}
    END {exit (bad || !n)}'
}
port_snapshot() {
  local rows listeners
  listeners=$(listener_list) && rows=$(process_list) || return 3
  python3 - "$1" "${2:-}" "${3:-}" "$E/live-${4:-before}.txt" 3< <(print -r -- "$rows") 4< <(print -r -- "$listeners") <<'PY'
import ipaddress
import json
import sys
from pathlib import Path

live, private, baseline, identities = sys.argv[1:]
with open(3) as processes:
    rows = {r[0]: r for line in processes if (r := line.split(maxsplit=8))}
expected = Path(identities).read_text().splitlines()[1].split()
if live not in rows or [live, *" ".join(rows[live][2:]).split()] != expected:
    sys.exit("live Orca identity changed during the listener scan")
owned = set(private.split())
while True:
    children = {p for p, r in rows.items() if r[1] in owned} - owned
    if not children:
        break
    owned.update(children)

def covers(left, right):
    return left[2] == right[2] and (
        left == right or left[1] == "::" or (left[1] == "0.0.0.0" and left[0] == right[0])
    )

live_ports, private_ports, foreign_ports = set(), set(), set()
with open(4) as source:
    listeners = source.readlines()
for line in listeners:
    pid, uid, family, address = line.split()
    if pid not in rows or rows[pid][2] != uid:
        sys.exit("listener ownership changed during scan")
    family = int(family[-1])
    host, port = address.rsplit(":", 1)
    if host == "*":
        host = "0.0.0.0" if family == 4 else "::"
    parsed = ipaddress.ip_address(host.strip("[]"))
    if parsed.version != family or not 0 < int(port) <= 65535:
        sys.exit("ambiguous listener")
    point = (family, str(parsed), int(port))
    if pid == live:
        live_ports.add(point)
    else:
        foreign_ports.add(point)
    if pid in owned:
        if not parsed.is_loopback:
            sys.exit(f"private PID {pid} has a non-loopback listener {point}")
        private_ports.add((pid, *point))
if not live_ports:
    sys.exit("known live Orca listener invisible")
if baseline:
    before = {tuple(p) for p in json.loads(Path(baseline).read_text())["live"]}
    for point in before:
        if any(covers(other, point) or covers(point, other) for other in foreign_ports):
            sys.exit(f"foreign owner of live endpoint {point}")
        if point not in live_ports:
            if not ipaddress.ip_address(point[1]).is_loopback:
                sys.exit(f"live non-loopback endpoint missing {point}")
            print(f"live loopback endpoint absent at scan: {point}", file=sys.stderr)
print(json.dumps(dict(live=sorted(live_ports), private=sorted(private_ports))))
PY
}

real_home() { python3 -c 'import os,pwd; print(pwd.getpwuid(os.getuid()).pw_dir)'; }
live_record() {
  local phase=$1 home main summary row live_pid file baseline=''
  home=$(real_home) && main=$(git rev-parse --path-format=absolute --git-common-dir) || return
  [[ ${main:t} == .git ]] || return 3
  main=${main:h}
  summary=$(env -i HOME="$home" CFFIXED_USER_HOME="$home" PATH=/usr/bin:/bin \
    ORCA_USER_DATA_PATH="$home/Library/Application Support/orca" "$ORCA_INSTALLED" status --json | jq -ce '
      select(.ok and .result.app.running and (.result.app.pid|type)=="number" and
        (.result.runtime.runtimeId|type)=="string") | {pid:.result.app.pid,runtime:.result.runtime.runtimeId}') || return
  live_pid=$(print -r -- "$summary" | jq -er .pid) || return
  row=$(process_list) && row=$(row_for "$row" "$live_pid") || return
  [[ $row == *' /Applications/Orca.app/Contents/MacOS/Orca'* ]] || return 3
  {
    print -r -- "$summary"
    row_identity "$row"
    for file in "$home/.orca/mergecraft/models.conf" "$home/Library/Application Support/orca/plugins/plugins.lock.json"; do
      if [[ -f $file ]]; then shasum -a 256 "$file" || return; else print -r -- "missing $file"; fi
    done
    for file in "$home/.orca/mergecraft" "$home/.local/bin/mergecraft" "$home/.agents/mergecraft" "$home/.local/bin/ass3m"; do
      if [[ -L $file ]]; then readlink "$file" || return; else print -r -- "not a symlink: $file"; fi
    done
    git -C "$main" rev-parse HEAD && git -C "$main" --no-optional-locks status --porcelain || return
    for file in "$home/.mergecraft-backups" "$home/.mergecraft-install"; do
      if [[ -d $file ]]; then ls -1A "$file" || return; else print -r -- "missing $file"; fi
    done
    osascript -l JavaScript -e 'ObjC.import("AppKit"); $.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL($.NSURL.URLWithString("orca://x")).path.js' || return
  } > "$E/live-$phase.txt"
  [[ $phase == before ]] || baseline=$E/live-before.ports
  port_snapshot "$live_pid" "" "$baseline" "$phase" > "$E/live-$phase.ports" 2>> "$E/listeners.log"
}
compare_live() {
  [[ ! -e $E/live-matched ]] || rm -f -- "$E/live-matched" || return 3
  if live_record after && cmp -s "$E/live-before.txt" "$E/live-after.txt"; then
    : > "$E/live-matched"
    print 'Matched scoped live observations.' > "$E/live-comparison"
  else
    print 'Live comparison differed or could not be read.' > "$E/live-comparison"
    return 3
  fi
}
root_processes() {
  print -r -- "$1" | awk -v p="$root/" -v q="${root#/private}/" 'index($0,p) || index($0,q)'
}
stopped_scans() {
  local rows matches services live_pid
  rows=$(process_list state) || { record "Process scan rejected${rows:+ ($rows)}"; return 3; }
  matches=$(root_processes "$rows") && services=$(service_names) || return 3
  [[ -z $matches ]] || { record "private root still in use ($(row_note "$matches" private-root))"; return 3; }
  [[ -z $services ]] || return 3
  live_pid=$(head -n 1 "$E/live-before.txt" | jq -er .pid) || return 3
  port_snapshot "$live_pid" "" "$E/live-before.ports" > "$E/stopped.ports" 2>> "$E/listeners.log"
}
registered_bundles() {
  local dump
  dump=$(host_command "$LSREGISTER" -dump) || return 3
  [[ -n $dump ]] || return 3
  print -r -- "$dump" | awk -v a="$root/" -v b="${root#/private}/" '
    /^[[:space:]]*path:[[:space:]]*/ {
      seen=1
      sub(/^[[:space:]]*path:[[:space:]]*/, ""); sub(/[[:space:]]+\(0x[0-9a-fA-F]+\)[[:space:]]*$/, "")
      if (index($0,a)==1 || index($0,b)==1) print
      else if (index($0,a) || index($0,b)) bad=1
    }
    END {if(!seen || bad) exit 3}' | sort -u
}
clear_registrations() {
  local paths item current
  paths=$(registered_bundles) || return 3
  for item in ${(f)paths}; do
    [[ $item == "${root}/"*.app && ${item:A} == "$item" && -d $item && ! -L $item ]] || return 3
    current=$(registered_bundles) && verify_root || return 3
    print -r -- "$current" | grep -Fxq -- "$item" || return 3
    record "Unregister exact bundle $item" && host_command "$LSREGISTER" -u "$item" || return 3
  done
  paths=$(registered_bundles) && [[ -z $paths ]]
}
never_started_cleanup() { stopped_scans && clear_registrations && stopped_scans && remove_root; }

load_ready() {
  [[ -s $E/app-identity && -s $E/runtime-id && -s $E/deadlines ]] || return 3
  app_identity=$(<"$E/app-identity") runtime_id=$(<"$E/runtime-id")
  { read -r app_deadline; read -r window_deadline; } < "$E/deadlines"
}
action_end() {
  local -F end=$(( app_deadline - APP_RESERVE - LOCK_RESERVE ))
  if [[ ! -e $E/hidden.time ]] && (( window_deadline > 0 && window_deadline - WINDOW_RESERVE - 5*LOCK_RESERVE < end )); then
    end=$(( window_deadline - WINDOW_RESERVE - 5*LOCK_RESERVE ))
  fi
  printf '%.6f\n' "$end"
}
check_runtime() {
  verify_root && process_match "$app_identity" || return 3
  local pid
  pid=$(pid_of "$app_identity")
  private_cli status --json | jq -e --argjson pid "$pid" --arg runtime "$runtime_id" --arg v "$ORCA_VERSION" '
    .ok and .result.app.running and .result.app.pid==$pid and .result.runtime.reachable and
    .result.runtime.state=="ready" and .result.runtime.appVersion==$v and .result.runtime.runtimeId==$runtime
  ' >/dev/null
}
with_action() (
  local kind=$1
  shift
  local app_identity runtime_id action_fd abort_file=$E/isolation-lost
  local -F app_deadline window_deadline command_limit left
  load_ready && state_is ready || return 3
  command_limit=$(action_end) || return
  if [[ -n ${effect_end:-} ]] && (( effect_end < command_limit )); then command_limit=$effect_end; fi
  left=$(( command_limit - $(clock_now) ))
  (( left > 0 )) && lock action "$left" action_fd || return 124
  state_is ready && [[ ! -e $E/stop-request && ! -e $E/isolation-lost ]] || return 3
  if [[ $kind == screen && ( -e $E/hidden.time || ! -e $E/visible.time ) ]]; then return 3; fi
  if ! check_runtime; then
    print 'Private runtime identity or version could not be verified' > "$E/isolation-lost"
    return 3
  fi
  case $kind in
    cli) private_cli "$@" ;;
    screen) screen_cli "$@" ;;
    private) private_env "$@" ;;
  esac
)
screen_cli() {
  local home
  home=$(real_home) || return
  host_command env -i HOME="$home" CFFIXED_USER_HOME="$home" PATH=/usr/bin:/bin "$ORCA_INSTALLED" computer "$1" \
    --app "pid:$(pid_of "$app_identity")" --json "${@:2}"
}
live_gate() {
  local snapshot live_pid runtime row
  snapshot=$(head -n 1 "$E/live-before.txt") && live_pid=$(print -r -- "$snapshot" | jq -er .pid) &&
    runtime=$(print -r -- "$snapshot" | jq -er .runtime) || return 3
  row=$(sed -n '2p' "$E/live-before.txt") && process_match "$row" || return 3
  local home
  home=$(real_home) || return
  local -F live_limit=$(( $(clock_now) + 3 ))
  if [[ -n ${command_limit:-} ]] && (( command_limit < live_limit )); then live_limit=$command_limit; fi
  local -F command_limit=$live_limit
  host_command env -i HOME="$home" CFFIXED_USER_HOME="$home" PATH=/usr/bin:/bin \
    ORCA_USER_DATA_PATH="$home/Library/Application Support/orca" "$ORCA_INSTALLED" status --json |
    jq -e --arg id "$runtime" --argjson pid "$live_pid" '
      .ok and .result.app.running and .result.app.pid==$pid and .result.runtime.runtimeId==$id
    ' >/dev/null
}
port_gate() {
  local live_pid
  live_pid=$(head -n 1 "$E/live-before.txt" | jq -er .pid) || return 3
  live_gate && port_snapshot "$live_pid" "$(pid_of "$app_identity") ${daemon_pid:-}" "$E/live-before.ports" \
    > "$E/ports-$1.json" 2>> "$E/listeners.log"
}
home_proof_failed() {
  print -r -- "$2 exit=$3" > "$E/terminal-home-$1.failure"
  return "$3"
}
home_open_files() {
  local label=$1 job=$2 shell_pid=$3 daemon_pid=$4 rows=$5 wanted=$6 home scope surviving stable app_pid
  home=$(real_home) && app_pid=$(pid_of "$wanted") || { home_proof_failed "$label" open-file-scope 3; return; }
  [[ $app_pid == <1-> && $(row_identity "$(row_for "$rows" "$app_pid")") == "$wanted" ]] ||
    { home_proof_failed "$label" open-file-app-identity 3; return; }
  [[ -n $(row_for "$rows" "$daemon_pid") ]] ||
    { home_proof_failed "$label" open-file-service-identity 3; return; }
  scope=$(tree_rows "$rows" "$app_pid $daemon_pid" | sort -n) || return
  stable="$app_pid $daemon_pid $shell_pid"
  local pids fields scan_summary missing vanished pid info scan_rc parse_rc nul attempt
  for attempt in 1 2; do
    (( $(clock_now) < command_limit )) && [[ ! -e ${abort_file:-} ]] ||
      { home_proof_failed "$label" open-file-deadline-or-abort 3; return; }
    pids=$(print -r -- "$scope" | awk 'NF {printf "%s%s", sep,$1; sep=","}') || return
    [[ $pids =~ '^[1-9][0-9]*(,[1-9][0-9]*)*$' ]] || { home_proof_failed "$label" open-file-scope 3; return; }
    scan_rc=0 parse_rc=0 nul=0
    fields=$(host_command /usr/sbin/lsof -a -p "$pids" -Fpatn 2>&1) || scan_rc=$?
    # BSD awk drops the rest of a line at a NUL. Preserve its control-character class.
    if [[ $fields == *$'\0'* ]]; then nul=1; fields=${fields//$'\0'/$'\001'}; fi
    scan_summary=$(print -r -- "$fields" | awk -v pids="$pids" -v x="$root/profile/" -v y="${root#/private}/profile/" -v h="$home/" -v nul="$nul" '
      function malformed(reason) {if(!bad) bad=reason}
      function descriptor_kind(value) {
        if(value ~ /^[0-9]+$/) return "numeric"
        if(value=="cwd" || value=="rtd") return value
        if(value=="txt" || value=="ltx") return "text"
        if(value=="mem" || value=="mmap") return "mapping"
        return "other"
      }
      function type_label(value,    size, token, lead, trail, suffix) {
        if(value=="") return "missing"
        size=length(value)
        if(size>16) return "redacted-long"
        suffix="@len" size
        if(value ~ /[\/\\\\]/) return "redacted-path" suffix
        if(value ~ /[[:cntrl:]]/) return "redacted-control" suffix
        if(value ~ /^ *[0123456789]+ *$/) {
          token=value
          sub(/^ +/,"",token); lead=size-length(token)
          sub(/ +$/,"",token); trail=size-lead-length(token)
          if(lead || trail) suffix=suffix "@lead" lead "@trail" trail
          return token suffix
        }
        if(value ~ /^[ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_+-]+$/ ||
           value ~ /^\*[0123456789][0123456789][0123456789]$/ ||
           value ~ /^\?\?\?$/ || value=="x.25") return value suffix
        return "redacted-format" suffix
      }
      function note_unnamed(shape) {
        if(!file || noted || !selected[pid]) return
        noted=1
        if(++unnamed<=8) details=details sprintf(" unnamed=%d,%s,%s,%s,%s,%s",
          selected[pid],descriptor,access_issue ? access_issue : modes[access],
          type_issue && type=="" ? rejected_type : type_label(type),
          type_issue ? type_issue : type=="" ? "missing" : "valid",shape)
      }
      BEGIN {
        count=split(pids, requested, ","); for(i=1;i<=count;i++) selected[requested[i]]=i
        prior=tag="start"; after1=after2="end"
        modes[""]="unset"; modes["r"]="read"; modes["w"]="write"; modes["u"]="read-write"; modes[" "]="unknown"
      }
      {
        before=prior; prior=tag
        tag=substr($0,1,1)
        if(tag !~ /^[pfatn]$/) tag=NF ? "other" : "blank"
        if(name_detail && NR==rejected+1) after1=tag
        if(name_detail && NR==rejected+2) after2=tag
      }
      /^p[0-9]+$/ {
        if(file && !name) {note_unnamed("missing"); malformed("missing-file-name")}
        pid=substr($0,2)
        if(!selected[pid]) malformed("unselected-pid")
        else if(seen[pid]++) malformed("duplicate-pid")
        file=name=0; descriptor="none"; type=type_issue=""; next
      }
      /^f./ && !/^fNOFD$/ && pid {
        if(file && !name) {note_unnamed("missing"); malformed("missing-file-name")}
        file=1; name=noted=0; access=access_issue=type=type_issue=""; descriptor=descriptor_kind(substr($0,2)); next
      }
      /^a[rwu ]$/ && file && !name && access=="" {access=substr($0,2); next}
      /^t[[:alnum:]_+-]+$/ && file && !name && access!="" && type=="" {type=substr($0,2); next}
      /^t/ {
        if(file && !name) {
          if(type!="" || type_issue) type_issue="repeated"
          else {
            type_issue=$0 ~ /^t[[:alnum:]_+-]+$/ ? "out-of-order" : "malformed"
            rejected_type=type_label(substr($0,2))
          }
        }
        malformed("type-field-out-of-order-or-repeated"); next
      }
      # Anonymous pipes and XNU network-policy handles have no vnode target.
      /^n$/ && selected[pid] && file && !name && descriptor=="numeric" && access==" " &&
          (type=="PIPE" || type=="NPOLICY") {
        if(type_issue) note_unnamed("empty")
        name=1
        next
      }
      /^n./ && file && !name && access!="" {
        name=1; covered[pid]=1; path=substr($0,2)
        if(index(path,x)==1 || index(path,y)==1) profile=1
        if(index(path,h)==1 && (access=="w" || access=="u")) violation=1
        next
      }
      /^lsof:|^Traceback / {diagnostic=1; next}
      /^p/ {malformed("invalid-pid-field"); next}
      /^fNOFD$/ {malformed("unavailable-descriptors"); next}
      /^f/ {malformed("descriptor-field-out-of-order-or-empty"); next}
      /^a/ {
        if(file && !name) access_issue=$0=="a-" ? "unknown-with-lock" : $0 !~ /^a[rwu ]$/ ? "malformed" : "repeated"
        if($0=="a-") malformed("access-mode-unknown-with-lock")
        else if($0 !~ /^a[rwu ]$/) malformed("invalid-access-mode")
        else malformed("access-field-out-of-order-or-repeated")
        next
      }
      /^n/ {
        if($0=="n" && !name) note_unnamed("empty")
        else if($0!="n") noted=1
        if(!bad) {
          payload=substr($0,2)
          size=length(payload)
          predicate=!file ? "no-descriptor" : name ? "name-already-set" : access=="" ? "no-access" : "empty-name"
          size_class=!size ? "zero" : size<=8 ? "short" : size<=64 ? "medium" : "long"
          shape=!size ? "empty" : payload ~ /^[[:space:]]+$/ ? "whitespace" : substr(payload,1,1)=="/" ? "absolute" : "other"
          type_note=type_label(type)
          name_detail=sprintf(" predicate=%s name-length=%s name-shape=%s control=%s process=%s descriptor=%s access=%s name-set=%d type=%s tags=%s,%s,n",
            predicate,size_class,shape,payload ~ /[[:cntrl:]]/ ? "yes" : "no",
            !pid ? "none" : selected[pid] ? "selected" : "unselected",file ? descriptor : "none",modes[access],name,type_note,before,prior)
          rejected=NR
        }
        if(file && !name && access=="") malformed("name-without-access")
        else malformed("name-field-out-of-order-or-empty")
        next
      }
      NF {malformed("unexpected-field")}
      END {
        if(file && !name) {note_unnamed("missing"); malformed("missing-file-name")}
        for(i=1;i<=count;i++) {
          pid=requested[i]; if(seen[pid] && !covered[pid]) malformed("pid-without-complete-file")
          if(!covered[pid]) {printf "%s%s", sep,pid; sep=","}
        }
        if(violation) exit 4
        if(diagnostic) exit 6
        if(nul) malformed("unexpected-nul")
        if(bad) {
          printf ":%s",bad
          if(name_detail) printf "%s,%s,%s",name_detail,after1,after2
          if(unnamed) printf " unnamed-count=%d unnamed-truncated=%s%s",unnamed,(unnamed>8 ? "yes" : "no"),details
          exit 7
        }
        if(!profile) exit 5
      }') || parse_rc=$?
    missing=${scan_summary%%:*}
    print -r -- "attempt=$attempt lsof=$scan_rc parser=$parse_rc selected=$pids missing=${missing:-none}" >> "$E/terminal-open-files-$label.txt" || return 3
    case $parse_rc in
      4) home_proof_failed "$label" real-home-writable-file 3; return ;;
      6) home_proof_failed "$label" open-file-scan-diagnostic 3; return ;;
      7) home_proof_failed "$label" "open-file-scan-malformed reason=${scan_summary#*:}" 3; return ;;
      5) if (( ! scan_rc )); then home_proof_failed "$label" private-profile-not-open 3; return; fi ;;
    esac
    if (( ! scan_rc && ! parse_rc )); then
      [[ -z $missing ]] || { home_proof_failed "$label" open-file-scan-incomplete 3; return; }
      if (( attempt == 2 )); then
        verify_root && [[ $(service_names) == "$job" ]] && info=$(service_info "$job") &&
          [[ $(service_pid "$info") == "$daemon_pid" ]] && rows=$(process_list) &&
          [[ $(tree_rows "$rows" "$app_pid $daemon_pid" | sort -n) == "$scope" ]] ||
          { home_proof_failed "$label" open-file-retry-scope-changed 3; return; }
        for pid in ${(s:,:)vanished}; do
          [[ -z $(row_for "$rows" "$pid") ]] ||
            { home_proof_failed "$label" open-file-retry-scope-changed 3; return; }
        done
      fi
      (( $(clock_now) < command_limit )) && [[ ! -e ${abort_file:-} ]] ||
        { home_proof_failed "$label" open-file-deadline-or-abort 3; return; }
      return 0
    fi

    # A vanished child can give exit 1 with valid file rows for the rest of the selection.
    if (( attempt != 1 || scan_rc != 1 || parse_rc )) || [[ -z $missing ]]; then
      home_proof_failed "$label" "open-file-scan lsof=$scan_rc" 3; return
    fi
    (( $(clock_now) < command_limit )) && [[ ! -e ${abort_file:-} ]] ||
      { home_proof_failed "$label" open-file-deadline-or-abort 3; return; }
    verify_root && [[ $(service_names) == "$job" ]] && info=$(service_info "$job") &&
      [[ $(service_pid "$info") == "$daemon_pid" ]] && rows=$(process_list) ||
      { home_proof_failed "$label" open-file-retry-identity 3; return; }
    for pid in ${(s:,:)missing}; do
      if [[ " $stable " == *" $pid "* || -n $(row_for "$rows" "$pid") ]]; then
        home_proof_failed "$label" "open-file-uninspected-pid pid=$pid" 3; return
      fi
    done
    surviving=$(print -r -- "$scope" | awk -v absent=",$missing," 'index(absent, "," $1 ",")==0') || return
    scope=$(tree_rows "$rows" "$app_pid $daemon_pid" | sort -n) || return
    [[ $scope == "$surviving" ]] || { home_proof_failed "$label" open-file-retry-scope-changed 3; return; }
    vanished=$missing
  done
}
prove_home() {
  local demo=$1 label=$2 cli=$3 file="$root/tmp/home-$2" job info rows tree shell_pid wanted contents created
  [[ ! -e $file && ! -L $file ]] || { home_proof_failed "$label" proof-path-already-exists 3; return; }
  created=$("$cli" terminal create --worktree "path:$demo" --command "print -r -- \"HOME=\$HOME PID=\$\$\" > $file" --json) ||
    { home_proof_failed "$label" terminal-create-command "$?"; return; }
  print -r -- "$created" | jq -e .ok > "$E/terminal-create-$label.json" ||
    { home_proof_failed "$label" terminal-create-result "$?"; return; }
  local -F until=$(( $(clock_now) + 20 ))
  if [[ -n ${command_limit:-} ]] && (( command_limit < until )); then until=$command_limit; fi
  # Keep readiness fields only. The response can contain terminal output and private command text.
  print -r -- "$created" | jq -c --arg target "$demo" '
    (.result.terminal // .result // {}) | objects |
    {handlePresent: ((.handle | strings | length > 0) // false),
     ptyPresent: (if has("ptyId") then .ptyId != null else null end),
     writable: (if (.writable | type) == "boolean" then .writable else null end),
     connected: (if (.connected | type) == "boolean" then .connected else null end),
     worktreeMatches: (if (.worktreePath | type) == "string" then .worktreePath == $target else null end)}
  ' > "$E/terminal-create-$label-summary.json" 2>/dev/null || :
  until [[ -s $file ]]; do
    [[ ! -e ${abort_file:-} ]] || { home_proof_failed "$label" isolation-aborted 124; return; }
    (( $(clock_now) < until )) || { home_proof_failed "$label" shell-proof-timeout 124; return; }
    tick
  done
  [[ -f $file && ! -L $file ]] || { home_proof_failed "$label" unsafe-shell-proof-file 3; return; }
  contents=$(<"$file") shell_pid=${contents##* PID=}
  [[ $shell_pid == <1-> && $contents == HOME=*' PID='"$shell_pid" ]] ||
    { home_proof_failed "$label" malformed-shell-proof 3; return; }
  [[ $contents == "HOME=$root/home PID=$shell_pid" ]] || { home_proof_failed "$label" shell-home-mismatch 3; return; }
  job=$(service_names) || { home_proof_failed "$label" terminal-service-scan "$?"; return; }
  [[ -n $job && $job != *$'\n'* ]] || { home_proof_failed "$label" terminal-service-not-unique 3; return; }
  info=$(service_info "$job") || { home_proof_failed "$label" private-terminal-service-identity "$?"; return; }
  daemon_pid=$(service_pid "$info")
  [[ $daemon_pid == <1-> && $daemon_pid != "$shell_pid" ]] || { home_proof_failed "$label" terminal-service-pid 3; return; }
  print -r -- "$info" | awk -v h="$root/home" '
    $1=="HOME" && $2=="=>" && $3==h {home=1}
    $1=="ORCA_DISABLE_MACOS_LOGIN_SHELL" && $2=="=>" && $3=="1" {direct=1}
    END {exit !(home&&direct)}' || { home_proof_failed "$label" terminal-service-environment 3; return; }
  rows=$(process_list) && tree=$(tree_rows "$rows" "$daemon_pid") || { home_proof_failed "$label" process-tree-scan "$?"; return; }
  [[ -n $(row_for "$tree" "$shell_pid") ]] || { home_proof_failed "$label" shell-not-under-private-service 3; return; }
  [[ $tree != *'/usr/bin/login'* && $tree != *'orca-tcc-login'* ]] || { home_proof_failed "$label" login-in-private-service-tree 3; return; }
  wanted=$(<"$E/app-identity")
  local -F command_limit=$until
  home_open_files "$label" "$job" "$shell_pid" "$daemon_pid" "$rows" "$wanted" || return
  "$cli" terminal list --json > "$E/terminal-list-$label.json" || { home_proof_failed "$label" terminal-list-command "$?"; return; }
  jq -e '.ok and all(.result.terminals[]; .writable != true or .ptyId != null)' "$E/terminal-list-$label.json" >/dev/null ||
    { home_proof_failed "$label" terminal-list-result "$?"; return; }
  print -r -- "$contents (private service PID $daemon_pid)" > "$E/terminal-home-$label.txt"
}

launch_private() {
  local -a args=("$root/Orca.app/Contents/MacOS/Orca" "--user-data-dir=$root/profile" --use-mock-keychain)
  (( ! hidden )) || args+=(--orca-background-open)
  expected_command="${(j: :)args}"
  ( local launching=1; private_env "${args[@]}" ) > "$root/log/orca.log" 2>&1 &
  launcher=$!
}
# Prints the first on-screen window that belongs to the app PID or to a program inside the root, after asking
# its owner to hide. Prints nothing when the app is gone or the time is up. Fails if the list is unreadable.
window_check() {
  bounded "$(( $2 + 5 ))" osascript -l JavaScript -e '
    ObjC.import("AppKit")
    ObjC.import("CoreGraphics")
    ObjC.bindFunction("proc_pidpath", ["int", ["int", "void *", "unsigned int"]])
    ObjC.bindFunction("kill", ["int", ["int", "int"]])
    function run([root, pid, seconds]) {
      const app = Number(pid), end = Date.now() + Number(seconds) * 1000
      const sleep = time => $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(time))
      const inside = owner => {
        const path = $.NSMutableData.dataWithLength(4096)
        const size = $.proc_pidpath(owner, path.mutableBytes, 4096)
        if (size <= 0) return false
        const text = $.NSString.alloc.initWithDataEncoding(path.subdataWithRange($.NSMakeRange(0, size)), $.NSUTF8StringEncoding)
        return ObjC.unwrap(text).startsWith(root + "/")
      }
      while (true) {
        const list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly, 0)))
        if (!list || !list.length) throw Error("window list unreadable")
        const found = list.find(w => w.kCGWindowOwnerPID === app || inside(w.kCGWindowOwnerPID))
        if (found) {
          const seen = new Date().toISOString(), owner = found.kCGWindowOwnerPID, size = found.kCGWindowBounds
          const target = $.NSRunningApplication.runningApplicationWithProcessIdentifier(owner)
          // macOS cannot hide an accessory app, which is what a background launch is.
          if (!target.isNil() && target.activationPolicy === $.NSApplicationActivationPolicyRegular) {
            target.hide
            for (let i = 0; i < 20 && !target.isHidden; i++) sleep(0.05)
          }
          const hide = !target.isNil() && target.isHidden ? "confirmed" : "unconfirmed"
          return `${seen} pid=${owner} layer=${found.kCGWindowLayer} alpha=${found.kCGWindowAlpha} size=${size.Width}x${size.Height} hide=${hide}`
        }
        if (Date.now() >= end || $.kill(app, 0) !== 0) return ""
        sleep(0.2)
      }
    }' "$root" "$1" "$2"
}
# Background part of a hidden run. After a window or a failed check, isolation-lost ends the run as BLOCKED.
watch_windows() {
  local abort_file='' seen reason=''
  while [[ $sysparams[ppid] == $supervisor_pid ]] && kill -0 "$launcher" 2>/dev/null; do
    seen=$(window_check "$launcher" 10) || { reason='window check failed'; break; }
    [[ -z $seen ]] || { reason="private window $seen"; break; }
  done
  [[ -n $reason || -e $E/stopping.time ]] || reason='app ended by itself'
  [[ -n $reason ]] || { record 'Window check: no private window seen'; return; }
  print -r -- "Hidden run ended: $reason" > "$E/isolation-lost"
  record "Hidden run ended: $reason"
}
find_app() {
  local rows
  rows=$(process_list) || return 3
  print -r -- "$rows" | awk -v launcher="$launcher" -v cmd="$expected_command" -v uid="$UID" '
    ($1==launcher || $2==launcher) && $3==uid {
      row=$0; for(i=0;i<8;i++) sub(/^[[:space:]]*[^[:space:]]+/,"",$0)
      sub(/^[[:space:]]+/,""); if($0==cmd) {print row; n++}
    }
    END {if(n>1) exit 3}' | row_identity_stream
}
row_identity_stream() { awk 'NF {sub(/^[[:space:]]+/,""); printf "%s ",$1; sub(/^[0-9]+[[:space:]]+[0-9]+[[:space:]]+/,""); print}'; }

startup_gate() {
  local -F cutoff command_limit=$(( born + 30 ))
  cutoff=$(action_end) || return 3
  (( command_limit <= cutoff )) || command_limit=$cutoff
  while (( $(clock_now) < command_limit )); do
    app_identity=$(find_app) || return
    [[ -z $app_identity ]] || break
    tick
  done
  [[ -n $app_identity ]] && process_match "$app_identity" || return 3
  print -r -- "$app_identity" > "$E/app-identity" && record "App $app_identity" || return
  local pid live_id
  pid=$(pid_of "$app_identity") && live_id=$(head -n 1 "$E/live-before.txt" | jq -er .runtime) || return
  command_limit=$(( born + 35 ))
  (( command_limit <= cutoff )) || command_limit=$cutoff
  while (( $(clock_now) < command_limit )); do
    private_cli status --json > "$E/runtime.json" || return
    jq -e --arg live "$live_id" '.result.runtime.runtimeId != $live and ._meta.runtimeId != $live' "$E/runtime.json" >/dev/null || return 3
    runtime_id=$(jq -er --argjson pid "$pid" --arg v "$ORCA_VERSION" '
      select(.ok and .result.app.pid==$pid and .result.runtime.reachable and
        .result.runtime.state=="ready" and .result.runtime.appVersion==$v) | .result.runtime.runtimeId | strings | select(length>0)
    ' "$E/runtime.json") && break
    tick
  done
  [[ -n $runtime_id ]] || return 3
  command_limit=$cutoff
  (( $(clock_now) < command_limit )) && check_runtime &&
    private_cli repo add --path "$root/demo" --json | jq -e .ok > "$E/repo-add.json" &&
    prove_home "$root/demo" startup private_cli && port_gate ready && (( $(clock_now) < command_limit )) &&
    print -r -- "$runtime_id" > "$E/runtime-id"
}

hide_private() {
  local action_fd
  local -F command_limit=$(( window_deadline - WINDOW_RESERVE )) left
  (( command_limit <= app_deadline - APP_RESERVE )) || command_limit=$(( app_deadline - APP_RESERVE ))
  left=$(( command_limit - $(clock_now) ))
  (( left > 0 )) && lock action "$left" action_fd || return 3
  local rc=0
  if (( $(clock_now) < command_limit )) && verify_root && process_match "$app_identity"; then
    host_command osascript -l JavaScript -e '
      ObjC.import("AppKit")
      function run([pid, executable]) {
        const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(Number(pid))
        if (ObjC.unwrap(app.executableURL.path) !== executable) throw Error("wrong app")
        app.hide
        for (let i = 0; i < 25 && !app.isHidden; i++) $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.2))
        if (!app.isHidden) throw Error("private window did not hide")
      }' "$(pid_of "$app_identity")" "$root/Orca.app/Contents/MacOS/Orca" || rc=$?
  else
    rc=3
  fi
  (( rc )) || stamp hidden || rc=$?
  unlock "$action_fd"
  return "$rc"
}

stop_app() {
  local -F until=$1 fallback=$(( $1 - EXIT_RESERVE ))
  local state=3 term_sent=0 kill_sent=0 unreaped=0 exiting=0 now observed='' last_observed=''
  while (( $(clock_now) < until )); do
    state=0
    process_match "$app_identity" || state=$?
    [[ -z $observed ]] || last_observed=$observed
    case $state in
      1) stamp app-exit; [[ ! -e $E/visible.time || -e $E/hidden.time ]] || stamp hidden; record 'App exit confirmed'; return ;;
      2) record "App PID identity changed ($observed)"; return 3 ;;
      5)
        (( term_sent )) || { record "App PID identity changed ($observed)"; return 3; }
        (( exiting )) || record "App exit in progress ($observed)"
        exiting=1
        ;;
      4)
        (( unreaped )) || record "App exit awaiting reap ($observed)"
        unreaped=1
        ;;
      0)
        if (( unreaped )); then record 'App PID returned to a live state after exit'; return 3; fi
        now=$(clock_now) || return 3
        if (( now < fallback && ! term_sent )); then
          signal_owned TERM "$app_identity" && term_sent=1
        elif (( now >= fallback && ! kill_sent )); then
          signal_owned KILL "$app_identity" && kill_sent=1
        fi
        ;;
    esac
    tick
  done
  record "limit exceeded: app ownership or exit unverified${last_observed:+ ($last_observed)}"
  return 3
}
service_absent() {
  local names
  names=$(service_names) && ! print -r -- "$names" | grep -Fxq -- "$1"
}
# Runs inside cleanup_started and uses its shutdown snapshot and "until" limit.
stop_services() {
  local job names info pid rows identity result
  names=$(service_names) || return 3
  for job in ${(f)names}; do
    info=$(service_info "$job") || { service_absent "$job" && continue; return 3; }
    pid=$(service_pid "$info")
    if [[ -n $pid ]]; then
      [[ $pid == <1-> ]] || return 3
      identity=$(service_root_identity "$info" "$shutdown_rows") ||
        { observed="pid=$pid check=service-program"; return 3; }
      if [[ -z $identity ]]; then
        rows=$(process_list) || { observed=$rows; return 3; }
        identity=$(service_root_identity "$info" "$rows") ||
          { observed="pid=$pid check=service-program"; return 3; }
      fi
      if [[ -n $identity ]]; then
        result=0
        signal_owned TERM "$identity" || result=$?
        # It can exit by itself after the app. Wait for that, without a signal.
        while [[ $result == [345] ]]; do
          (( $(clock_now) < until )) || return 3
          tick
          result=0
          process_match "$identity" || result=$?
        done
        [[ $result == [01] ]] || return 3
      fi
    fi
    verify_root || return 3
    if service_info "$job" >/dev/null; then
      record "Boot out exact service gui/$UID/$job"
      host_command launchctl bootout "gui/$UID/$job" || service_absent "$job" || return 3
    fi
    # bootout returns before launchd has dropped the job.
    until service_absent "$job"; do
      (( $(clock_now) < until )) || { observed="service still listed"; return 3; }
      tick
    done
  done
}
cleanup_started() {
  local -F deadline=$1 until command_limit=$(( $(clock_now) + LOCK_RESERVE ))
  (( command_limit <= deadline - EXIT_RESERVE )) || command_limit=$(( deadline - EXIT_RESERVE ))
  local shutdown_rows row owned='' pid info job names descendants rc=0 snapshot_ok=0 case_fd observed='' pending
  shutdown_rows=$(process_list) || { rc=3; record "Process scan rejected${shutdown_rows:+ ($shutdown_rows)}"; }
  (( rc )) || names=$(service_names) || rc=3
  local roots='' identity result alive
  if (( ! rc )) && [[ -n $app_identity ]]; then
    pid=$(pid_of "$app_identity")
    row=$(row_for "$shutdown_rows" "$pid") || rc=3
    if [[ -n $row ]]; then
      if [[ $(row_identity "$row") == "$app_identity" ]]; then
        roots=$pid
      else
        rc=3
        record "Shutdown app root identity changed (pid=$pid)"
      fi
    fi
  fi
  if (( ! rc )); then
    for job in ${(f)names}; do
      info=$(service_info "$job") || { rc=3; break; }
      identity=$(service_root_identity "$info" "$shutdown_rows") ||
        { rc=3; record 'Shutdown service root identity changed'; break; }
      [[ -z $identity ]] || roots+=" ${identity%% *}"
    done
    if (( ! rc )); then
      descendants=$(tree_rows "$shutdown_rows" "$roots") && owned=$(row_identity "$descendants") || rc=3
      [[ -z $owned ]] || record "Owned trees at shutdown:\n$owned"
    fi
  fi
  (( rc )) || snapshot_ok=1
  if [[ -n $app_identity ]]; then
    command_limit=$deadline
    stop_app "$deadline" || rc=3
  elif [[ -n $launcher ]]; then
    record 'limit exceeded: exact launch identity was not recovered'
    rc=3
  fi
  until=$(( $(clock_now) + CLEANUP_MAX ))
  command_limit=$until
  observed=''
  if (( snapshot_ok )); then
    stop_services || { rc=3; [[ -z $observed ]] || record "Service process unverified ($observed)"; }
  fi
  (( ! rc )) || return 3
  for identity in ${(f)owned}; do
    result=0
    process_match "$identity" || result=$?
    # signal_owned checks again, so it can also find the process exiting and send nothing.
    (( result )) || signal_owned TERM "$identity" || result=$?
    case $result in
      0|1|3|4|5) ;;
      *) record "Descendant PID identity changed ($observed)"; return 3 ;;
    esac
  done
  while true; do
    alive=0 pending=''
    for identity in ${(f)owned}; do
      result=0
      process_match "$identity" || result=$?
      case $result in
        0|3|4|5) alive=1 pending=${pending:-${observed:-pid=${identity%% *} result=$result}} ;;
        1) ;;
        *) record "Descendant PID identity changed ($observed)"; return 3 ;;
      esac
    done
    (( alive )) || break
    (( $(clock_now) < until )) || { record "limit exceeded: descendant exit unverified ($pending)"; return 3; }
    tick
  done
  local -F left=$(( until - $(clock_now) ))
  (( left > 0 )) && lock case "$left" case_fd || return 3
  [[ $(bundle_version) == "$ORCA_VERSION" ]] && stopped_scans && clear_registrations && stopped_scans && remove_root
  rc=$?
  unlock "$case_fd"
  return "$rc"
}

supervisor_exit() {
  local first=$1 action_fd
  trap '' INT TERM HUP
  abort_file=''
  local -F now=$(clock_now) deadline left
  deadline=$(( now + APP_RESERVE ))
  if (( app_deadline > 0 && app_deadline < deadline )); then deadline=$app_deadline; fi
  if [[ ! -e $E/hidden.time ]] && (( window_deadline > 0 && window_deadline < deadline )); then deadline=$window_deadline; fi
  left=$(( deadline - EXIT_RESERVE - now ))
  (( left <= LOCK_RESERVE )) || left=$LOCK_RESERVE
  if (( app_deadline > 0 && app_deadline - APP_RESERVE - now < left )); then left=$(( app_deadline - APP_RESERVE - now )); fi
  if [[ ! -e $E/hidden.time ]] && (( window_deadline > 0 && window_deadline - WINDOW_RESERVE - now < left )); then
    left=$(( window_deadline - WINDOW_RESERVE - now ))
  fi
  (( left >= 0 )) || left=0
  lock action "$left" action_fd || :
  write_state stopping
  [[ -z $action_fd ]] || unlock "$action_fd"
  stamp stopping
  if [[ -n $launcher && -z $app_identity ]]; then
    local -F command_limit=$(( deadline - EXIT_RESERVE ))
    app_identity=$(find_app) || :
  fi
  local cleanup_rc=0
  if ! verify_root; then
    cleanup_rc=3
  elif [[ -n $launcher ]]; then
    cleanup_started "$deadline" || cleanup_rc=$?
  else
    never_started_cleanup || cleanup_rc=$?
  fi
  if [[ -n $watcher ]]; then
    # The check ends with the app. After an unresolved cleanup it ends with this supervisor.
    (( cleanup_rc )) || repeat 60; do kill -0 "$watcher" 2>/dev/null || break; tick; done
    [[ ! -e $E/isolation-lost ]] || (( first )) || first=3
  fi
  if (( ! cleanup_rc )); then
    stamp cleaned && write_state clean
  else
    record "Unresolved cleanup: $root"
    write_state unresolved
    (( first )) || first=3
  fi
  print -r -- "$first" > "$E/supervisor-exit"
  exit "$first"
}
start_run() (
  local owner_fd app_identity='' runtime_id='' launcher='' watcher='' abort_file='' expected_command='' daemon_pid='' supervisor_pid=$sysparams[pid]
  local -F born=0 app_deadline=0 window_deadline=0 now
  lock owner 0 owner_fd && state_is prepared && read_root || return 3
  checkout_matches || return 3
  local rows
  rows=$(process_list) && row_identity "$(row_for "$rows" "$supervisor_pid")" > "$E/supervisor" && [[ -s $E/supervisor ]] || return 3
  print -r -- "$approval" > "$E/approval" && write_state starting || return
  trap 'supervisor_exit $?' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM HUP
  [[ $(bundle_version) == "$ORCA_VERSION" ]] && stopped_status before-start && stopped_scans && live_gate || return 3
  if (( hidden )); then
    local seen
    seen=$(window_check 0 0) && [[ -z $seen ]] || { record 'Window check unavailable, app not started'; return 3; }
    abort_file=$E/isolation-lost
  fi
  stamp launch || return
  born=$(clock_now) || return
  app_deadline=$(( born + total_max ))
  if (( ! hidden )); then
    window_deadline=$(( born + visible_max ))
    stamp visible || return
  fi
  print -rl -- "$app_deadline" "$window_deadline" > "$E/deadlines" || return
  launch_private || return
  if (( hidden )); then
    watch_windows < /dev/null > /dev/null 2>&1 &
    watcher=$!
  fi
  record "Private launcher PID $launcher"
  local rc=0
  startup_gate || rc=$?
  if (( rc )); then
    [[ ! -e $E/isolation-lost ]] || return 3
    print 'Startup isolation could not be verified' > "$E/isolation-lost"
    return "$rc"
  fi
  write_state ready || return
  while [[ ! -e $E/stop-request && ! -e $E/isolation-lost ]]; do
    now=$(clock_now) || return
    (( now < app_deadline - APP_RESERVE )) || return 124
    if (( ! hidden && now >= window_deadline - WINDOW_RESERVE - 4*LOCK_RESERVE )) && [[ ! -e $E/hidden.time ]]; then
      hide_private || return 125
      continue
    fi
    tick
  done
  [[ ! -e $E/isolation-lost ]] || return 3
  local -F command_limit=$(action_end)
  (( $(clock_now) < command_limit )) && port_gate stop ||
    { print 'Pre-stop listener comparison failed or exceeded action cutoff' > "$E/isolation-lost"; return 3; }
)

stop_run() {
  local -F until=$(( $(clock_now) + 1600 ))
  if state_is ready || state_is starting || state_is stopping; then
    [[ -s $E/supervisor ]] && process_match "$(<"$E/supervisor")" || return 3
    : > "$E/stop-request" || return
    until state_is clean || state_is unresolved; do
      (( $(clock_now) < until )) || return 124
      tick
    done
  fi
  state_is clean && checkout_matches && compare_live
}
discard_refused() {
  print -ru2 -- "orca-qa: discard refused: $*${observed:+ ($observed)}"
  return 3
}
discard_run() (
  local owner_fd case_fd observed='' mark_prefix=''
  lock owner 0 owner_fd || { discard_refused 'cannot acquire owner lock'; return; }
  lock case 0 case_fd || { discard_refused 'cannot acquire case lock'; return; }
  read_root || { discard_refused 'private root identity could not be verified'; return; }
  if [[ -f $E/launch.time ]]; then
    [[ -s $E/supervisor && -s $E/app-identity && -s $E/approval ]] || {
      discard_refused 'required launch evidence is missing (supervisor, app-identity or approval)'; return
    }
    local rc=0 app_identity=$(<"$E/app-identity") launcher=''
    process_match "$(<"$E/supervisor")" || rc=$?
    case $rc in
      1) ;;
      0) discard_refused 'recorded supervisor is still active'; return ;;
      2|5) discard_refused 'recorded supervisor PID identity changed'; return ;;
      4) discard_refused 'recorded supervisor exit is awaiting reap'; return ;;
      *) discard_refused 'cannot verify supervisor absence from a complete process scan'; return ;;
    esac
    # The original run's marks stay as they are; recovery time is separate.
    mark_prefix=recovery-
    stamp stopping && write_state stopping && unlock "$case_fd" && cleanup_started "$(( $(clock_now) + APP_RESERVE ))" || { write_state unresolved; return 3; }
  else
    if [[ -x $root/Orca.app/Contents/Resources/bin/orca ]] && state_is prepared; then
      stopped_status before-discard || { write_state unresolved; return 3; }
    fi
    never_started_cleanup || { write_state unresolved; return 3; }
  fi
  stamp cleaned && write_state clean && compare_live
)
