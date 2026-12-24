# <task title>

Status: planned
Next: <Owner | Tech Lead | Builder | QA Tester | Code Reviewer> — <action>; <request, report or Dispatch>
Ticket: <uppercase key or none>
Branch: <this worktree's full branch ref, from git symbolic-ref --quiet HEAD>
Base branch: main
Base SHA: <commit the branch was cut from>
Dispatch: <builder dispatch id>
Round: 0
Last reviewed SHA: none
Review path: <Light (one Builder, Lead review) or Full (plan check, independent Reviewer); reason>
Commit strategy: <new logical changes; correction targets per `~/.agents/mergecraft/commit-policy.md`>
Rewrite safety: <remote/sharing evidence, target commits, preserved previous-review refs; or reason to preserve history>

## Goal
<one or two sentences: what changes for the user>

## Context
<what the code does today, the files involved, the pitfalls/docs that apply>

## Impact
<Lead, before hand-off; a small low-risk change may write `none — <reason>`>
- Callers / entry points: <reached by the change, found by grep or discovery, not a hand list>
- Data and states: <what the API/DB actually accepts, including items in flight>
- Replaced or bypassed behavior: <the existing path and its side effects that must be kept>
- Consumers: <interfaces/UI that use anything whose shape or wording changes>
- Unknowns: <each marked unverified>

## Changes
- [ ] `path/to/file` — <what changes>

## Acceptance
For multiple cases or rounds, put an evidence index here. Use `- [ ] <observable result>` for a single straightforward check. Add the index if a later round needs it.

| ID and observable outcome | Result | Tested SHA | Evidence | Scope or gap |
| --- | --- | --- | --- | --- |
| A1 · <observable result> | UNVERIFIED | none | none | T1 pending |

Give each outcome a stable A-ID and list its T-IDs or named Verify commands in the row. Keep those IDs when reordering or correcting evidence. Keep a retired row with its original links and the reason it no longer applies. Give each new outcome a new ID.

Use PASS, FAIL, BLOCKED with a reason, or UNVERIFIED for missing evidence. Use `none` where no run or source exists. Link any recorded blocker. When a row spans cases or hosts, label each result, SHA and source by subset so a PASS for one subset leaves other gaps visible.

Record the full tested SHA and use paths relative to this plan. For example, `[test-report-3.md, T1](test-report-3.md#cases)` points to case T1 under a Cases heading, and `[plan.md, Build log, A1 run 2](#build-log)` points to the Build log entry labeled A1 run 2. Keep the path and locator visible in the link text. Leave detailed output in the source.

Keep older results, full SHAs, source links and owner exceptions as history only. Before either review, each required subset needs PASS evidence on the current full HEAD SHA or a dated owner exception for that gap and SHA. Link a single check to its Build log entry with that SHA or use a row. Full Verify still runs on the final HEAD.

## Test cases
1. <T1 (A1): case and expected result, for plans with an index>

Use `none — <reason>` when there are no cases.

## Verify
```
<exact full-check commands, e.g. make check>
```
Builder runs full Verify on the final HEAD (`builder.md`); what the Reviewer reuses or reruns follows `reviewer.md` § Verify.

## Scoped checks
| Changed paths | Run |
|---|---|
| <e.g. `web/**`> | <lint/typecheck/tests limited to the change> |
| <e.g. migrations, deps, config> | full Verify |

## Questions
<blocking open questions; empty = none>

## Plan check
<for a separate Reviewer path, link .flow/plan-check.md and record the disposition and rationale for each finding and any owner decisions>

## Deviations
<builder: anything done outside Changes, and why>

## Build log
<builder: SHA → command → exit code, pass/fail>
