# Handoffs and recovery

| Stage | Owner | Input | Record | Gate |
| --- | --- | --- | --- | --- |
| Intake | Tech Lead (`lead`) | Task or ticket | Questions and answers in `.flow/plan.md` | Resolve blocking questions. |
| Plan | Tech Lead (`lead`) | Agreed behavior | Scope, acceptance and Verify in `.flow/plan.md` | Obtain plan approval when required. |
| Build | Builder (`builder`) | Plan and Builder request | Local commits and Build log | Commit the agreed changes. |
| Verify | Builder (`builder`), QA Tester (`tester`) when needed | Candidate commit and planned checks | Build log with SHA, command and exit code. Running-app cases go in `.flow/test-report-<n>.md`. | The Tech Lead checks evidence against live HEAD. Only optional QA cases or those with an owner exception for that SHA may overlap review on it. |
| Review | Code Reviewer (`reviewer`) or Tech Lead (`lead`) | Verified commit and either an independent request or a direct-review plan entry | `.flow/review-r<n>.md`, published with `ass3m publish-review` | The owner must consent to each independent round for its exact SHA. |
| Ship | Tech Lead (`lead`) | Current PASS and applicable QA results | `.flow/pr.md` | Get separate owner approval for push and PR. Follow repo rules for CI and merge. |

Follow the [Tech Lead guide](../agents/mergecraft/lead.md) for dispatch and consent, the [Builder guide](../agents/mergecraft/builder.md) for Verify, the [QA Tester guide](../agents/mergecraft/tester.md) for case evidence and the [Code Reviewer guide](../agents/mergecraft/reviewer.md) for review publication.

## Acceptance evidence

The Tech Lead seeds Acceptance with stable A-IDs and UNVERIFIED rows for multiple cases or rounds. The Builder maps the Build log to those IDs and updates its rows while building. QA records the requested cases and their original evidence in the numbered test report. The Code Reviewer or Tech Lead checks the candidate against those sources and records the verdict and limitations in the review report. The Tech Lead reconciles Acceptance once writers have settled, on resume, before review and before preparing a PR.

In `.flow/plan.md`, write `[plan.md, Build log, A1 run 2](#build-log)` when the entry is labeled A1 run 2. Write `[test-report-3.md, T2](test-report-3.md#cases)` when that sibling report has a Cases heading and a T2 label. A file-aware Markdown viewer can follow the links. In the built-in inspector, use the visible filename and locator to open the corresponding document and find the entry.

Before asking for a Code Reviewer or starting a Tech Lead review, require PASS evidence for each required case on the current full HEAD SHA. Only a dated owner exception recorded in the Acceptance row for that gap and SHA permits proceeding with missing evidence. Missing required coverage blocks PASS unless independently verified on that HEAD or covered by that exception. Only optional or excepted QA cases may overlap review on the same SHA. Reconcile both reports with the clean checkout once both roles settle. Keep links to earlier reports, including untouched cases, and older exceptions as history only.

## Find the current state

Run `git rev-parse HEAD` and `git status --porcelain=v1 --untracked-files=all`. Only live Git identifies the current commit and checkout state. A report or Build log records the SHA it observed and cannot reveal an unrecorded amend.

In `.flow/plan.md`, read `Status:`, the Builder's `Dispatch:`, `Round:`, `Last reviewed SHA:`, `Next:` and the Build log. Read the highest matching QA and review reports. Match a QA report or a `Review type: Reviewer` report to its separate request and the Orca dispatch that ran it. Confirm that dispatch has settled. Match a `Review type: Lead` report to the direct-review round, full SHA and exact path recorded in the plan header. A direct review has no separate request or dispatch. Owner replies supply consent. Resolve conflicts using live Git and published evidence first, then plan status, then `Next:`. Stop before applying a result if the checkout is dirty, a writer is active or unknown, the report's type, SHA or exact path disagrees with its record, or the evidence cannot be traced to that record. For a review, the report's full SHA must also match live HEAD. An older report goes through the changed-HEAD procedure below.

## Update the next action

Use `Next: <who> — <action>; <request, report or Dispatch>` and update it at each dispatch, result or owner wait. For parallel work on one SHA, separate the entries with a semicolon and include each role's SHA, exact report path and dispatch or terminal identity.

| When | Example |
| --- | --- |
| Plan approval | `Next: Owner — approve plan; .flow/plan.md` |
| Building | `Next: Builder — implement and verify; .flow/builder-build-request.md` |
| QA and review running | `Next: QA Tester — e2e on <sha>, .flow/test-report-2.md, dispatch <qa-id>; Code Reviewer — round 2 on <sha>, .flow/review-r2.md, dispatch <review-id>` |
| Direct review | `Next: Tech Lead — direct review round <n> on <full SHA>, .flow/review-r<n>.md` |
| Reviewer consent | `Next: Owner — approve Code Reviewer for round 2 on <sha>; .flow/plan.md` |
| Changes | `Next: Builder — address findings; .flow/review-r1.md` |
| Ship approval | `Next: Owner — approve push and PR for <sha>; .flow/pr.md` |
| Blocked | `Next: Tech Lead — reconcile missing launch receipt; .flow/review-request-r2.md` |

`Next:` points to work. Consent comes from the owner's reply.

## Simulated handoffs

- **Straight path.** Intake records the expected behavior. The owner approves the plan. The Builder commits A and records green Verify on A. The QA Tester records applicable cases in `.flow/test-report-1.md`. The owner consents to round 1 for A, and the Code Reviewer publishes PASS at `.flow/review-r1.md`. The Tech Lead checks the clean checkout at A, settles QA and prepares `.flow/pr.md` for separate push and PR approval.
- **Correction.** Round 1 records CHANGES on A. The same Builder fixes the findings and verifies B. The QA Tester reruns required cases on B unless the owner grants a dated exception for a gap on B. Link `.flow/test-report-1.md` as history. The owner consents to round 2 on B, and the Code Reviewer publishes PASS at `.flow/review-r2.md`.
- **HEAD moves after Verify or PASS.** Keep the previous evidence or verdict with the SHA and scope it covered. Return through the allowed transition to `building`, reassess affected checks, run full Verify on the final HEAD and choose the review path again. An independent round needs fresh owner consent for the new SHA. For a direct review, record the new round in the plan header before reviewing.

## Resume

These examples are simulated. They illustrate the evidence needed to continue.

| Situation | Reconcile before acting |
| --- | --- |
| Tech Lead session lost during Build | Inspect the exact dispatch on its server with `orca orchestration worker-show --dispatch <id>`. Send guidance by dispatch only after it reports the worker live and unsettled. After settlement, send only a deliberate follow-up to the kept-open Builder. Sending to a settled Code Reviewer or QA Tester can reopen that worker and start an unapproved round. |
| Review published before status changed | Check that the checkout is clean and live HEAD equals the report's full `Reviewed SHA`. For `Review type: Reviewer`, match the separate request's `Head SHA` and exact `Report:` path, and confirm the matching Reviewer dispatch has settled. For `Review type: Lead`, match the plan header's recorded round, SHA and exact path. Before direct review, set `Round:` and record `Next: Tech Lead — direct review round <n> on <full SHA>, .flow/review-r<n>.md`. Each report type satisfies only its corresponding record. Stop if the required record is missing or disagrees, or the Reviewer dispatch is unknown or still live. For a lost receipt, follow “Lost Code Reviewer start receipt.” From `built`, use `ass3m set-status review-pass` for PASS or `ass3m set-status changes` for CHANGES. If status is behind, follow the allowed transitions and require green Verify and a settled Builder before `built`. After PASS, settle QA before asking for push or PR approval. |
| Verdict on an old SHA | Keep the report and assess its findings against the new tree. Once the checkout and any writers are reconciled, return through `building` and Verify, then choose the review path again. Record a new direct round or get fresh owner consent for a new independent round on that SHA. The CLI's CHANGES status transition does not check evidence. |
| Lost Code Reviewer start receipt | Recover the owner's reply for the exact round and SHA. Check `orca orchestration request-show` if the request ID is available, the worker list, and the exact worktree and tab. A missing result leaves the start unresolved. Ask the owner if identity is ambiguous, without starting another worker to check. Missing consent or a new SHA requires a new owner reply before a fresh review. |
| Stray `review-2.md` | Keep it as a draft. Check its type, SHA, verdict and exact path against the independent request or direct-review plan entry. If that attempt can still finish, use the publisher on the exact vacant path. Reconcile collisions before changing status. |
| QA `worker_done succeeded` with `Result: FAIL` | The worker finished its assignment. Read the report for the actual result and tested SHA. Confirm a product bug before sending it to the same Builder. |
| Dirty checkout | Stop and identify the changes and any active writer. Recheck HEAD and checkout before applying any verdict. |

Numbered paths use positive ASCII decimal rounds without leading zeros. Count every matching name when choosing the next number, including directories and dangling links. An unreadable highest report is unresolved. The legacy `.flow/review.md` applies only when no numbered review exists.

## Role names and keys

| Display name | Role key |
| --- | --- |
| Tech Lead | `lead` |
| Builder | `builder` |
| QA Tester | `tester` |
| Code Reviewer | `reviewer` |

Use the keys with `ass3m model` and `ass3m start`, `MERGECRAFT_<ROLE>`, `git config mergecraft.<role>` and `models.conf`. Keep role filenames, pane titles, request first lines and `Role:` fields in their existing formats. Review reports still use `Review type: Lead` or `Review type: Reviewer`; QA and review report paths keep their exact spelling.

## AND-14 retrospective

[PR 17](https://github.com/andiez02dev/ass3m/pull/17) recorded a review of `75c02d60f082a8484c53e00da5f2147d7a20039a`. The merge commit was `d229a93a7bde3cf72cb90da896dc0ed250873b34`.

| ID and outcome | Result | Tested SHA | Evidence and scope |
| --- | --- | --- | --- |
| A1 · T5 tracker panel and status | Orca 1.4.313 PASS. Live Orca 1.4.312 BLOCKED. | 1.4.313 used `75c02d60f082a8484c53e00da5f2147d7a20039a`. 1.4.312 has no tested SHA. | [Tracker coverage and blocked host](#tracker-coverage-and-blocked-host) |
| A2 · T1/T2 install and restore | PASS | `75c02d60f082a8484c53e00da5f2147d7a20039a` | [Install and restore coverage](#install-and-restore-coverage) includes fresh link and copy installs, upgrade, repeat install and selected restore. |
| A3 · T2/T3 relink recovery | PASS for relink stages, permissions and occupants in the earlier run. PASS for interruption and pending relink at PR HEAD. | Earlier run `5955574d2c13d29847667c28be63ad91bf444357`. PR HEAD `75c02d60f082a8484c53e00da5f2147d7a20039a`. | [Relink recovery coverage](#relink-recovery-coverage) explains which evidence was reused and which checks ran at PR HEAD. |

Report 15 and review round 2 recorded overall PASS. The live 1.4.312 host gap remains visible with that [historical verdict](#historical-verdict). This retrospective presents the recorded results. Current QA aggregation applies to the cases required for each current run.

### AND-14 source notes

The pilot's `plan.md` lines 60–62 and 80–84 map the acceptance and case IDs. These notes record archive member names and line numbers. Access to the original reports requires the retained private archive.

#### Tracker coverage and blocked host

`test-report-15.md` lines 39 and 46 record the Orca 1.4.313 result and the live 1.4.312 gap. `review-r2.md` line 27 records the limitation.

#### Install and restore coverage

`test-report-15.md` lines 12–14 record the install and restore checks at PR HEAD, including upgrade from `c2b568ef29be71a371a7ab73b4d0d5297b95c9bb`.

#### Relink recovery coverage

`test-report-14.md` lines 13–14 and 24–27 cover relink stages, permissions and occupants at the earlier SHA. The modes and blobs of `install.sh`, `bin/ass3m`, `bin/mergecraft` and `mergecraft/models.conf` were identical at that SHA and PR HEAD. `test-report-15.md` lines 14–16 and 52 record the interruption and pending relink checks at PR HEAD.

#### Historical verdict

`review-r2.md` lines 4–6 and 22–23 record the overall PASS and report context. Whether 1.4.312 was required or waived is unverified.
