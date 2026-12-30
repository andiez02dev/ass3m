# Orca upgrade QA

Run from a clean ASS3M worktree on macOS arm64. This reproduces the AND-38 local-package upgrade from 0.6.0 with synthetic data, a private profile and a mock Keychain. It requires zsh, Git, Python 3, `jq`, the macOS inspection tools and the installed Orca CLI for window control. The signed-out configuration probe also needs `codex` on PATH.

Get separate owner approval for prepare/discard and for each desktop run. Prepare downloads the pinned bundle, inspects both packages and verifies that the private app stayed stopped. `--approval` records the real decision's reference. A supplied string or `mark` alone grants nothing. Keep launch, visibility, window control and teardown within the approved limits. If automatic review refuses a command, or macOS shows a permission, password or Keychain dialog, stop and tell the coordinator.

```zsh
qa=tests/orca-qa/qa.zsh
run=t3-$(date +%Y%m%d%H%M%S)-$$
$qa prepare "$run" --candidate a069ae4e126f791fca72182c43319e7b3a8dd3b6 --hash a6e563dc3d23168f739d910d864f98e10880767d482e22a1cfc4e41073bbff5a
```

Use the contentHash from the offline package inspection evidence. A full commit SHA exports the package from Git. A directory is copied and must contain regular files and directories only. The report gives the runner SHA separately from the package commit or directory identity.

After preparation succeeds, call `mark "$run" <event> --at <ISO-time-with-zone>` for each known timestamp. The events are `approval-requested`, `approval-granted`, `handoff` and `report-sent`. Handoff is the approved dispatch time before prepare. For app-free verification, run `discard` then `report` after prepare succeeds. If prepare refuses an ID, choose a new one. Only recover an interrupted or unresolved run that printed `acquired <run>` for you.

For a separately approved desktop run, start the supervisor in the background and keep its shell and logs available. Wait for `ready` in `.flow/test/evidence/<run>/state` or for a terminal state if startup fails.

```zsh
$qa start "$run" --approval "$decision_id" &
$qa run "$run"
$qa stop "$run"
$qa report "$run"
```

With no case names, `run` selects isolation, setup, upgrade, data, efforts and rollback. With names it adds prerequisites and runs rollback last. Each ID permits one `run`. A hidden launch uses `--hidden` and a shorter approved `--total-max`. The hidden isolation trial selects `upgrade` and expects setup to be BLOCKED because it needs a window. For the TERM trial use the supervisor identity in the evidence, independently recheck it before sending the approved signal, then call `stop` for the final live comparison. A visible launch allows at most 600 s visible and 1500 s app time. Use shorter limits only if they leave the shutdown reserve.

A hidden launch sets `ORCA_BACKGROUND_LAUNCH=1`, which Orca 1.4.324 honors in its code but does not document. By that code Orca creates its main window without showing it and removes the Dock icon. The menu bar icon still appears. `--orca-background-open` alone only avoids taking focus and does show the window. During the whole hidden run the supervisor checks the on-screen window list about every 0.25 s. The first window of the private app or of any program inside the root, or an unreadable list, ends the run as BLOCKED, with the reason in `isolation-lost` and `cleanup.txt`. The app normally gets TERM within about 1 s of the window, at worst within about 11 s, and must be gone within 25 s of shutdown starting. macOS cannot hide a window of an app without a Dock icon, so such a window stays until the app exits. A hidden run without a window records `Window check: no private window seen`. A window shorter than the check interval can be missed. The list does not include menu bar icons. Do not describe a run as hidden without that line.

A process that is exiting can appear with another command. After the shutdown TERM the supervisor waits for it without another signal and records `check=exiting-name` or `check=other-program`. Before the TERM, or with another user or start time, it stops at once.

Review the case evidence and every screenshot before sending the numbered Tester report. PASS requires all selected cases, their evidence, clean teardown and a matching scoped live comparison. FAIL indicates a witnessed wrong product result. BLOCKED includes missing evidence, refused permission, failed isolation or a click without a conclusive effect. The other cases are `NOT_SELECTED`. Real listener ownership, accessibility, click delivery and shutdown need separate desktop evidence.

`cleanup.txt` records private resource identities and removal. If a run is still active or ownership cannot be proven, keep the root and report the unresolved step. `discard` of a never-started run sends no signals and does no service bootout. It unregisters a bundle only after a successful scan finds its exact canonical path inside the verified root, rechecks immediately before unregistering and verifies absence. Any live registration is outside the run. If the supervisor was killed, recover only under the decision for that desktop run and only with the verified recorded identities.

The Lead records `report-sent` with the delivery receipt time. Handoff to report delivery includes preparation, review of the evidence and cleanup. AND-38 took 13 min 22 s from handoff to report, with 275 s visible and 347 s app time. The target is 15 minutes or less. Report actual elapsed time, including when it exceeds the target. If a run was recovered later with `discard`, the report shows that time as Recovery cleanup and marks any original duration without a recorded end as unavailable. The scoped live comparison omits the live plugin list. Empty test storage provides no evidence about populated launch records, and the sidebar check exercises its no-worktree state.

Run `node --test tests/orca-qa.test.mjs` for offline verification. Linux exercises the command and case seams and skips macOS process stand-ins. To change the Orca pin, obtain the official arm64 release URL and independently verified archive SHA-256, signing team and version, update the constants in `isolation.zsh`, and repeat approved app-free verification before requesting a desktop slot.
