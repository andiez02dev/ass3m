WAIT_MAX=60
TASK_NAME='Guest checkout demo T1'
TASK_HEADING='heading Task · guest-checkout-demo-t1'
KEY=local.ass3m

case_result() {
  print -rl -- "$2" "$3" > "$E/$1.result"
}
qa_cli() { with_action cli "$@"; }
qa_screen() { with_action screen "$@" --window-id "$window_id"; }
assert_ok() { jq -e '.ok == true' "$1" >/dev/null; }

read_tree() {
  qa_screen get-app-state --no-screenshot --max-elements 500 > "$1" || return 3
  local contents
  contents=$(jq -er 'select(.ok == true) | (.result.snapshot.treeText // .result.treeText) | strings | select(length>0)' "$1") || return 3
  local pid
  pid=$(pid_of "$app_identity")
  [[ ${contents%%$'\n'*} == "App=com.stablyai.orca (pid $pid)" ]] || return 3
  if print -r -- "$contents" | grep -Eqi 'wants to access.*keychain|enter.*keychain password|allow .* to (control|record)|permission request|system dialog'; then
    print 'Permission dialog in the private window' > "$E/isolation-lost"
    return 3
  fi
  print -r -- "$contents" | grep -Eq 'Showing the first [0-9]+ of|elements match .*showing them' && return 3
  print -r -- "$contents"
}
exact_button() {
  print -r -- "$1" | awk -v label="$2" '
    $1 ~ /^[0-9]+$/ && $0 !~ /\(disabled\)/ && substr($0,index($0,$2))=="button " label {id=$1; count++}
    END {if(count==1) print id; else if(count>1) exit 2; else exit 1}'
}
tree_has() {
  print -r -- "$1" | awk -v label="$2" '$1 ~ /^[0-9]+$/ && index($0,label) {found=1} END{exit !found}'
}
click_once() {
  local index=$1 evidence=$2
  [[ $index == <-> && ! -e $evidence ]] || return 3
  qa_screen click --element-index "$index" --no-screenshot > "$evidence" &&
    jq -e '.ok and .result.action.delivery == "background"' "$evidence" >/dev/null
}
click_named() {
  local text=$1 slug=$2 contents index rc
  qa_screen wait --enabled "$text" --timeout "$(( WAIT_MAX * 1000 / 2 ))" > "$E/$slug-wait.json" || :
  while (( $(clock_now) < effect_end )); do
    contents=$(read_tree "$E/$slug-view.json") || return 3
    rc=0
    index=$(exact_button "$contents" "$text") || rc=$?
    case $rc in
      0) click_once "$index" "$E/$slug-click.json"; return ;;
      2) return 3 ;;
    esac
    tick
  done
  return 3
}
wait_text() {
  local label=$1 file=$2 contents
  while (( $(clock_now) < effect_end )); do
    contents=$(read_tree "$file") || return 3
    tree_has "$contents" "$label" && { print -r -- "$contents"; return; }
    tick
  done
  return 3
}
wait_task_view() {
  local view=$1 file=$2 contents rc
  while (( $(clock_now) < effect_end )); do
    contents=$(read_tree "$file") || return 3
    rc=0
    print -r -- "$contents" | awk -v view="$view" -v heading="$TASK_HEADING" -v title="heading $TASK_NAME" '
      $1 ~ /^[0-9]+$/ {
        sub(/^[[:space:]]*[0-9]+[[:space:]]+/, "")
        if($0==heading) header++
        if($0==title) task++
        if(tolower($0)=="heading stages") legacy_stages=1
        if(tolower($0)=="heading roles") legacy_roles=1
        if($0=="container Workflow" || $0=="navigation Workflow") workflow++
        if($0 ~ /^(toggle )?button (Intake|Plan|Build|Verify|Review|Ship) (Past|Now|Not yet|Unknown|Waits for you)([ ,]|$)/) {
          sub(/^(toggle )?button /, "")
          if(!steps[$1]++) step_count++
        }
        if($0 ~ /^text (Tech Lead|Builder|QA Tester|Code Reviewer)$/ && !roles[$0]++) role_count++
      }
      END {
        if(header!=1 || task!=1 || step_count!=6) exit 3
        if(view=="baseline") exit !(legacy_stages && legacy_roles && role_count==4) * 3
        if(workflow!=1) exit 3
        if(legacy_stages || legacy_roles) exit 1
      }' || rc=$?
    case $rc in
      0) return 0 ;;
      1) reason='candidate task retains a legacy heading'; return 1 ;;
    esac
    tick
  done
  reason="complete $view task view unavailable"
  return 3
}
disable_updates() {
  local -F effect_end=$(( $(clock_now) + WAIT_MAX ))
  local pid contents index off
  pid=$(pid_of "$app_identity")
  with_action screen list-windows > "$E/windows.json" || return 3
  window_id=$(jq -er --argjson p "$pid" '
    select(.ok and .result.app.pid==$p and (.result.windows|length)==1) |
    .result.windows[0] | select(.isMinimized==false and .isOffscreen==false) | .id
  ' "$E/windows.json") && [[ $window_id == <-> ]] || return 3
  contents=$(read_tree "$E/window-first.json") || return 3
  if tree_has "$contents" 'container Orca onboarding'; then
    click_named 'Set up later' onboarding || return 3
  fi
  qa_screen hotkey --key CmdOrCtrl+, --no-screenshot > "$E/settings-hotkey.json" &&
    jq -e '.ok and .result.action.delivery=="background"' "$E/settings-hotkey.json" >/dev/null || return 3
  contents=$(wait_text 'Update behavior' "$E/settings-ready.json") || return 3
  off=$(print -r -- "$contents" | awk '/radio button \(settable\) Off, Value: [01]$/ {n++; i=$1; v=$NF} END{if(n==1) print i,v; else exit 1}') || return 3
  if [[ ${off##* } == 0 ]]; then
    index=${off%% *}
    click_once "$index" "$E/updates-click.json" || return 3
  fi
  wait_text 'Off, Value: 1' "$E/updates-off.json" >/dev/null
}

wait_installer() {
  local version=$1 button=$2 slug=$3 contents current
  while (( $(clock_now) < effect_end )); do
    if [[ -f $root/home/.orca/mergecraft/VERSION && -f $root/home/.mergecraft-install/state.json ]] &&
       jq -e 'has("pending") and .pending==null' "$root/home/.mergecraft-install/state.json" > "$E/$slug-settled.json"; then
      current=$(<"$root/home/.orca/mergecraft/VERSION")
      [[ $current == "$version" || ( $slug == upgrade && $current == 0.6.0 ) ]] || return 1
      if [[ $current == "$version" ]]; then
        contents=$(read_tree "$E/$slug-effect.json") || return 3
        if tree_has "$contents" "ASS3M $version" && ! tree_has "$contents" "$button"; then
          print -r -- "$current" > "$E/$slug-runtime-version"
          return
        fi
      fi
    fi
    tick
  done
  return 3
}
package_running() {
  local version=$1 hash=$2 file=$3
  qa_cli plugin list --json > "$file" && assert_ok "$file" || return 3
  jq -e --arg k "$KEY" --arg v "$version" --arg h "$hash" --arg p "$root/plugin" '
    [.result.plugins[] | select(.pluginKey==$k)] | length==1 and (.[0] |
      .version==$v and .status=="running" and .source.kind=="local-path" and
      .source.reference==$p and .source.contentHash==$h and .needsReconsent==false)
  ' "$file" >/dev/null
}
use_package() {
  local slug=$1 folder=$2 version=$3 hash=$4 verb=update fingerprint
  local preview="$E/$slug-preview.json"
  if [[ $slug == setup ]]; then
    verb=install
  else
    mv -- "$root/plugin" "$root/previous-$slug" || return 3
  fi
  cp -R -P -- "$root/$folder" "$root/plugin" &&
    inspect_package "$root/plugin" "$hash" "$E/$slug-inspect.json" qa_cli || return 3
  local target=$KEY
  [[ $verb != install ]] || target=$root/plugin
  qa_cli plugin "$verb" "$target" --json > "$preview" || :
  if [[ $slug == rollback ]] && assert_ok "$preview"; then
    package_running "$version" "$hash" "$E/$slug-running.json"
    return
  fi
  fingerprint=$(jq -er --arg k "$KEY" --arg v "$version" --arg h "$hash" --arg p "$root/plugin" \
    --arg verb "$verb" --arg slug "$slug" '
      select(.error.code=="approval_required") | .error.data |
      select(.action==$verb and .pluginKey==$k and .version==$v and .contentIdentity==$h and
        .source.kind=="local-path" and .source.path==$p and
        ($slug!="upgrade" or (.update.fromVersion=="0.6.0" and
          any(.grants.contributions[]; .kind=="panels" and .name=="ASS3M")))) |
      .approvalFingerprint | strings | select(test("^ap1-[a-f0-9]+$"))
    ' "$preview") || { [[ -s $preview ]] && return 1; return 3; }
  if [[ $slug == upgrade ]]; then
    package_running 0.6.0 "$OLD_HASH" "$E/upgrade-before-approval.json" || return
  fi
  qa_cli plugin "$verb" "$target" --json --approve "$fingerprint" > "$E/$slug-approved.json" &&
    assert_ok "$E/$slug-approved.json" || return 3
  package_running "$version" "$hash" "$E/$slug-running.json"
}
open_tracker() {
  qa_cli plugin open "$KEY" --editor "$tracker" --json > "$E/$1-open.json" && assert_ok "$E/$1-open.json"
}
shot() {
  local name=$1
  shift
  [[ ! -e $E/$name.png ]] || return 3
  qa_cli plugin shot "$KEY" "$@" --out "$E/$name.png" --json > "$E/$name-shot.json" &&
    jq -e '.ok and ((.result.errors // []) | length)==0' "$E/$name-shot.json" >/dev/null &&
    [[ -s $E/$name.png && ! -L $E/$name.png ]]
}

snapshot() {
  local name=$1
  seed_hashes > "$E/$name.files" &&
    shasum -a 256 "$root/home/.orca/mergecraft/models.conf" "$tracker" "${tracker:h}/.gitignore" >> "$E/$name.files" &&
    find "$root/demo-t1/.flow" -type f -print0 | sort -z | xargs -0 shasum -a 256 >> "$E/$name.files" || return 3
  find "$root/home/.mergecraft-backups" -mindepth 1 -maxdepth 1 -type d -print | sort > "$E/$name.backups" || return 3
  find "$root/profile" -type f -name storage.json -print0 | sort -z | while IFS= read -r -d '' file; do
    shasum -a 256 "$file" || return 3
  done > "$E/$name.storage" || return 3
  [[ -s $E/$name.storage ]] || print 'Storage empty' > "$E/$name.storage"
}
set_efforts() {
  local settings="$root/home/.orca/mergecraft/models.conf"
  [[ -f $settings && ! -L $settings && ${settings:A} == "$settings" ]] || return 3
  with_action private /usr/bin/python3 -I -c 'import re, sys
from pathlib import Path
p = Path(sys.argv[1]); text = p.read_text()
for role, effort in zip(("LEAD", "BUILDER", "TESTER", "REVIEWER"), ("max", "xhigh", "medium", "low")):
    text, count = re.subn("^" + role + "_EFFORT=.*$", role + "_EFFORT=" + effort, text, flags=re.M)
    if count != 1:
        raise SystemExit(1)
p.write_text(text)' "$settings"
}

case_isolation() {
  [[ ! -e $E/visible.time ]] || disable_updates || return 3
  print 'Private runtime, terminal HOME and listeners passed startup' > "$E/isolation.evidence"
}
case_setup() {
  if [[ ! -e $E/visible.time || -e $E/hidden.time ]]; then
    reason='visible private window required'; return 3
  fi
  qa_cli repo set --repo "path:$root/demo" --external-worktree-visibility show --json > "$E/demo-visibility.json" &&
    assert_ok "$E/demo-visibility.json" &&
    qa_cli worktree activate --worktree "path:$root/demo-t1" --json > "$E/demo-activate.json" &&
    assert_ok "$E/demo-activate.json" || return 3
  if ! prove_home "$root/demo-t1" worktree qa_cli; then
    reason='Linked-worktree terminal HOME proof failed'
  elif ! port_gate worktree; then
    reason='Linked-worktree listener proof failed'
  fi
  if [[ -n $reason ]]; then
    (setopt noclobber; print -r -- "$reason" > "$E/isolation-lost") 2>/dev/null || [[ -e $E/isolation-lost ]] ||
      reason+="; could not notify supervisor"
    return 3
  fi
  qa_cli plugin system on --json > "$E/plugin-system-on.json" && assert_ok "$E/plugin-system-on.json" || return 3
  use_package setup old 0.6.0 "$OLD_HASH" || return
  open_tracker setup || return 3
  local -F effect_end=$(( $(clock_now) + WAIT_MAX ))
  click_named 'Set up ASS3M' setup || return 3
  wait_installer 0.6.0 'Set up ASS3M' setup || return
  with_action private ass3m model lead > "$E/setup-lead.txt" || return 3
  shasum -a 256 -c "$E/seeds.sha256" > "$E/seeds-post-setup.txt" || return 1
  set_efforts || return 3
  effect_end=$(( $(clock_now) + WAIT_MAX ))
  click_named "Task demo · $TASK_NAME" before-task || return 3
  wait_task_view baseline "$E/task-before-view.json" || return
  shot T1-before --editor "$tracker" && snapshot before || return 3
  print '0.6.0 runtime, seed check, settings, task and before image' > "$E/setup.evidence"
}
case_upgrade() {
  use_package upgrade new "$candidate_version" "$candidate_hash" || return
  open_tracker upgrade || return 3
  local -F effect_end=$(( $(clock_now) + WAIT_MAX ))
  click_named 'Update ASS3M' upgrade || return 3
  wait_installer "$candidate_version" 'Update ASS3M' upgrade || return
  effect_end=$(( $(clock_now) + WAIT_MAX ))
  click_named "Task demo · $TASK_NAME" after-task || return 3
  wait_task_view candidate "$E/task-after-view.json" || return
  shot T1-after --editor "$tracker" && qa_cli plugin open "$KEY" --panel sidebar --json > "$E/sidebar-open.json" &&
    assert_ok "$E/sidebar-open.json" || return 3
  wait_text 'Select a worktree to see its task' "$E/sidebar-view.json" >/dev/null &&
    shot T1-sidebar --panel sidebar && snapshot after || return 3
  print 'Candidate runtime, same task workflow, sidebar and after snapshot' > "$E/upgrade.evidence"
}
case_data() {
  local backup removed
  diff -u "$E/before.files" "$E/after.files" > "$E/data-files.diff" &&
    diff -u "$E/before.storage" "$E/after.storage" > "$E/data-storage.diff" || return 1
  removed=$(comm -23 "$E/before.backups" "$E/after.backups") &&
    backup=$(comm -13 "$E/before.backups" "$E/after.backups") || return 3
  [[ -z $removed && $backup == "$root/home/.mergecraft-backups/"?* && $backup != *$'\n'* && ! -L $backup &&
     $(<"$backup/.orca/mergecraft/VERSION") == 0.6.0 ]] &&
    cmp -s "$backup/.orca/mergecraft/models.conf" "$root/home/.orca/mergecraft/models.conf" || return 1
  print -r -- "Preserved data; one new 0.6.0 backup with edited settings: $backup" > "$E/data.evidence"
}
case_efforts() {
  local codex role effort
  codex=$(command -v codex) || { reason='Codex CLI missing'; return 3; }
  for role effort in lead max builder xhigh tester medium reviewer low; do
    with_action private /bin/zsh -f -c 'cd "$HOME/../demo" && ass3m model "$@"' ass3m-check "$role" > "$E/effort-$role-cli.txt" &&
      with_action private /bin/zsh -f -c 'cd "$HOME/../demo" && ass3m model "$@"' ass3m-check "$role" --for worker-start > "$E/effort-$role-worker.txt" || return 3
    [[ $(<"$E/effort-$role-worker.txt") == *" --effort $effort" ]] || return 1
    if [[ $role == (builder|tester) ]]; then
      [[ $(<"$E/effort-$role-cli.txt") == *" -c model_reasoning_effort=$effort" ]] || return 1
    else
      [[ $(<"$E/effort-$role-cli.txt") == *" --effort $effort" ]] || return 1
    fi
  done
  local codex_dir="$root/codex"
  [[ ${codex_dir:A} == "$codex_dir" && ! -e $codex_dir/config.toml && ! -L $codex_dir/config.toml ]] || return 3
  printf '%s\n' 'model_reasoning_effort = "low"' '[analytics]' 'enabled = false' > "$root/codex/config.toml" || return 3
  local -a overrides
  for role effort in default low builder xhigh tester medium; do
    (( $(action_end) - $(clock_now) > 21 )) || { reason='insufficient time for the bounded Codex probe'; return 3; }
    overrides=()
    [[ $role == default ]] || overrides=(-c "model_reasoning_effort=$effort")
    with_action private /usr/bin/python3 -I "$QA_DIR/codex-effort.py" "$codex" app-server "${overrides[@]}" > "$E/codex-$role.json" &&
      jq -e --arg expected "$effort" '.model_reasoning_effort==$expected' "$E/codex-$role.json" >/dev/null || return 3
  done
  print 'All role entry points and signed-out Codex configuration verified' > "$E/efforts.evidence"
}
case_rollback() {
  use_package rollback old 0.6.0 "$OLD_HASH" || return
  snapshot rollback || return 3
  diff -u "$E/after.files" "$E/rollback.files" > "$E/rollback-files.diff" &&
    diff -u "$E/after.storage" "$E/rollback.storage" > "$E/rollback-storage.diff" &&
    [[ $(<"$root/home/.orca/mergecraft/VERSION") == "$candidate_version" ]] || return 1
  shot T2-rollback --editor "$tracker" || return 3
  print 'Exact 0.6.0 plugin, candidate runtime and preserved files verified' > "$E/rollback.evidence"
}

run_cases() (
  local -a order=(isolation setup upgrade data efforts rollback) selected
  local name prerequisite case_fd verdict reason window_id='' app_identity='' runtime_id='' daemon_pid=''
  local -F app_deadline=0 window_deadline=0 command_limit
  local -A needs=(setup isolation upgrade setup data upgrade efforts upgrade rollback upgrade)
  local -A requested outcomes
  (( $# )) || set -- "${order[@]}"
  for name in "$@"; do
    [[ $name == (isolation|setup|upgrade|data|efforts|rollback) ]] || { qa_error "unknown case: $name"; return; }
    while [[ -n $name ]]; do requested[$name]=1; name=${needs[$name]:-}; done
  done
  for name in "${order[@]}"; do [[ -z ${requested[$name]} ]] || selected+=("$name"); done
  lock case 0 case_fd && [[ ! -e $E/selection ]] && state_is ready && read_root && checkout_matches || return 3
  print -rl -- "${selected[@]}" > "$E/selection" || return 3
  local candidate_version='' candidate_hash='' declared='' tracker="$root/home/.local/state/mergecraft/ASS3M/ASS3M Tracker"
  if [[ -f $E/package ]]; then
    { IFS= read -r declared; IFS= read -r candidate_version; IFS= read -r candidate_hash; } < "$E/package"
  fi
  local rc=0 result=0
  load_ready && command_limit=$(action_end) || return 3
  for name in "${selected[@]}"; do
    prerequisite=${needs[$name]:-} reason='' rc=0
    if [[ -n $prerequisite && ${outcomes[$prerequisite]} != PASS ]]; then
      rc=3 reason="needs $prerequisite: ${outcomes[$prerequisite]}; missing $name evidence"
    elif [[ -e $E/isolation-lost ]] || ! qa_cli status --json > "$E/$name-route.json"; then
      rc=3 reason='private runtime unavailable'
    else
      "case_$name" || rc=$?
    fi
    case $rc in
      0) verdict=PASS ;;
      1) verdict=FAIL reason=${reason:-'observed unexpected product state'}; result=1 ;;
      *) verdict=BLOCKED reason=${reason:-'required observation unavailable'}; (( result == 1 )) || result=3 ;;
    esac
    case_result "$name" "$verdict" "$reason" || return 3
    outcomes[$name]=$verdict
  done
  if ! checkout_matches; then
    print 'Runner checkout changed during the cases' > "$E/isolation-lost"
    (( result == 1 )) || result=3
  fi
  return "$result"
)
