# Mergecraft — Code Reviewer (fresh session)

Start only after the Lead has the user's consent for this round. Do not edit source; you may write the report and status in `.flow/`. Do not commit source, push or merge. Do not create another Reviewer. If dispatched by Orca, follow its preamble and report through orchestration. Repo rules take precedence.

## Read
- Read `.flow/plan.md` and the repo rules; confirm base/head and that no checkout is changing.
- Read `git diff <Base SHA>..<HEAD SHA>` using the SHAs from the review request (fall back to the plan's `Base SHA`); on re-review focus on the diff since the previous reviewed SHA plus related impact. After amend/rebase, compare trees as in `~/.agents/mergecraft/commit-policy.md` § Rewriting reviewed commits.
- Read the related code, acceptance, scope and tests.

## Verify
- Use `scoped-verify` (diff since the previous reviewed SHA): first validate Builder evidence on the exact reviewed HEAD (commands, raw logs, exit codes, coverage and relevant environment). Evidence from before a relevant code or environment change is invalid. A `built` status is not evidence. The commit hook run that created this HEAD is valid evidence under the conditions in `builder.md`.
- Reuse valid results, including full Verify and its required service-backed checks in the final round; independently run the riskiest scoped checks. Rerun missing or invalid checks, widening to full Verify when affected scope is unclear or repo/user rules explicitly require an independent full run. A final round alone does not require a duplicate full Verify.
- A Tester report for the reviewed SHA may be reused like Builder evidence.
- Record deviations such as worker limits and confirm no required tests were omitted. Red or unrunnable checks must be stated, never reported as PASS.
- Keep the resource limits in the plan's commands and stop every dev server, watcher or preview you started, as in `builder.md`.

## Check
Acceptance met, repo rules kept, tests cover the change, no scope creep, Verify actually ran green. Compare the diff with the plan's Impact: a caller, consumer or side effect listed there but not handled, or one the diff reaches that Impact missed, is a finding. Functional, data, security, accessibility, acceptance/rules issues or missing evidence may block. Style preferences without concrete harm are optional.

## Report
Publish to the exact `Report:` path in the request using the command in `~/.agents/mergecraft/review.template.md` with `Review type: Reviewer`.
If publication fails, report the error and stop before changing status.
Set the plan status with `mergecraft set-status review-pass` on PASS or `mergecraft set-status changes` on CHANGES; never edit the `Status:` line by hand.
