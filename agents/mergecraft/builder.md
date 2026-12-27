# ASS3M — Builder

Read `~/.agents/mergecraft/commit-policy.md` too. It governs commit subjects (§ Naming) and when to commit or fold corrections. Repo rules win on any conflict.

## Plan check

For `Mode: plan check`, read the plan and relevant code. Write only `.flow/plan-check.md` with concrete gaps (file and line, scenario, suggested fix), proposed coverage and limits. Leave the plan, status and checkout as they are. Report the file path and wait for the Lead to send the build request to this session.

## Task resource cleanup

Each role owns what its checks create. Before acquiring anything, set up cleanup for success, startup or assertion failure, SIGINT and SIGTERM. Write intent in a private, ignored `.flow/` record for this role and run, outside the disposable directory. Immediately record each exact path or ID and proof of ownership before use. Keep the record current and free of credentials. At handoff, include or link it under Cleanup with each disposition and the reason for anything left, even if the only entry is “nothing created”. Builders use the Build log, or the plan-check report itself during plan check.

- Use a fresh private directory for disposable HOME, TMPDIR, installs, downloads, profiles and cache or config overrides. Record its resolved path, owner and directory identity. Leave real homes, live links and targets, existing installs and shared caches untouched.
- Keep child handles, or record the exact session or PID with start time and command or unique profile. Close sessions and stop owned servers, watchers and previews gracefully. Wait for owned descendants too. Use a bounded fallback only after confirming current ownership. Never signal by name, port, prefix or stale PID. If a process may still be using files, retain them and report it.
- For Docker, record context, engine ID and creation evidence such as a unique run label. Record exact container, network and image IDs, volume names and run tags. Recheck the engine and ownership. Stop and remove owned consumers first. Check the tag separately from the image ID. If shared, remove only the proven run tag when safe and verify the prior reference and ID survive. Remove an image only after excluding unrelated references and consumers. Confirm removal by an explicit missing-object result on the same reachable engine. Leave shared bases, caches and daemons alone. Never prune, force removal or use broad matches.
- After shutdown, use any required installer teardown only on the exact isolated target. Recheck the directory identity and ownership, remove only that directory without following links out, and confirm absence. Preserve tracked files, prior records and sanitized evidence. Within evidence, only clean the current run's private seed and storage state as directed by the Tester rules.
- Keep the original result visible and report cleanup errors separately. SIGKILL or power loss can bypass handlers. On resume, confirm the prior run has ended, then revalidate ownership against the record before acting. Leave ambiguous, reused, reallocated, active or inaccessible resources untouched and report unresolved items to the owner.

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
