Read `~/.agents/mergecraft/reviewer.md` before anything else.

# Review request — <task> — round <n>

Role: Reviewer (fresh session).

Plan: <plan-path>
Base SHA: <base-commit>
Head SHA: <commit-to-review>
Round: <n>
Previous review: <report or none>
Previous reviewed SHA: <commit or none>
Previous review ref: <local ref preserving that SHA before amend/rebase, or none; if unavailable review from Base SHA>
Report: .flow/review-r<n>.md

## Scope and acceptance
- <files/features, acceptance to check>
- <path and section for Acceptance, applicable A-IDs or single check, known coverage gaps and older evidence claims to challenge>
- <later rounds: findings to confirm, new diff, related impact>

## Verify
Builder evidence: <tested HEAD, exact Build log entries and original raw log paths, commands, exit codes, environment and any deviations>
Tester report: <current and original report paths with case locators, or none>

Additional Reviewer checks (risk-focused checks and any missing/invalid checks; explain each choice):
```sh
<exact commands and environment conditions>
```
