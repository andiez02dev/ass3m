---
name: scoped-verify
description: Use when reviewing or re-verifying a commit range to choose checks from the diff and the repository's verification commands. Uses existing tools without installing dependencies.
---

# Scoped Verify

## Identify the change

Run `git diff --name-status <previous_reviewed_sha> <head_sha>`. Use the task base on the first round. After a history rewrite, follow the commit policy for comparing the previous reviewed tree with the new HEAD. Trace changes through their callers, consumers and tests, including deleted or renamed paths.

## Select the required coverage

Start with the task plan's **Scoped checks** and **Verify**. Repo rules and explicit user requirements take precedence. If a row is missing or stale, consult the repo profile and confirm its commands against the current checkout's rules, scripts and CI. Record the command source and working directory. If you cannot identify a required check, record the gap and resolve it with the Lead.

- For a component change, select its documented checks and affected tests. For documentation, check whether examples, links or other contracts have automated coverage.
- For a mixed diff, combine the applicable rows. Follow shared interfaces, schema changes and configuration into the components or services they affect. Widen to the component suite when a test cannot be isolated, and to full Verify when the affected scope is unclear.
- Keep the required runtimes, services, test data, worker and memory limits, and timeouts when running a subset. Stop the servers and watchers you started. Report unavailable prerequisites and any coverage they block.
- The final round requires full Verify evidence for the final HEAD. Apply the reuse rules below before scheduling checks.

## Validate evidence and run checks

Compare the Build log or Tester report with raw output for the exact reviewed SHA. Check the actual commands, flags, exit codes, coverage and relevant environment. Confirm the checkout has no untested changes. A status or summary alone is insufficient. A different SHA or a relevant environment change invalidates the affected evidence.

Reuse valid results, including required service-backed checks. Independently run the riskiest scoped checks. Rerun missing or invalid checks, or a full run when repo or user rules require an independent one. A final round alone does not require a second full run. For deviations such as a lower worker count, check for omissions and timeouts before accepting the evidence.

## Report

Record the changed paths, the rows or repository rules that selected the checks, commands, exit codes, pass/fail counts, and any skipped checks with reasons. Identify reused evidence by SHA and raw log path. List fresh Reviewer runs separately. Fresh scoped checks count as verification under `verification-before-completion` for the scope they actually exercised.
