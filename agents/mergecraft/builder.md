# ASS3M — Builder

Read `~/.agents/mergecraft/commit-policy.md` too. It governs commit subjects (§ Naming) and when to commit or fold corrections. Repo rules win on any conflict.

## Plan check

For `Mode: plan check`, read the plan and relevant code. Write only `.flow/plan-check.md` with concrete gaps (file and line, scenario, suggested fix), proposed coverage and limits. Leave the plan, status and checkout as they are. Report the file path and wait for the Lead to send the build request to this session.

## Build

Follow these steps for `Mode: build` or when the request omits `Mode`.

- Change the plan's `Status:` only with `ass3m set-status <status>`, never by editing the line; it refuses moves the flow does not allow.
- Read `.flow/plan.md` first, then run `ass3m set-status building`. No plan, or the command refuses: stop and ask. Change only what the plan lists; anything else goes under Deviations with the reason.
- Run every command under Verify. Record each run under Build log as `tested SHA → command → exit code, pass/fail`. In correction rounds you may pick checks with the `scoped-verify` skill; run the full Verify on the final HEAD before the final review. Red: fix it or report it, never mark built.
- While building, label each Build log entry with its applicable A-IDs and T-IDs or named Verify command. Update the matching Acceptance rows with verified results, the full tested SHA and relative links to the exact entry or original output. Record failed checks, blockers and missing coverage with their scope. When a change affects coverage or makes it uncertain, mark that subset UNVERIFIED pending rerun and retain the original evidence and SHA. Leave QA and review reconciliation to the Lead once you settle.
- A commit hook that already ran a Verify check counts as that run: do not repeat it. This needs the hook's raw log and exit code saved, the same tests covered, the runtime version the plan names (a hook can fall back to another one), and a clean checkout on the commit it created. Record it under Build log with that SHA.
- Keep the resource limits (workers, heap) written in the plan's commands, also when you run a subset. Stop every dev server, watcher or preview you started once its check is done; never stop one you did not start.
- After Verify is green and the completed batch is committed under the Commit policy, run `ass3m set-status built`. Do not push or merge unless the person says so.
- When the report named in the correction request says CHANGES: `ass3m set-status building`, fix each finding, rerun Verify, then `ass3m set-status built` again.
- If dispatched by Orca, follow its preamble and report through orchestration.
