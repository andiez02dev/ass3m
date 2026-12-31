<!-- Omit this instruction from the report. From the worktree root, publish the completed draft to the selected path:
     ass3m publish-review .flow/review-r<n>.md < draft
     On collision, retain the draft and report the collision to the Lead. -->
# Review — <task> — round <n>

Review type: <Lead | Reviewer>
<Lead only:> No independent Reviewer ran; this is a Lead review.
Reviewed SHA: <commit actually reviewed>
Diff base: <previous reviewed SHA, or Base SHA; both endpoints when history was rewritten>
Verdict: <PASS | CHANGES. Keep PASS reports within 16 KiB.>

Blocking findings:
- <For PASS, use only `- None` in this section. For CHANGES, list each finding as file:line — problem — fix.>

Optional suggestions:
- <non-blocking, or none>

Checks:
- Reused Builder evidence: <A-ID or single check, tested SHA, command, exit code, pass/fail, exact log entry>
- Reused QA evidence: <A-ID/T-ID, original tested SHA and report/case, covered subset and why it applies to this HEAD, or none>
- Run by reviewer: <A-ID or single check, command> → <exit code, pass/fail, log>

Limitations:
- <A-ID/T-ID, unresolved gap, affected scope and source, or none>
