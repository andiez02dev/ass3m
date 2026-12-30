# ASS3M

Tiếng Việt: [README.vi.md](README.vi.md).

**Hand a task from Claude to Codex in [Orca](https://github.com/stablyai/orca), then see exactly which commit passed review before you open a PR.**

If you already use coding agents, the work between sessions adds up. You have to pass the plan to the next agent, find the test results, and check whether a fix changed the commit you were about to ship. ASS3M gives each task its own Git worktree and a shared place for the plan, requests, and evidence.

## Why use it?

- **Hand off work without pasting chat history.** By default, Claude plans and reviews while Codex builds and tests. They read task files from the same worktree, and corrections go back to the Builder session that already knows the change. [Configure each role](#models).
- **Know when a review is stale.** A review PASS is tied to a commit SHA. Add a commit after review and that PASS no longer applies. The local `ass3m set-status review-pass` check also requires a clean checkout and a report with no blocking findings.
- **See what needs you across repositories.** The optional [Orca Tracker](#optional-orca-tracker) flags tasks waiting for you. Click a task row to see its next step and review result. Use `ass3m ui` to switch between local repos registered in Orca and inspect plans, reports and screenshots in your browser. These files stay in the worktree’s ignored `.flow/` directory.

## Flow

1. **Intake** — The Tech Lead clarifies the task and records decisions.
2. **Plan** — The Tech Lead defines the scope, acceptance and checks.
3. **Build** — The Builder implements and commits the change.
4. **Verify** — The Builder records checks and the QA Tester records running-app evidence when needed. For multiple cases or rounds, the plan’s [Acceptance table](docs/handoffs.md#acceptance-evidence) shows the result, tested commit and evidence for each criterion.
5. **Review** — The Code Reviewer or Tech Lead records a verdict for the commit.
6. **Ship** — The Tech Lead prepares the PR and asks for approval before pushing or opening it.

See [Handoffs and recovery](docs/handoffs.md) for the records and gates at each stage.

## Skills

[The ASS3M installer](#install) links each bundled skill directory into both `~/.agents/skills/` and `~/.claude/skills/`. Use `./install.sh --copy` to copy the directories instead. No separate install is needed for any bundled skill. [Claude Code](https://code.claude.com/docs/en/skills) discovers personal skills in `~/.claude/skills/`. [Codex](https://learn.chatgpt.com/docs/build-skills) and the [Antigravity CLI](https://antigravity.google/docs/skills/#cli-skill-locations) discover them in `~/.agents/skills/`. ASS3M installs files and the agent decides when to load them, following the role and repo rules.

| When | Bundled skill |
| --- | --- |
| Build, before proposing a fix for a bug, crash, failing test, or slowdown | [`diagnosing-bugs`](skills/diagnosing-bugs/SKILL.md) guides diagnosis. |
| Build, for a new feature or behavior change with an existing test setup | [`tdd`](skills/tdd/SKILL.md) guides test-first implementation. |
| Verify and Review, when choosing checks from the diff | [`scoped-verify`](skills/scoped-verify/SKILL.md) can narrow checks during Builder correction rounds. The Tech Lead or Code Reviewer uses it to validate evidence and choose review checks. The Builder still runs the full plan Verify on final HEAD before final review. |
| Verify through Ship, before claiming success, committing, or opening a PR | [`verification-before-completion`](skills/verification-before-completion/SKILL.md) calls for a fresh relevant check and its observed result. |

Intake and writing the plan need no additional skill. Before dispatch, the [Tech Lead](agents/ass3m/lead.md) reads Orca’s [`orchestration`](https://github.com/stablyai/orca/blob/main/skills/orchestration/SKILL.md) skill to adopt and coordinate workers. [`orca-cli`](https://github.com/stablyai/orca/blob/main/skills/orca-cli/SKILL.md) is available on demand for worktree and terminal operations. If either is missing, use [Orca’s skill setup](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/cli/skills.mdx).

For on-demand QA, set up the tools only for the platform under test. The web path uses Playwright CLI with Chrome, and the mobile path uses Maestro with a device or simulator. Web cases that need Puppeteer use the product worktree’s existing Puppeteer. See [web setup](agents/ass3m/e2e/README.md#web-setup) and [mobile setup](agents/ass3m/e2e/README.md#mobile-setup).

## From plan to pull request

Say a checkout request times out after placing an order. Retrying should return the existing order, but today it creates a duplicate.

1. **Tech Lead** records the expected behavior and checks in `.flow/plan.md`. **Builder** fixes it on the task branch and runs the checks.
2. **QA Tester**, if needed, reproduces the bug or verifies the fix in the running app and saves the evidence. **Code Reviewer** checks the commit and records the verdict. Tech Lead can review small, low-risk changes directly and asks before opening an independent Code Reviewer.
3. **You** read the result and decide whether to approve the push and PR. If the Builder commits another fix first, the old PASS no longer covers the new commit.

## Try it on one task

You’ll need Git, zsh, Python 3, Orca with `orca` on PATH, the agent CLIs for your roles (Claude and Codex by default) signed in through Orca, and Node.js 18+ for `ass3m ui`. See [Install](#install) for options and upgrades.

1. **Install ASS3M.** Keep this checkout for the default link install. To copy the files, use `./install.sh --copy`.
   ```sh
   git clone https://github.com/andiez02dev/ass3m.git ~/ass3m
   cd ~/ass3m
   ./install.sh
   ```

2. **Add `ass3m` to PATH and check the install.**
   ```sh
   export PATH="$HOME/.local/bin:$PATH"
   ass3m --help
   ./install.sh --status
   ```
   Add the `export` line to `~/.zshrc` to keep it for future sessions. `ass3m status` gives the same report for link installs. After `--copy`, run `./install.sh --status` from the ASS3M checkout.

3. **Register your product repo in Orca.** Use a separate Git checkout for your product. Replace `~/code/my-app` with its path.
   ```sh
   cd ~/code/my-app && git rev-parse --verify HEAD
   ```
   Continue only if the check printed a commit from your product repo. If `cd` fails, correct the path and rerun the check. If the repo has no commits, create its first one with `git commit --allow-empty -m "Initial commit"` and rerun the check. Then run these commands in the same terminal.
   ```sh
   orca repo add --path "$PWD"
   orca repo show --repo "path:$PWD"
   ```
   Skip `orca repo add` if Orca already lists the repo. If you add it in the Orca app, use `orca repo show` to confirm it.

4. **Start the task from the product repo.**
   ```sh
   ass3m new fix-checkout-retry
   ```
   Orca creates a linked worktree and a branch using its configured prefix and the repo’s default base (`-b <base>` selects a different base). ASS3M prints `worktree: <path>` and opens one `ASS3M · <folder>` tab with the Tech Lead on the left and an idle Builder on the right. A terminal tracker opens under the Tech Lead when Orca Tracker is inactive. Git ignores `.flow/` through the repo’s `info/exclude`. Both panes wait for you to give the Tech Lead the task. For ticketed tasks, use `TICKET-slug` as described in the [naming policy](agents/ass3m/commit-policy.md#naming).

5. **Give the Tech Lead the task.** In the left pane, describe what happens and what you expect. For example, “Retrying checkout after a timeout creates a second order. The retry should return the existing order. There’s no ticket.” The Tech Lead asks about anything it can’t answer from the code, writes `.flow/plan.md` with `Status: planned`, then hands the plan to the Builder on the right. It asks you before starting each Code Reviewer, pushing, or opening a PR.

6. **Inspect the task locally.**
   ```sh
   ass3m ui
   ```
   In the Console at `http://127.0.0.1:4173`, select your product repo and open `fix-checkout-retry` under **Worktrees** to read `.flow/plan.md`. “No flow plan yet” means the plan is still pending. Press Ctrl-C to stop the Console. See [Commands](#commands) for port and browser options.

## Roles

- **Tech Lead** (`lead`): writes `.flow/plan.md`, starts the Builder automatically, **asks you before every Code Reviewer**, writes `.flow/pr.md` after PASS and asks before push/PR. [Tech Lead rules](agents/ass3m/lead.md).
- **Builder** (`builder`): builds, runs Verify, commits logical changes. [Builder rules](agents/ass3m/builder.md).
- **QA Tester** (`tester`, on demand): runs end-to-end cases or reproduces a reported bug. [QA Tester rules](agents/ass3m/tester.md). For Playwright CLI and Maestro setup, see the [E2E toolset guide](agents/ass3m/e2e/README.md).
- **Code Reviewer** (`reviewer`, fresh session): reviews the diff, reuses valid Builder evidence and runs risk-focused checks with `scoped-verify`. [Code Reviewer rules](agents/ass3m/reviewer.md).
- **Naming and commit policy** (all roles): [Naming and commit policy](agents/ass3m/commit-policy.md).

The Tech Lead keeps private notes outside every repo: a cross-repo lessons file (`~/.agents/ass3m-lessons.md`) and one profile per repo with its environment, Verify and Scoped checks (`~/.agents/ass3m-repos/<repo folder name>.md`, from `agents/ass3m/repo-profile.template.md`); see `lead.md` § Plan and § Lessons. It also orders `.flow/pr.md` for review (§ Finish after PASS).

`agents/AGENTS.md` supplies the shared rules when Claude and Codex use the installed instruction links. It points each ASS3M role to `~/.agents/ass3m/<role>.md` and points agents choosing a new worktree name to the shared naming policy. Each rule lives in one file; `tests/verify_ass3m.py` fails if a moved rule is copied into another.

## Layout
| Path | Installs to |
|---|---|
| `ass3m/` | `~/.orca/ass3m/runtime/` (layout, tracker, Console) and independent settings in `~/.orca/ass3m/models.conf` |
| `agents/AGENTS.md` | `~/.agents/AGENTS.md`, with links at `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md` on a fresh install |
| `agents/ass3m/` | `~/.agents/ass3m/` (role files `<role>.md`, request templates `<role>-request.template.md`, plan, review and repo-profile templates, `commit-policy.md`) |
| `skills/` | `~/.agents/skills/` and `~/.claude/skills/` |
| `bin/ass3m` | `~/.local/bin/ass3m` (link or standalone copy) |

`ass3m/` is installed whole, so it holds only runtime files; `tests/` and the READMEs are not installed.

## Install

To open a layout, register the Git repository in Orca and make Git, zsh, Python 3 and the `orca` CLI available on PATH (`ass3m ui` and the optional Orca Tracker also use Node.js 18 or newer). Configure and sign in to the agent CLIs selected for your roles (Claude and Codex by default, or Antigravity `agy` when configured). Add `~/.local/bin` to PATH for the `ass3m` command. Run the installer from a checkout you intend to keep when using links.

```zsh
./install.sh                         # link to this checkout
./install.sh --copy                  # copy package files
./install.sh --replace-instructions   # back up and replace personal instructions (also accepts --copy)
./install.sh --status                # inspect installed and preserved entries
./install.sh --uninstall             # remove unchanged managed entries
./install.sh --restore <backup-id>    # restore the originals saved by this run
```

Both install modes preserve existing personal instructions at `~/.agents/AGENTS.md`, `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md`, including links. When the shared file is personal, missing agent links stay absent. The installer prints each skip. Other displaced entries are backed up under their original home-relative paths in `~/.ass3m-backups/<backup-id>/`. Use the exact ID printed during installation.

### Upgrade from Mergecraft

**Keep the old checkout in place.** Use a separate, verified release directory for the new installer. Never update a checkout in place while old links point into it. Keep both sources and both plugin versions through the rollback window. The migration supports settled v3 link and copy installs from v0.1.0, v0.6.0 and v0.7.0, including Setup copies where available. v0.2.0 has smoke coverage.

**Already removed v3?** If the old runtime, guides and launchers are gone and removal has finished, run `./install.sh`, `./install.sh --copy` or Setup directly. Skip `--migrate`. This also works after rollback. Keep `~/.ass3m-install/migration.json`, the archives, `~/.mergecraft-install/state.json` and old backup IDs. Before installation, `--status` reports missing native files. Check it again after installation.

Setup Remove can keep the common instructions from a terminal copy. Removal can also keep an edited skill. These files stay personal, even when listed in the old receipt. You can edit or delete them before or after reinstalling. Review old role paths or use `./install.sh --copy --replace-instructions` to back up and replace the instructions. If your personal instructions link into a path the installer needs to change, redirect that link first. For unsafe parents, missing core files or a damaged receipt, save the files and the receipt separately. Inspect the named path and the original release’s `./install.sh --status`. Finish a pending operation with its original source and arguments. Recover verified state before retrying. Do not delete or edit receipts to force installation.

Extract the **new release** with `umask 022`. If its package files are group-writable, extract it again in a fresh directory before starting migration. Leave the old installation in place.

If a v3 copy has group-writable package files from `umask 002`, save your settings and personal files first. Check `./install.sh --status` with the old installer. Only for a clean copy, extract the same verified old release into a fresh directory with `umask 022`, run its `./install.sh --copy` and recheck status before migrating. Keep the backup ID. For links or edited copies, stop and reconcile manually. Changing permissions in place breaks ownership checks.

1. Stop launches, model writers and running Console sessions. Inventory worktrees, tabs, pane handles and scheduled callers (including hooks, scripts, their working directories and accounts). Resolve uncertain or partial launches and pending requests with their owners. Pause only the agreed jobs. Finish any v3 operation with its original installer, source and arguments. An argument list alone cannot identify a source.
2. Securely save the active settings, personal files and each Git or shell origin. For each worktree run `git config --show-origin --show-scope --includes --get-regexp '^(mergecraft|ass3m)\.'` there. Copy role keys from `mergecraft.<role>` to `ass3m.<role>` at the same physical origin and scope, retaining conditional includes, duplicate order and the old keys. For a single direct entry, use `git config --file "$origin" --no-includes --add ass3m.builder "$value"` only after verifying the destination is absent. Resolve conflicts explicitly. Stage `ASS3M_<ROLE>` alongside `MERGECRAFT_<ROLE>` in the actual callers, including temporary command overrides. Never broaden scope or enable worktree config to migrate. Compare `ass3m model <role>` before and after in each checkout. The Console shows the effective Git origin. Reset affects only direct entries, so an included value can remain effective. Use file or environment overrides for roles containing underscores.
3. Update the catalogue package in place as `andiez02dev.ass3m`, reviewing the exact fingerprint if requested. On decline or ambiguity stop and retain the prior installation. Setup shows terminal instructions for legacy or pending installs. Keep existing Tracker folders and grants. Verify only one active, consented local registration. Keep existing development grants separate. Never copy plugin storage or change Orca's database.
4. From the new pinned source run the following, recording the migration ID privately. The installer preserves the mode, stores the original receipt and backup tree and retires the installed `mergecraft` command.

```zsh
./install.sh --migrate
rehash
./install.sh --status
ass3m model builder
ass3m doctor
```

5. Verify role results, Console, Tracker, original worktree paths, Git refs, dispatch IDs, review SHAs and evidence before resuming jobs. Retarget approved jobs in place, preserving IDs, schedules and history. Reconcile edited instructions, profile Verify commands and pending requests manually. Keep the actual checkout basename for profiles. Regenerate only unsubmitted requests at fresh paths after checking dispatch state. Leave historical files alone. Keep backups of the original lessons and profiles. Prepare the account-specific Builder profile and Node shim separately and verify them inside the pane. Keep the old AVD until a separate stopped-device SDK migration is approved. Retire selected old overrides only after parity and an agreed soak period.

**Eligibility.** The installer never evaluates old settings. Use a single-link regular UTF-8 file with LF endings, comments and literal `ROLE_AGENT=value`, `ROLE_MODEL=value`, `ROLE_EFFORT=value` lines. Simple quotes and slash-bearing IDs work. Preserve unsupported shell expressions, links or metadata in a private copy with the original link text and referents. Compare trusted effective values in an isolated equivalent, normalize manually and retry only after reconciling ownership. Keep Lead changes subject to owner approval. The v3 image covers a leaf's device, inode, contents and metadata. For an edited copy the original runtime directory identity and a matching non-config package inventory are required. The package validates names, types, bytes and executable bits, not historical per-file times. Use normal 0755 directories and executables and 0644 package data. Extra ACLs, flags or extended attributes other than macOS provenance require manual handling. Use one local filesystem with exclusive rename, directory sync and working locks. Restart tests cover process loss. Power failure recovery depends on the filesystem.

**Resume.** Inspect `./install.sh --status`. Repeat `./install.sh --migrate` from the same source for forward recovery. During reverse only repeat the matching rollback command. Keep `~/.ass3m-install/migration.intent`, `migration.json`, staging and the archive intact. Never clear locks or reservations by age. If status reports conflicting paths, export both sides to separate vacant destinations and reconcile them before retrying.

### Restore a previous installation

Quiesce the same callers. From the retained new source run `./install.sh --rollback-migration "$migration_id"`. Exact reversal requires unchanged identities, source trees, config, backups and destinations. Later changes, even an equal-byte replacement or native update, can prevent reversal. Keep the newer data and archive. If the original identity cannot be recovered, extract the needed files and seek a reviewed recovery plan. Do not overwrite newer files. Restore Git and environment choices from the per-origin records, verify the original installer status and role outputs, then use Orca's supported version controls and existing editor to reverse the plugin separately. At the same browser origin copy the chosen `ass3m-ui-theme` value back to `mergecraft-ui-theme` for rollback. At a different origin select the theme again.

For a historical v3 backup, verify the archive, ID and paths first. Use the exact recorded timestamp and suffix (32 lowercase hex digits or a historical six-character alphanumeric suffix). A historical ID may lack a ledger. Run from a trusted terminal with a private parent and an unused recovery location.

```zsh
archive="$HOME/.ass3m-backups/migration-$migration_id"
recovery=$(mktemp -d "$HOME/ass3m-recovery.XXXXXXXX") &&
  cp -pPR "$archive/legacy/.mergecraft-backups/$backup_id" "$recovery/"
```

The old receipt is under `legacy/.mergecraft-install/state.json`. A previously absent backup tree stays absent. The independent settings snapshot is `$archive/models.conf`. Inspect extracted files without following links. Relative links can be dormant until restored at the original parent. Use the original installer for legacy restore only after successful reversal. For native IDs use `./install.sh --restore "$backup_id"` on vacant paths or unchanged successors of that run. Native uninstall keeps personal settings.

Uninstall keeps edited copies, unverified entries from previous installers, and instructions needed by personal links. Conflicts print the affected paths and return a nonzero exit code. If the checkout moved or was deleted, use a compatible checkout and retain `~/.ass3m-install/` for ownership and recovery. After interruption retry the same command. If it reports a changed entry, inspect the named live, staged and backup paths before moving anything.

If you loaded the optional Tracker, follow the [Tracker removal steps](#remove-the-tracker).

## Commands
`ass3m` works in any repo registered in Orca. The repo comes from `-r <name|path>` or the current directory.
```zsh
ass3m new FNX-60-prevent-duplicate-invitations [-b base] [-r repo]  # create a worktree and open ASS3M
ass3m open [worktree]                            # open ASS3M in a task worktree; worktree = name from `ass3m ls` or path, default cwd
ass3m track [worktree]                           # tracker in this terminal
ass3m ui [--port <port>] [--no-open]             # local Console with a repo selector (127.0.0.1, default port 4173)
ass3m start [--keep-open] <role> <request.md> [worktree]   # fresh worker for a role; the Code Reviewer only after you approved the round; --keep-open keeps it open after it reports (a second Builder)
ass3m ls [-r repo]                               # worktrees of the current repo (all repos outside one)
ass3m set-status <status> [worktree]             # change the plan's Status line; refuses moves the flow does not allow (no status: list them)
ass3m model <role> [--for cli|worker-start]      # a role's agent command or worker-start flags for this worktree: ASS3M_<ROLE>, git config, else models.conf (see Models)
ass3m status                                     # check link installs (for copy installs, run ./install.sh --status from the checkout)
ass3m doctor                                     # report E2E tools and devices, including booted iOS simulators
```
`ass3m set-status` warns if an older plan lacks `Branch:` and otherwise refuses updates when HEAD is detached or the worktree branch differs from `Branch:`, even at the same SHA.

`ass3m set-status review-pass` requires a clean checkout and a PASS for the full current HEAD SHA with no blocking findings. Each round preserves a new `.flow/review-r<n>.md`. The gate and both Trackers read the highest numbered round, using `.flow/review.md` only when there are no numbered reports.

For a task without a ticket, use a name such as `ass3m new explain-model-selection`. Supply the complete name. ASS3M passes it to Orca, which applies its configured Git branch prefix. See the [naming policy](agents/ass3m/commit-policy.md#naming) for commit and PR examples.

`ass3m open` refuses a repo's main checkout: every task runs in its own linked worktree (`ass3m new <name>`), so its `.flow/` goes away when the worktree is removed.

`ass3m ui` starts the zero-dependency ASS3M Console bound strictly to `127.0.0.1` (default port `4173`; pass `--port 0` for an ephemeral OS port or `--no-open` to skip opening the browser). Use the repository selector beside the repository name to switch among local Git repositories registered in Orca in the same tab. The launch repository is selected by default and remains available when Orca inventory is unavailable. The Console lists the selected repository’s worktrees with live refresh and lets you inspect each worktree's `.flow/plan.md`, numbered review rounds (`.flow/review-r<n>.md`), test reports and `.flow/test/` raster screenshots, and effective role configurations (`ASS3M_<ROLE>`, `git config`, `models.conf`). Use **Models & Roles** to preview and save changes at worktree, repository, machine, or fallback scope. Save and clear controls identify their destination. Machine settings and the displayed `models.conf` file are shared across repositories. **Guides & Rules** shows installed ASS3M instructions and templates. **Doctor & Hygiene** checks the installation and can delete local branches already merged into `main` after confirmation, provided no worktree has the branch checked out.

The default opens one terminal tab with the Tech Lead on the left and an idle Builder on the right. The terminal tracker appears below the Tech Lead when the plugin is unavailable. When a task is ready, the Tech Lead adopts that same Builder pane through orchestration; it does not open a separate Builder tab. Opening the layout starts both CLIs but dispatches no task. The Code Reviewer (and any second Builder) starts as a fresh worker with `ass3m start`, the Code Reviewer only after your consent; a second Builder gets `--keep-open` so it stays open for fixes, the Code Reviewer closes after it reports. The Tech Lead starts the on-demand QA Tester with `ass3m start tester <request-path>`. The request comes from `~/.agents/ass3m/<role>-request.template.md`; its first line must be `Read ~/.agents/ass3m/<role>.md before anything else.`

Claude/Codex/Antigravity accounts are chosen by you in Orca; the flow never picks accounts. Repo rules always win over this flow.

## Optional Orca tracker

Select **ASS3M** in Orca’s right sidebar to see the active worktree’s task, stage, next step and anything waiting for you. The read-only panel names the worktree Orca reports as active across all windows. **Full view** opens the Tracker and keeps the page already open there.

Click **ASS3M** in the status bar or choose **Open ASS3M Tracker** in Orca’s command palette to open the **ASS3M Tracker** editor tab in its own **ASS3M** folder project. The Tracker starts with the repository you last selected and lists tasks that need you across repositories. Use **All worktrees** to see the other repositories, or **New** to create a task in a local Git repository.

**All worktrees** groups tasks by Orca project. Within a project, worktrees share a ticket heading when their plans each have one valid `Ticket:` key in common and one full `Branch:` ref matching the checkout, such as `refs/heads/fix/login`. Open a grouped task and use the repo tabs to see each worktree’s six stages, roles, Git facts and records. **Shared Lead** reads **Not verified** because Orca records no Lead scope across worktrees.

**Needs you** stays visible when you collapse a project or ticket. A plan for another branch or one with ambiguous headers shows its Owner request as read-only. An unavailable checkout keeps its last known active plan request visible until it returns or Tracker confirms removal or replacement. Neither kind of reminder counts toward the status bar. **Nested path** shows workspace identity and live agents only.

Each row shows the task’s stage, agent status, next step and reports. **Passed** requires a PASS in that worktree’s review report for the full current commit SHA. Changes made outside Orca appear on the next 15-second refresh.

When a repository’s primary checkout has a safe `.flow/plan.md` on a named branch, Tracker labels it **Primary checkout**, and **Layout** remains available only for linked worktrees.

Click a task row to open its Task page. The header shows the branch, short HEAD and working tree status. **Waiting for you** and **Next step** show what needs attention. The review line tells you which commit the report covers. Expand **Git details** for full SHAs, the base and workspace IDs.

Select any of the six workflow steps to see its agents, evidence and recent activity. **Now** marks the current stage even when you select another one. Use **Focus** to jump to a terminal, **Open worktree** for an Orca chat or **Open** to read a record in that worktree’s editor. Expand **All sessions** for other sessions and roles without an open session. **Activity history** lists the recorded events individually. Use **‹ Tracker** to return to the list, or select the **ASS3M** folder project to return to the last page while the plugin is running. The role portraits use [DiceBear Pixel Art under CC0 1.0](plugins/ass3m-tracker/assets/sidebar-avatars/LICENSE.md).

Each tracked worktree shows its agents’ live status. Click an agent chip to focus its terminal or, for an Orca chat, open the worktree. The status bar counts each readable task once if its active plan’s `Next:` line starts with `Owner —` (or reads `Next: Owner`), or if any agent is waiting, blocked or failed. The tooltip shows task and agent counts separately. Use **Next agent** in the Tracker or **ASS3M: Jump to next agent that needs you** in the command palette to cycle through panes that need you. Waiting and blocked agents come first, followed by failed agents, oldest first within each group. Finished agents appear as **Done** chips.

### Set up ASS3M from the Orca plugin (macOS)

ASS3M is an independent community project.

1. In Orca, open **Settings → Plugins**, search **Community** for **ASS3M**, and install it. To install from GitHub, run `orca plugin install andiez02dev/ass3m`. Orca lists the requested access and stops. Review it, then run the same command again with the `--approve <fingerprint>` that Orca prints. Open **ASS3M Tracker** from the status bar or command palette after approving the plugin.
2. Review the Setup preview (package version, target paths in your home folder, any personal skills that will be kept, and missing tools). Nothing is written before you click **Set up ASS3M**.
3. Press **Set up ASS3M**, then press **New** to create your first task.

- **Updates and configuration:** Plugin Setup copies files (never links into Orca's plugin folder), keeps your global `AGENTS.md` / `CLAUDE.md` untouched, keeps any same-named personal or edited skill, and keeps your `models.conf` on upgrade. When a newer plugin version arrives, the Tracker shows an **Update ASS3M** notice above the task list.
- **Recovery:** If Setup, Update or Remove stops while processing a file, the Tracker offers **Resume setup** or **Finish removing**. If it stops between files, the choices depend on the `ass3m` command, which Setup adds last and Remove deletes first. When the command is missing and removable files remain, the Tracker offers both **Set up ASS3M** and **Finish removing**. When the command is still there, **Remove ASS3M** stays available under **Setup**, and an unfinished update also shows **Update ASS3M**.
- **Remove:** Open **Setup** in the Tracker footer and press **Remove ASS3M** **before** uninstalling the plugin from Orca, because Orca does not run plugin cleanup on uninstall. If you already uninstalled the plugin, reinstall it and press **Remove ASS3M**. Changed model settings are saved to `~/.ass3m-backups` before removal; global instruction files from an earlier terminal install stay (remove them with `./install.sh --uninstall` from a checkout if desired).
- **Limits:** Setup from the plugin supports macOS and local Git projects only. If you set a custom `CLAUDE_CONFIG_DIR`, add the skills to that folder yourself.

From the checkout you intend to keep (not a task worktree, because editing any file in a loaded checkout can reload the plugin), with Orca 1.4.312 or newer:

```sh
orca plugin inspect . --json
orca plugin dev load . --json
```

If both a development copy and an installed copy are enabled, Orca shows two status bar items; disable one in Settings → Plugins.

If plugins are off, turn them on in Orca Settings → Plugins first. Inspect the access request. The plugin requests `workspace:read` for project, workspace and terminal information and workspace change events, `workspace:write` to open records and focus terminal panes, `agent:read` to list agents and receive their status changes, and `storage:own` to remember interrupted launches and prevent duplicate retries. The `trusted-worker` profile runs Node.js with your account’s access on the host. The worker reads local flow files and invokes the Orca CLI to open its editor tab. Setup, Update and Remove run the bundled installer, which writes to your home folder. To activate, run the approval command printed by Orca with the fingerprint it supplies.

Use **New** to choose a local Git repository, enter a task name and optionally choose a base branch. **Create and open layout** runs the installed `ass3m new` in that repository. **Layout** runs `ass3m open` for the linked worktree in that row or Task page. **Plan** opens its `.flow/plan.md` in Orca. If a launch may have partially completed, check Orca for the worktree and its terminals before continuing from a terminal.

`ass3m new` and `ass3m open` use two panes while Orca reports the Tracker running or idle. Otherwise, a terminal tracker opens below the Tech Lead. You can also run `ass3m track` at any time.

Keep historical `local.mergecraft-tracker` grants separate. Stop the prior development session before loading the new root with `orca plugin dev load . --json`. Review its own fingerprint. Avoid simultaneous development and catalogue registrations.

### Remove the Tracker

1. Unload the development plugin with `orca plugin dev unload local.ass3m --json` (or uninstall the installed copy in Orca Settings → Plugins / `orca plugin uninstall <publisher>.ass3m --json`).
2. If you opened the Tracker tab, remove the **ASS3M** folder project in Orca.
3. Delete the generated folder `<state>/ass3m/ASS3M`, which contains `.gitignore` and the empty `ASS3M Tracker` file. The state directory is `$XDG_STATE_HOME` when set to an absolute path, otherwise `$HOME/.local/state`. Retain legacy folders until the rollback window closes.

## Extend
- **Skill**: add `skills/<name>/` with `SKILL.md` (frontmatter `name: <name>` and a `description`) and `agents/openai.yaml` with its Codex policy (`allow_implicit_invocation: true` so Codex may load it whenever it fits, which every bundled skill uses; `false` only for a skill that must be invoked as `$name`). `./install.sh` links every skill folder.
- **Role**: add `agents/ass3m/<role>.md` opening with `# ASS3M — <Role>`, where the title names the role key with up to one qualifier before it (for example, `# ASS3M — Code Reviewer` for `reviewer`); for a role started from a request (every role but the Tech Lead), `agents/ass3m/<role>-request.template.md` whose first line is `Read ~/.agents/ass3m/<role>.md before anything else.`; three lines `<ROLE>_AGENT/_MODEL/_EFFORT` in `ass3m/models.conf`, and the sentences in `lead.md` that say when the Tech Lead calls it with `ass3m start <role> <request>`.
- **Agent CLI**: branches in `agent_bin` and `agent_flags` in `bin/ass3m` mapping its adapter name to its terminal binary and model/effort flags, plus a Tech Lead startup branch in `ass3m/layout.sh` if the CLI can run the Tech Lead.

`tests/verify_ass3m.py` fails when a role lacks its role file, request template or config lines, or a skill lacks its frontmatter or policy.

## Models
`~/.orca/ass3m/models.conf` holds each role's default agent, model and effort. Supported `<agent>` adapters are `claude`, `codex` and `antigravity` (`agy` is also accepted as an alias and normalized to `antigravity`). In terminal panes (`ass3m model <role>` / `--for cli`), `antigravity` runs `agy --model <model> --effort <effort>`; for `ass3m start` (`--for worker-start`), it passes `--agent antigravity --model <model> --effort <effort>` to Orca. Use base model IDs from `orca agent models --agent antigravity` (not effort-suffixed CLI aliases) when pairing `<model>` with `<effort>`.

To override one role without editing `models.conf`, set `ASS3M_<ROLE>` in the environment or `ass3m.<role>` in `git config` to `<agent>/<model>/<effort>`, top precedence first:

| Level | Command |
|---|---|
| Environment (this command/shell) | `ASS3M_BUILDER=<agent>/<model>/<effort> ass3m ...` (unset or `""` falls through; non-empty malformed values fail fast) |
| Task (this worktree) | `git config --worktree ass3m.builder <agent>/<model>/<effort>`; needs `git config extensions.worktreeConfig true` once per repo |
| Repo (all its worktrees) | `git config --local ass3m.builder <agent>/<model>/<effort>` |
| Machine (every repo) | `git config --global ass3m.builder <agent>/<model>/<effort>` |
| Default (`models.conf`) | `<ROLE>_AGENT`, `<ROLE>_MODEL` and `<ROLE>_EFFORT` in `~/.orca/ass3m/models.conf` |

Clear an exported `ASS3M_<ROLE>` with `unset` (or `ASS3M_<ROLE>=""`), and `git config --unset` with the same level flag goes back to the next level. `ass3m model <role>`, run in a worktree, prints what it resolves to; a value without three parts or an agent without an adapter is refused. The Tech Lead and the Builder pane take their command when the layout opens (the Tech Lead adopts that pane with `worker-start --terminal`, which cannot take `--model` or `--effort`), so a change reaches them only after `ass3m open` again; a role started with `ass3m start` picks it up at once. A Claude Tech Lead loads `lead.md` as its system prompt; a Codex Tech Lead gets an initial prompt to read it, and an Antigravity Tech Lead gets `--prompt-interactive` with the same initial prompt.

Codex CLI 0.180.0 shows a startup warning in Codex panes opened by ASS3M because `-c/--config` is deprecated for `model_reasoning_effort`. The role still runs at its configured effort. ASS3M keeps the override because interactive `codex`, `codex resume` and `codex fork` have no `--effort` option in 0.180.0. Without the override, the account or profile effort can apply instead. Keep `-c` and its value when you add `resume` or `fork` to the command from `ass3m model <role>`. `ass3m start` passes `--effort` to Orca, which builds the Codex command, so a worker opened in a terminal can show the same warning.

To use an existing `ass3m-builder` Codex profile in the Builder pane, link a compatible Node executable at `${XDG_CONFIG_HOME:-$HOME/.config}/ass3m/builder-bin/node`. Keep that directory dedicated to Node. On the next `ass3m open` or `ass3m new`, a Codex Builder will use that Node and `-p ass3m-builder` if its Orca account contains `ass3m-builder.config.toml`. Removing the Node link restores the default launch.

## Test

Run these commands from the repository root.

```sh
for f in install.sh bin/ass3m ass3m/*.sh agents/ass3m/e2e/pw tests/orca-qa/*.zsh; do zsh -n "$f" || exit 1; done
python3 tests/verify_ass3m.py
node --test tests/tracker.test.mjs
node --test tests/agents.test.mjs
node --test tests/setup.test.mjs
node --test tests/ui.test.mjs
node --test tests/e2e-harness.test.mjs
node --test tests/orca-qa.test.mjs
orca plugin validate .
orca plugin check .
orca plugin inspect . --json
orca plugin test . --json
```

Use the [Orca QA runner](tests/orca-qa/README.md) to reproduce the local ASS3M upgrade on a separately approved private desktop.

The Python suite uses Git and zsh in temporary repositories with stub Orca and agent commands. The Tracker worker, agent and Web UI tests use Node's built-in test runner, with temporary Git repositories for the worker and Web UI suites. Manifest validation and plugin checks use the Orca CLI and can run without opening the app. A live build and review round exercises the IDE, account and orchestration integration separately.

The [PR workflow](.github/workflows/verify.yml) cancels superseded runs on the same pull request and runs two jobs in parallel with Node 24.22.2. `Verify (Linux)` on `ubuntu-latest` runs the zsh syntax check, Python suite and Node tests. `Verify (Linux · Orca plugin)` on `ubuntu-24.04` verifies the SHA-256 checksum of the Orca 1.4.312 amd64 package and runs `orca-ide plugin validate`, `orca-ide plugin check`, `orca-ide plugin inspect` and `orca-ide plugin test`. The last command runs the Node suites and the sidebar tests through Orca’s test runner. Check both job results for the tested PR commit.

MIT licensed. `tdd` and `diagnosing-bugs` are from [mattpocock/skills](https://github.com/mattpocock/skills), `verification-before-completion` from [obra/superpowers](https://github.com/obra/superpowers), both MIT; see `THIRD_PARTY_NOTICES.md`.
