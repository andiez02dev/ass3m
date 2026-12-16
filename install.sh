#!/bin/zsh
# Install Mergecraft for Orca, Claude and Codex.
#   ./install.sh           link every target to this repo (edit the repo, changes apply at once)
#   ./install.sh --copy    copy files instead (repo can be moved or deleted afterwards)
#   ./install.sh --status  show where each target points, change nothing
# Replaced files, directories and foreign links go to a unique folder under ~/.mergecraft-backups/ (outside skill
# folders, so agents never load backups as duplicate skills).
set -euo pipefail
usage() { print -r -- "Usage: ${0:t} [--copy | --status | -h | --help]"; }
mode=link
if (( $# )); then
  (( $# == 1 )) || { usage >&2; exit 1; }
  case $1 in
    --copy|--status) mode=$1 ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; exit 1 ;;
  esac
fi
here=${0:A:h}; backup_root="$HOME/.mergecraft-backups"; bk=''

pairs=(
  "$here/mergecraft"              "$HOME/.orca/mergecraft"
  "$here/agents/AGENTS.md"  "$HOME/.agents/AGENTS.md"
  "$here/agents/mergecraft"       "$HOME/.agents/mergecraft"
  "$here/bin/mergecraft"          "$HOME/.local/bin/mergecraft"
)
for s in "$here"/skills/*(/); do
  pairs+=("$s" "$HOME/.agents/skills/${s:t}" "$s" "$HOME/.claude/skills/${s:t}")
done
pairs+=("$HOME/.agents/AGENTS.md" "$HOME/.claude/CLAUDE.md" "$HOME/.agents/AGENTS.md" "$HOME/.codex/AGENTS.md")

if [[ $mode == --status ]]; then
  bad=0
  for src dst in "${pairs[@]}"; do
    if [[ -L $dst && ${dst:A} == ${src:A} ]]; then st="linked"
    elif [[ -e $dst ]] && diff -rq "$src" "$dst" >/dev/null 2>&1; then st="copy (same)"
    elif [[ -e $dst ]]; then st="DIFFERENT"; bad=1
    else st="MISSING"; bad=1; fi
    printf '%-12s %s\n' "$st" "${dst/#$HOME/~}"
  done
  exit $bad
fi

backup() {
  [[ -e $1 || -L $1 ]] || return 0
  if [[ -z $bk ]]; then
    mkdir -p "$backup_root"
    bk=$(mktemp -d "$backup_root/$(date +%Y%m%d%H%M%S)-XXXXXX")
  fi
  local d="$bk/${1#$HOME/}"; mkdir -p "${d:h}"; mv "$1" "$d"
}
for src dst in "${pairs[@]}"; do
  mkdir -p "${dst:h}"
  if [[ -L $dst && -e $dst && ${dst:A} == ${src:A} ]]; then rm -f "$dst"
  else backup "$dst"; fi
  if [[ $mode == --copy && $src == $here/* ]]; then cp -R "$src" "$dst"; else ln -s "$src" "$dst"; fi
done
echo "Installed ($mode). Backups (if any): ${bk:-$backup_root}. Choose Codex/Claude accounts in Orca."
[[ :$PATH: == *:$HOME/.local/bin:* ]] || echo "Add ~/.local/bin to PATH to use the 'mergecraft' command."
