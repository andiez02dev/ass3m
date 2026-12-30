#!/bin/zsh -f
# The report and ownership records stay in the worktree after private data is removed.
QA_DIR=${${(%):-%N}:A:h}
source "$QA_DIR/isolation.zsh"
source "$QA_DIR/upgrade.zsh"

qa_error() { print -ru2 -- "orca-qa: $*"; return 2; }
state_is() { [[ -f $E/state && $(<"$E/state") == "$1" ]]; }
write_state() {
  print -r -- "$1" > "$E/state.$$" && mv -f -- "$E/state.$$" "$E/state"
}
record() { print -r -- "$(date -u +%FT%TZ) $*" >> "$E/cleanup.txt"; }
lock() {
  [[ -f $E/$1.lock && ! -L $E/$1.lock && -O $E/$1.lock ]] &&
    zsystem flock -t "$2" -i 0.05 -f "$3" "$E/$1.lock"
}
unlock() { zsystem flock -u "$1"; }
stamp() { date +%s > "$E/${mark_prefix:-}$1.time"; }
checkout_matches() {
  local current changes
  [[ -s $E/runner-sha ]] && current=$(git rev-parse HEAD) &&
    changes=$(git --no-optional-locks status --porcelain=v1 --untracked-files=all) || return 3
  [[ $current == $(<"$E/runner-sha") && -z $changes ]] || qa_error 'runner checkout changed since prepare'
}

report_run() {
  local selected=0 result=PASS name verdict reason field evidence
  print -r -- "Tested SHA: $(cat "$E/runner-sha" 2>/dev/null || print unknown)"
  local -a rows
  for name in isolation setup upgrade data efforts rollback; do
    verdict=NOT_SELECTED reason=''
    if [[ -f $E/selection ]] && grep -Fxq "$name" "$E/selection"; then
      (( selected++ ))
      if [[ -s $E/$name.result ]]; then
        { IFS= read -r verdict; IFS= read -r reason; } < "$E/$name.result"
      else
        verdict=BLOCKED reason='case unfinished'
      fi
      if [[ $verdict == FAIL ]]; then
        result=FAIL
      elif [[ $result != FAIL && ( $verdict != PASS || ! -s $E/$name.evidence ) ]]; then
        result=BLOCKED
        [[ $verdict != PASS ]] || { verdict=BLOCKED; reason='missing case evidence'; }
      fi
    fi
    evidence=''
    if [[ -s $E/$name.evidence ]]; then
      printf -v evidence '`%s`' "$E/$name.evidence"
    fi
    rows+=("| $name | $verdict | $reason | $evidence |")
  done
  if [[ $result != FAIL ]] && { (( ! selected )) || ! state_is clean ||
     [[ ! -f $E/live-matched || -e $E/isolation-lost ]] ||
     [[ -f $E/supervisor-exit && $(<"$E/supervisor-exit") != 0 ]]; }; then
    result=BLOCKED
  fi
  print -r -- "Result: $result"
  print '\n## Orca upgrade evidence'
  for field in package orca-version approval isolation-lost supervisor-exit cleanup.txt live-comparison; do
    [[ ! -s $E/$field ]] || { print -r -- "$field"; cat "$E/$field"; }
  done
  print -rl -- '| Case | Result | Reason | Evidence |' '| --- | --- | --- | --- |'
  printf '%s\n' "${rows[@]}"
  python3 - "$E" <<'PY'
from pathlib import Path
import sys
import time

evidence = Path(sys.argv[1])
for label, start, end in (
    ("Preparation", "prepare", "prepared"), ("Approval wait", "approval-requested", "approval-granted"),
    ("App", "launch", "app-exit"), ("Window", "visible", "hidden"),
    ("Cleanup", "stopping", "cleaned"), ("Recovery cleanup", "recovery-stopping", "recovery-cleaned"),
    ("Total (AND-38: 802 s)", "handoff", "report-sent"),
):
    a, b = (evidence / (name + ".time") for name in (start, end))
    if a.is_file() and b.is_file():
        print(f"{label}: {int(b.read_text()) - int(a.read_text())} s")
    elif start == "handoff" and a.is_file():
        print(f"{label}: {int(time.time()) - int(a.read_text())} s elapsed so far")
    elif a.is_file():
        print(f"{label}: unavailable, end not recorded")
for image in sorted(evidence.glob("*.png")):
    print(f"Inspect image: {image}")
PY
}

mark_run() {
  local mark=$1
  [[ $mark == (approval-requested|approval-granted|handoff|report-sent) && $2 == --at && -n $3 ]] ||
    { qa_error 'expected mark and --at ISO time'; return; }
  local value=$3 note=''
  shift 3
  if (( $# )); then
    [[ $# == 2 && $1 == --note && $2 =~ '^[a-zA-Z0-9._:-]+$' ]] || { qa_error 'invalid mark note'; return; }
    note=$2
  fi
  local epoch
  epoch=$(python3 -c 'from datetime import datetime
import sys
value = datetime.fromisoformat(sys.argv[1].replace("Z", "+00:00"))
if value.tzinfo is None:
    raise SystemExit("an ISO timestamp with timezone is required")
print(int(value.timestamp()))' "$value") || return
  ( setopt noclobber; print -r -- "$epoch" > "$E/$mark.time" ) || return
  [[ -z $note ]] || print -r -- "$note" > "$E/$mark.note"
}

prepare_run() (
  local runner_sha
  runner_sha=$(git rev-parse HEAD) || return
  local changes
  changes=$(git --no-optional-locks status --porcelain=v1 --untracked-files=all) || return
  [[ -z $changes ]] || { qa_error 'prepare requires a clean checkout'; return; }
  mkdir -- "$E" || { qa_error "run ID already acquired or unavailable: $run_id"; return; }
  print -r -- "acquired $run_id"
  : > "$E/owner.lock"
  : > "$E/case.lock"
  : > "$E/action.lock"
  local owner_fd
  lock owner 0 owner_fd || return 3
  trap 'prepare_exit $?' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM HUP
  write_state preparing || return
  stamp prepare || return
  print -r -- "$runner_sha" > "$E/runner-sha" || return
  live_record before || return
  record "Intent: create a fresh private root, uid $UID, no app start" || return
  root=$(mktemp -d /private/tmp/ass3m-qa.XXXXXX) || return
  root_id=$(root_identity "$root") || return
  print -rl -- "$root" "$root_id" > "$E/root" || return
  record "Created $root ($root_id)" || return
  make_private_env || return
  fetch_orca || return
  stopped_status before || return
  prepare_packages || return
  seed_demo || return
  stopped_status prepared && stopped_scans || return
  stamp prepared && write_state prepared
)

prepare_exit() {
  local first=$1
  (( first )) || return 0
  trap '' INT TERM HUP
  if [[ -z $root ]] || { verify_root && never_started_cleanup; }; then
    write_state clean
  else
    record "Unresolved preparation cleanup: $root"
    write_state unresolved
  fi
  exit "$first"
}

qa_main() {
  emulate -L zsh
  setopt pipe_fail extended_glob
  unsetopt bg_nice
  umask 077
  zmodload zsh/system zsh/zselect || return
  local operation=${1:-} run_id=${2:-} E worktree
  [[ $run_id =~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$' ]] || { qa_error 'invalid or missing run ID'; return; }
  shift 2
  local root='' root_id='' candidate='' candidate_hash='' approval=''
  local -i hidden=0 visible_max=600 total_max=1500
  case $operation in
    prepare)
      [[ $# == 4 && $1 == --candidate && $3 == --hash && $4 =~ '^[0-9a-f]{64}$' ]] ||
        { qa_error 'expected --candidate SHA-or-folder --hash contentHash'; return; }
      candidate=$2 candidate_hash=$4
      if [[ -d $candidate ]]; then
        [[ ! -L $candidate ]] || { qa_error 'candidate directory is a symlink'; return; }
        candidate=${candidate:A}
        local links
        links=$(find "$candidate" ! -type d ! -type f -print) || return
        [[ -z $links ]] || { qa_error 'candidate must contain only regular files and directories'; return; }
      else
        [[ $candidate =~ '^([0-9a-f]{40}|[0-9a-f]{64})$' ]] || { qa_error 'candidate must be a full commit SHA or a directory'; return; }
        [[ $(git rev-parse --verify "$candidate^{commit}" 2>/dev/null) == "$candidate" ]] ||
          { qa_error 'candidate is not a full commit in this checkout'; return; }
      fi
      ;;
    start)
      [[ $# -ge 2 && $1 == --approval && $2 =~ '^[a-zA-Z0-9._:-]+$' ]] ||
        { qa_error 'start requires an owner decision reference in --approval'; return; }
      approval=$2
      shift 2
      while (( $# )); do
        case $1 in
          --hidden) hidden=1; shift ;;
          --visible-max|--total-max)
            [[ ${2:-} =~ '^[1-9][0-9]{0,3}$' ]] || { qa_error "invalid $1"; return; }
            if [[ $1 == --visible-max ]]; then visible_max=$2; else total_max=$2; fi
            shift 2 ;;
          *) qa_error "unknown start argument: $1"; return ;;
        esac
      done
      (( visible_max > WINDOW_RESERVE + 5 * LOCK_RESERVE && visible_max <= 600 &&
         total_max > APP_RESERVE + LOCK_RESERVE && total_max <= 1500 )) ||
        { qa_error 'time limits exceed defaults or leave no shutdown reserve'; return; }
      ;;
    mark|run) ;;
    discard|stop|report) (( ! $# )) || { qa_error 'unexpected argument'; return; } ;;
    *) qa_error 'expected prepare, mark, start, run, stop, discard, or report'; return ;;
  esac
  if [[ $operation == (prepare|start|run|stop|discard) ]]; then desktop_preflight || return; fi
  worktree=$(git rev-parse --show-toplevel) || return
  E=$worktree
  local component
  for component in .flow test evidence "$run_id"; do
    E="$E/$component"
    [[ ! -L $E ]] || { qa_error "symlink in evidence path: $E"; return; }
    if [[ $component != "$run_id" && $operation == prepare ]]; then mkdir -p -- "$E" || return; fi
  done
  if [[ $operation == prepare ]]; then prepare_run; return; fi
  [[ -d $E && -O $E && -f $E/owner.lock && ! -L $E/owner.lock ]] || { qa_error 'no acquired run'; return; }
  case $operation in
    report) report_run ;;
    mark) mark_run "$@" ;;
    start) start_run ;;
    run) run_cases "$@" ;;
    stop) stop_run ;;
    discard) discard_run ;;
  esac
}

if [[ $ZSH_EVAL_CONTEXT == toplevel ]]; then
  qa_main "$@"
fi
