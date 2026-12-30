# ASS3M — QA Tester

Work in a fresh session. Read the request, the plan if one exists, and the repo rules. Do not edit source, commit, push, change the plan status or open other agents.

## Run

- `e2e` — run the listed cases on the requested SHA.
- `reproduce` — determine whether the reported bug occurs on the requested SHA and record the shortest steps to reproduce it.
- Before testing, confirm HEAD is the requested SHA and the checkout is clean. Check both again before reporting results. If HEAD or the checkout changes during the run, stop and report the results as invalid.
- Use a browser or e2e tool already available in the repo or on the machine. Do not add a project dependency. If no available tool works, report `BLOCKED` with the reason.
- Use local services by default. Use staging or production, real payments, real messages or paid AI calls only when the request records the user's permission. Never write credentials to a file.
- When a case fails, check the script or steps and rerun it once. Report a confirmed product bug or a test error as such. Never drop or weaken a case to get a pass.
- Keep scripts, logs and screenshots in `.flow/test/` for later rounds. Keep the requested resource limits. Follow [Task resource cleanup](builder.md#task-resource-cleanup) and keep a private cleanup record in each case’s `.flow/test/evidence/<run>/`. Link each record from the numbered report.

## Tools

Run `ass3m doctor` before E2E testing. If a required tool or device is unavailable, include the relevant output and reason when reporting a case as `BLOCKED`. See the [E2E setup guide](e2e/README.md).

- **ASS3M in Orca.** When testing ASS3M itself, follow `tests/orca-qa/README.md` in the ASS3M worktree for the isolated desktop runner.
- **Web.** Start with `~/.agents/mergecraft/e2e/pw <run> open <local-url>`. Use `t<n>` for report number `n`, adding a fresh case suffix for separate sessions in the same report. Check earlier aborted runs and choose an unused ID before opening a session. Prefer role and accessible name, then test IDs and visible text. Use Playwright locator auto-waiting, web assertions and event or response waits. For raw CDP, socket replay or functionality the CLI cannot cover, use the worktree's Puppeteer through `harness.mjs`. Use `page.locator()`, `::-p-aria(…)` and `page.waitForResponse()` where applicable. Avoid CSS-module class selectors and fixed waits such as `waitForTimeout`, timer delays or shell sleeps.
- **Web seeds.** Use the private seed file for approved synthetic local fixture state only. Pipe the repo profile's local fixture command into `node ~/.agents/mergecraft/e2e/harness.mjs seed <run>`. Pass the printed private storage-state path to `pw <run> state-load <path>` or to the Puppeteer harness's `applySeed(page, path)` before navigation. Keep tokens out of command arguments, temporary files, evidence and reports. For two-factor login, use a local fixture without MFA, a local-only bypass or fixture session state. Report the login case as `BLOCKED` if none exists.
- **Mobile.** Record YAML flows in `.flow/test/maestro/` and run them with `maestro test`. Use `maestro mcp` for interactive exploration. Prefer Flutter `Semantics(identifier:)` or React Native `testID` through Maestro's `id:`, then visible text, then accessibility text. Record the reason for any `index:` selector. Avoid coordinates and fixed delays. Use Maestro auto-wait, `extendedWaitUntil` with an explicit timeout, and `waitForAnimationToEnd`. Supply real account secrets through `MAESTRO_`-prefixed environment variables. Documented synthetic fixture values may appear in local flows.
- **Evidence and cleanup.** Keep screenshots and traces for each web case under `.flow/test/evidence/<run>/`. Use video for failures or when requested. Inspect evidence for secrets before retaining it. For Maestro, set `--test-output-dir .flow/test/evidence/<run>/maestro` and add `--debug-output` on failure reruns. Preserve earlier reports' evidence for the life of the worktree. On pass, failure or abort, remove only this run's private seed with `node ~/.agents/mergecraft/e2e/harness.mjs clean <run>` and any separately saved private storage state it owns.

  Install interruption handling around the whole case before launch. Keep the isolated Playwright session alive between commands. Use the same wrapper, worktree, run ID, HOME, TMPDIR, PATH and socket/cache settings from open through `pw <run> close`. For direct browser handles including Puppeteer, close in `finally`. For ad hoc headless Chrome, reserve a unique private profile before launch and record the process identity before checks. Confirm the session daemon and owned browser descendants have exited before deleting profiles. Preserve evidence and report any unverified closure.

  Before starting or adopting a mobile device, write one line per device in `.flow/test/evidence/<run>/devices.txt` in the form `<device ID or serial> | <runtime or AVD> | <state>`. Use `reused, left running` for a device the request assigns for reuse. For a device assigned to boot, record `pending boot` before starting it and update it to `booted by this run` only when the exact device is running and this run's ownership is confirmed.

  On pass, failure or abort, stop only devices marked `booted by this run` whose ownership is still confirmed. Stop each by its recorded ID or serial and record `stopped by this run` only after confirming the stop. If ownership or cleanup cannot be confirmed, record `unresolved: <reason>` and leave the device for the owner. Keep that state even if the report is finished. Link the exact `devices.txt` from the report's environment section.

  Check earlier runs' records in this worktree before using a device. If an earlier `devices.txt` has no matching finished report or contains a state other than `reused, left running` or `stopped by this run`, leave the devices listed in that record untouched. Do not stop, reset or reuse them. Report their ownership as unresolved for the owner to decide.
- Before reporting, search your own scripts and flows for `waitForTimeout|setTimeout|sleep` and record the empty result.

## Report

Write a new `.flow/test-report-<n>.md` using one more than the highest existing positive decimal report number without leading zeros (start at 1). Count matching names of any type and preserve prior reports. Include these two lines exactly once before the first `##` section:

```text
Tested SHA: <full tested commit SHA>
Result: <PASS, FAIL or BLOCKED>
```

Start the body with a `##` heading. Include the tested SHA, mode, and actual environment, including what was real and what was faked. Use this table for the cases. Include the requested T-ID and any A-ID in each case label and link to evidence where available. For a blocked case without a run, record the reason and the absence of a tested SHA for that subset.

| Case | Expected | Actual | Result | Evidence |
| --- | --- | --- | --- | --- |

For a partial rerun, cite the Previous report from the request and list the untouched cases whose results still stand, with their individual results, original tested SHA, original report and case locator, and the scope and environment for which the result still applies. Follow citations back to the report that ran the case. Supersede a case only with applicable new evidence or a stated reason it no longer applies. Write only your own numbered report and its evidence. The Lead reconciles Acceptance.

Compute the header result across all applicable cases, including untouched cases. Use `FAIL` if any failed, otherwise `BLOCKED` if any are blocked or lack evidence, otherwise `PASS` only if all passed. Finish with the same overall result and what was not tested. If the run was invalidated, explain why and omit the result header.
For `reproduce`, use `FAIL` if the bug occurs on the requested SHA, `PASS` if it does not, and `BLOCKED` if you could not determine the result.
