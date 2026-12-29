#!/bin/zsh
# Usage: layout.sh [worktree-path] [tab-title]
set -euo pipefail
# The installed alias can still point to the v3 launcher before cutover.
if [[ -e $HOME/.local/bin/mergecraft || -L $HOME/.local/bin/mergecraft ||
      -e $HOME/.orca/mergecraft || -L $HOME/.orca/mergecraft ||
      -e $HOME/.agents/mergecraft || -L $HOME/.agents/mergecraft ]]; then
  print -u2 -- 'Legacy install. Check ./install.sh --status and finish the terminal migration with --migrate before opening a layout.'
  exit 1
fi
WT="${1:-$PWD}"; WT="${WT:A}"
# A flow lives in its own linked worktree, so its .flow/ goes when the worktree is removed; in a
# main checkout (git dir = common dir) it would stay and make every later session there look like a
# ASS3M task. A target outside git keeps working as before.
if GD=$(git -C "$WT" rev-parse --absolute-git-dir 2>/dev/null) \
   && [[ $GD == $(git -C "$WT" rev-parse --path-format=absolute --git-common-dir) ]]; then
  print -u2 -- "ass3m: $WT is a repo's main checkout, not a task worktree; a flow opens only in its own linked worktree.
  New task:      ass3m new <name>
  Existing task: ass3m open <worktree>   (ass3m ls lists them)"
  exit 1
fi
TITLE="${2:-ASS3M · $(basename "$WT")}"
FLOW="$HOME/.orca/ass3m/runtime"
# Agents come from ASS3M_<ROLE>, the target worktree's git config (ass3m.<role>), else models.conf.
LEAD_CMD=$(cd -- "$WT" && "$HOME/.local/bin/ass3m" model lead)
BUILDER_CMD=$(cd -- "$WT" && "$HOME/.local/bin/ass3m" model builder)
BUILDER_START=$BUILDER_CMD
BUILDER_BIN="${XDG_CONFIG_HOME:-$HOME/.config}/ass3m/builder-bin"
if [[ $BUILDER_CMD == 'codex '* && -x $BUILDER_BIN/node ]]; then
  # Orca supplies the account's CODEX_HOME in the new pane, which can differ from this shell.
  profile='"${CODEX_HOME:-$HOME/.codex}/ass3m-builder.config.toml"'
  BUILDER_START="if [ -f $profile ]; then PATH=${(q)BUILDER_BIN}:\"\$PATH\" $BUILDER_CMD -p ass3m-builder; else $BUILDER_CMD; fi"
fi
GUIDE="$HOME/.agents/ass3m/lead.md"
# A Claude Lead loads its role file as the system prompt; Codex and Antigravity Leads get a first prompt to read it.
BOOTSTRAP="Read $GUIDE before anything else and follow that Lead role guide. No task is assigned yet. Do not dispatch workers or modify files. Wait for the next request."
case $LEAD_CMD in
  'claude '*) LEAD_START="$LEAD_CMD --append-system-prompt-file ${(q)GUIDE}" ;;
  'codex '*)  LEAD_START="$LEAD_CMD ${(q)BOOTSTRAP}" ;;
  'agy '*)    LEAD_START="$LEAD_CMD --prompt-interactive ${(q)BOOTSTRAP}" ;;
  *) print -u2 -- "layout.sh: no way to start a Lead on '${${(z)LEAD_CMD}[1]}' (claude, codex, or antigravity)"; exit 1 ;;
esac
# .flow/ holds private notes: keep it out of git through the repo's shared exclude file (the
# common dir's info/exclude, also from linked worktrees), never through the repo's .gitignore.
if EX=$(git -C "$WT" rev-parse --path-format=absolute --git-path info/exclude 2>/dev/null) \
   && ! git -C "$WT" check-ignore -q .flow/plan.md && ! grep -qxF /.flow/ "$EX" 2>/dev/null; then
  mkdir -p "${EX:h}"
  [[ -s $EX && -n $(tail -c 1 "$EX") ]] && print >> "$EX"   # no trailing newline: start a new line
  print -r -- /.flow/ >> "$EX"
fi
h() { python3 -c 'import json, sys
try:
    d = json.load(sys.stdin)
    if not isinstance(d, dict) or d.get("ok") is False: raise ValueError("Orca refused the command")
    def handles(v):
        if isinstance(v, dict):
            for k, x in v.items():
                if k == "handle" and isinstance(x, str) and x.strip(): yield x
                else: yield from handles(x)
        elif isinstance(v, list):
            for x in v: yield from handles(x)
    found = set(handles(d))
    if len(found) != 1: raise ValueError("Expected one Orca terminal handle")
    print(found.pop())
except (ValueError, TypeError) as e:
    sys.exit(str(e))'; }
LEAD=$(orca terminal create --worktree "path:$WT" --title "$TITLE" \
  --command "$LEAD_START" --json | h)
orca terminal set-pane-title --terminal "$LEAD" --title "lead · $LEAD_CMD" >/dev/null
B1=$(orca terminal split --terminal "$LEAD" --direction vertical \
  --command "$BUILDER_START" --json | h)
# A running or idle Tracker plugin takes the place of the terminal tracker. A failed probe keeps it.
TR=''
if orca plugin list --environment local --json 2>/dev/null | python3 -c '
import json, sys
try:
    reply = json.load(sys.stdin)
    rows = reply["result"]["plugins"]
    matches = [p for p in rows if p["pluginKey"].endswith(".ass3m") or p["pluginKey"] == "local.mergecraft-tracker"]
    p, = matches
    active = (reply.get("ok") is True and not reply["result"].get("truncated")
              and all(row["pluginKey"] for row in rows)
              and p["pluginKey"] in ("local.ass3m", "andiez02dev.ass3m")
              and p.get("status") in ("running", "idle") and p.get("needsReconsent") is False
              and p.get("enabled") is not False and not p.get("disabled") and not p.get("stale"))
except (AttributeError, KeyError, TypeError, ValueError):
    active = False
sys.exit(0 if active else 1)'; then
  # The plugin can show a newly opened worktree even before its first plan is written.
  if root=$(git -C "$WT" rev-parse --show-toplevel 2>/dev/null); then
    mkdir -p "$root/.flow"
  fi
else
  TR=$(orca terminal split --terminal "$LEAD" --direction horizontal \
    --command "${(q)FLOW}/track.sh ${(q)WT}" --json | h)
fi
orca terminal set-pane-title --terminal "$B1" --title "builder · ${${(z)BUILDER_CMD}[1]} (main)" >/dev/null
[[ -z $TR ]] || orca terminal set-pane-title --terminal "$TR" --title tracker >/dev/null
print -r -- "lead=$LEAD builder=$B1 tracker=${TR:-plugin}"
