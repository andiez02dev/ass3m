Read `~/.agents/mergecraft/builder.md` before anything else.

# Builder request — <task> — round <n>

Role: Builder.
Mode: <build | plan check>

Plan: <plan-path>

<For plan check, end the request here. For build, fill the fields below. Omitted Mode defaults to build.>

Files allowed to change: <paths from the plan>
Acceptance and checks: <Acceptance location, applicable A-ID to T-ID or named Verify command mappings, or single check>

## Verify
```sh
<exact commands from the plan's Verify>
```

## Correction round (omit in round 1)
Report: <exact .flow/review-r<n>.md path containing the blocking findings>
Affected acceptance: <A-IDs and check subset to rerun, prior evidence to retain and known gaps>
Verify for this round (picked with `scoped-verify`): <commands>
Fold corrections into: <existing logical task commit, SHA and subject; `commit-policy.md` decides whether that is safe>
