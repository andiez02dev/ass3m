#!/bin/zsh
# Tracker: worktrees, branch state, plan.md presence. Refresh every 15s.
REPO="${1:-$PWD}"
source "${0:A:h}/review.sh"

bold='' dim='' green='' yellow='' cyan='' red='' reset=''
if [[ -t 1 && -z ${NO_COLOR:-} ]]; then
  bold=$'\e[1m' dim=$'\e[2m' green=$'\e[32m' yellow=$'\e[33m'
  cyan=$'\e[36m' red=$'\e[31m' reset=$'\e[0m'
fi

while true; do
  out=$(
    printf '%sMergecraft%s · %s\n' "$bold" "$reset" "$(basename "$REPO")"
    printf '%sUpdated %s%s\n' "$dim" "$(date +%H:%M:%S)" "$reset"
    printf '\n'
    git -C "$REPO" worktree list --porcelain | while IFS= read -r entry; do
      [[ "$entry" == 'worktree '* ]] || continue
      wt=${entry#worktree }
      br=$(git -C "$wt" branch --show-current 2>/dev/null)
      base=$(awk -F': *' '/^Base branch:/{print $2;exit}' "$wt/.flow/plan.md" 2>/dev/null)
      [ -n "$base" ] || base=$(git -C "$wt" symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null | sed 's#^origin/##')
      base=${base:-main}
      ahead=$(git -C "$wt" rev-list --count "origin/$base..HEAD" 2>/dev/null)
      plan=$(awk '/^## /{exit} /^Status:/{sub(/^Status:[ \t]*/, ""); sub(/[ \t\r]+$/, ""); print; exit}' "$wt/.flow/plan.md" 2>/dev/null)
      plan=${plan:-no plan}
      report="$wt/.flow/review.md"
      review=''
      if [[ -f $report && ! -L $report && ! -L $wt/.flow ]]; then
        review=$(awk '/^Verdict:/{sub(/^Verdict:[ \t]*/, ""); sub(/[ \t\r]+$/, ""); print; exit}' "$report" 2>/dev/null)
      fi
      evidence=''
      if [[ "$plan" == review-pass || "$review" == PASS ]]; then
        evidence=$(review_evidence "$wt")
      fi
      tone=$cyan
      case "$plan" in
        review-pass)
          if [[ "$evidence" == pass ]]; then tone=$green
          else plan="review-${evidence:-unverified}"; tone=$yellow; fi ;;
        built) tone=$green ;;
        changes) tone=$red ;;
        'no plan') tone=$dim ;;
      esac
      printf '• %s%s%s' "$bold" "$(basename "$wt")" "$reset"
      if [[ -n "$br" ]]; then
        printf ' · %s%s%s\n' "$cyan" "$br" "$reset"
      else
        printf ' · %sdetached HEAD%s · %s\n' "$yellow" "$reset" "$(git -C "$wt" rev-parse --short HEAD 2>/dev/null)"
      fi
      printf '  %s%s%s' "$tone" "$plan" "$reset"
      if [[ -n "$review" ]]; then
        tone=$yellow
        case "$review" in
          PASS)
            if [[ "$evidence" == pass ]]; then tone=$green
            else review="PASS (${evidence:-unverified})"; fi ;;
          CHANGES) tone=$red ;;
        esac
        printf ' · Review %s%s%s' "$tone" "$review" "$reset"
      fi
      printf ' · %s commits' "${ahead:-unavailable}"
      [[ "$base" != main ]] && printf ' · vs origin/%s' "$base"
      printf '\n\n'
    done
  )
  [[ -t 1 ]] && clear
  print -r -- "$out"
  sleep 15
done
