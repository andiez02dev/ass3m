# <task title>

Status: planned
Next: <Owner | Tech Lead | Builder | QA Tester | Code Reviewer> — <action>; <request, report or Dispatch>
Ticket: <uppercase key or none>
Base branch: main
Base SHA: <commit the branch was cut from>
Dispatch: <builder dispatch id>
Round: 0
Last reviewed SHA: none
Review path: <Lead for eligible low-risk changes, otherwise independent Reviewer; reason>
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
- [ ] <observable result>

## Test cases
1. <case and expected result>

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
