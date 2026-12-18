<p align="center"><img src="assets/mergecraft-banner.png" alt="Mergecraft: plan with Claude, build with Codex, and review the commit you actually ship. Lead plans, Builder codes, Review checks HEAD, Ship opens the PR." /></p>

# Mergecraft

Tiếng Việt: [README.vi.md](README.vi.md).

**Plan with Claude, build with Codex, and review the commit you actually ship.** Mergecraft puts both agents in one [Orca](https://github.com/stablyai/orca) tab, with a Git worktree for each task.

[![Orca showing Claude as Lead on the left, Codex as Builder in the middle and the Mergecraft Tracker showing two worktrees building on the right](docs/orca-mergecraft.png)](docs/orca-mergecraft.png)

*Left to right — Lead, Builder and the optional [Tracker panel](#optional-orca-tracker). Use **Plan** for the active worktree. Click the screenshot for full size.*

## From plan to pull request

```mermaid
flowchart LR
    L[Lead] -->|Plan| B[Builder]
    B -->|Run app if needed| T[Tester]
    T -->|Results| R[Reviewer or Lead]
    B -->|Commit + checks| R
    R -->|Changes via Lead| B
    R -->|PASS on HEAD| A{Your approval}
    A -->|Push and open| P[PR]
```

For changes that need an independent Reviewer, the Builder checks the plan once before coding. The Lead asks before each fresh Reviewer session. For small, low-risk changes the Lead can review directly.

## Why Mergecraft vs Superpowers or gstack?

| Choose | When your priority is |
| --- | --- |
| [Superpowers](https://github.com/obra/superpowers) | Teaching an agent a repeatable development process, from brainstorming and planning to test-driven development. |
| [gstack](https://github.com/garrytan/gstack) | Running specialized workflows for product planning, browser QA, code review and shipping. |
| **Mergecraft** | Coordinating Claude and Codex in Orca and checking that the reviewed commit is still the one in your worktree. |

- **Cross-model handoffs.** Claude plans and reviews. Codex builds and tests. [Change the model for one role](#models) without changing the others.
- **No workflow files in your diff.** Each worktree keeps its plan, requests and reports in `.flow/`. If needed, Mergecraft adds `/.flow/` to Git’s local `info/exclude` and leaves the project’s `.gitignore` untouched.
- **A PASS tied to a commit.** Commit a fix after review and the old PASS no longer matches. Even with the right SHA, uncommitted changes or a blocking finding prevent `review-pass`.
- **Orca integration.** Open a worktree, reuse the Builder pane for corrections and follow progress across tasks from the Tracker. Without the plugin, the tracker runs below the Lead.

## Roles

- **Lead** (`layout.sh`): writes `.flow/plan.md`, starts the Builder automatically, **asks you before every Reviewer**, writes `.flow/pr.md` after PASS and asks before push/PR. Rules: [`agents/mergecraft/lead.md`](agents/mergecraft/lead.md).
- **Builder**: builds, runs Verify, commits logical changes. Rules: [`agents/mergecraft/builder.md`](agents/mergecraft/builder.md).
- **Tester** (on demand): runs end-to-end cases or reproduces a reported bug. [Tester rules](agents/mergecraft/tester.md) For Playwright CLI and Maestro setup, see the [E2E toolset guide](agents/mergecraft/e2e/README.md).
- **Reviewer** (fresh session): reviews the diff, reuses valid Builder evidence and runs risk-focused checks with `scoped-verify`. Rules: [`agents/mergecraft/reviewer.md`](agents/mergecraft/reviewer.md).
- **Naming and commit policy** (all roles): [`agents/mergecraft/commit-policy.md`](agents/mergecraft/commit-policy.md).

The Lead keeps private notes outside every repo: a cross-repo lessons file (`~/.agents/mergecraft-lessons.md`) and one profile per repo with its environment, Verify and Scoped checks (`~/.agents/mergecraft-repos/<repo folder name>.md`, from `agents/mergecraft/repo-profile.template.md`); see `lead.md` § Plan and § Lessons. It also orders `.flow/pr.md` for review (§ Finish after PASS).

`agents/AGENTS.md` supplies the shared rules when Claude and Codex use the installed instruction links. It points each Mergecraft role to `~/.agents/mergecraft/<role>.md` and points agents choosing a new worktree name to the shared naming policy. Each rule lives in one file; `tests/verify_mergecraft.py` fails if a moved rule is copied into another.

## Layout
| Path | Installs to |
|---|---|
| `mergecraft/` | `~/.orca/mergecraft/` (layout, tracker, Web UI in `ui/`, `models.conf`) |
| `agents/AGENTS.md` | `~/.agents/AGENTS.md`, with links at `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md` on a fresh install |
| `agents/mergecraft/` | `~/.agents/mergecraft/` (role files `<role>.md`, request templates `<role>-request.template.md`, plan, review and repo-profile templates, `commit-policy.md`) |
| `skills/` | `~/.agents/skills/` and `~/.claude/skills/` |
| `bin/mergecraft` | `~/.local/bin/mergecraft` (short commands, see below) |

`mergecraft/` is installed whole, so it holds only runtime files; `tests/` and the READMEs are not installed.

## Install

To open a layout, register the Git repository in Orca and make Git, zsh, Python 3 and the `orca` CLI available on PATH (`mergecraft ui` and the optional Orca Tracker also use Node.js 18 or newer). Configure and sign in to the agent CLIs selected for your roles (Claude and Codex by default, or Antigravity `agy` when configured). Add `~/.local/bin` to PATH for the `mergecraft` command. Run the installer from a checkout you intend to keep when using links.

```zsh
./install.sh                         # link to this checkout
./install.sh --copy                  # copy package files
./install.sh --replace-instructions   # back up and replace personal instructions (also accepts --copy)
./install.sh --status                # inspect installed and preserved entries
./install.sh --uninstall             # remove unchanged managed entries
./install.sh --restore <backup-id>    # restore the originals saved by this run
```

Both install modes preserve existing personal instructions at `~/.agents/AGENTS.md`, `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md`, including links. When the shared file is personal, missing agent links stay absent. The installer prints each skip. Other displaced entries are backed up under their original home-relative paths in `~/.mergecraft-backups/<backup-id>/`. Use the exact ID printed during installation.

### Restore a previous installation

To return to personal settings, run `./install.sh --uninstall`, then `./install.sh --restore <backup-id>`. Restore also works directly over an unchanged entry installed by the selected run. It restores only that run’s displaced entries and keeps the backup. For older backups it restores recognized entries into vacant paths.

Uninstall keeps edited copies, unverified entries from previous installers, and instructions needed by personal links. Conflicts print the affected paths and return a nonzero exit code. If the checkout moved or was deleted, use a compatible checkout and retain `~/.mergecraft-install/` for ownership and recovery. After interruption retry the same command. If it reports a changed entry, inspect the named live, staged and backup paths before moving anything.

If you loaded the optional Tracker, unload it with `orca plugin dev unload local.mergecraft-tracker --json`.

## Commands
`mergecraft` works in any repo registered in Orca. The repo comes from `-r <name|path>` or the current directory.
```zsh
mergecraft new FNX-60-prevent-duplicate-invitations [-b base] [-r repo]  # create a worktree and open Mergecraft
mergecraft open [worktree]                            # open Mergecraft in a task worktree; worktree = name from `mergecraft ls` or path, default cwd
mergecraft track [worktree]                           # tracker in this terminal
mergecraft ui [--port <port>] [--no-open]             # local Web UI dashboard for this repo (127.0.0.1, default port 4173)
mergecraft start [--keep-open] <role> <request.md> [worktree]   # fresh worker for a role; the Reviewer only after you approved the round; --keep-open keeps it open after it reports (a second Builder)
mergecraft ls [-r repo]                               # worktrees of the current repo (all repos outside one)
mergecraft set-status <status> [worktree]             # change the plan's Status line; refuses moves the flow does not allow (no status: list them)
mergecraft model <role> [--for cli|worker-start]      # a role's agent command or worker-start flags for this worktree: MERGECRAFT_<ROLE>, git config, else models.conf (see Models)
mergecraft status                                     # install links
mergecraft doctor                                     # report E2E tools and devices
```
`mergecraft set-status review-pass` requires a clean checkout and a PASS for the full current HEAD SHA with no blocking findings. Each round preserves a new `.flow/review-r<n>.md`. The gate and both Trackers read the highest numbered round, using `.flow/review.md` only when there are no numbered reports.

For a task without a ticket, use a name such as `mergecraft new explain-model-selection`. Supply the complete name. Mergecraft passes it to Orca, which applies its configured Git branch prefix. See the [naming policy](agents/mergecraft/commit-policy.md#naming) for commit and PR examples.

`mergecraft open` refuses a repo's main checkout: every task runs in its own linked worktree (`mergecraft new <name>`), so its `.flow/` goes away when the worktree is removed.

`mergecraft ui` starts the zero-dependency Mergecraft Console bound strictly to `127.0.0.1` (default port `4173`; pass `--port 0` for an ephemeral OS port or `--no-open` to skip opening the browser). It lists all worktrees of the current Git repository with live SSE refresh and lets you inspect each worktree's `.flow/plan.md`, numbered review rounds (`.flow/review-r<n>.md`), test reports and `.flow/test/` raster screenshots, and effective role configurations (`MERGECRAFT_<ROLE>`, `git config`, `models.conf`). Use **Models & Roles** to preview and save changes at worktree, repository, machine, or fallback scope. **Guides & Rules** shows installed Mergecraft instructions and templates. **Doctor & Hygiene** checks the installation and can delete local branches already merged into `main` after confirmation, provided no worktree has the branch checked out.

The default opens one terminal tab with the Lead on the left and an idle Builder on the right. The terminal tracker appears below the Lead when the plugin is unavailable. When a task is ready, the Lead adopts that same Builder pane through orchestration; it does not open a separate Builder tab. Opening the layout starts both CLIs but dispatches no task. The Reviewer (and any second Builder) starts as a fresh worker with `mergecraft start`, the Reviewer only after your consent; a second Builder gets `--keep-open` so it stays open for fixes, the Reviewer closes after it reports. The Lead starts the on-demand Tester with `mergecraft start tester <request-path>`. The request comes from `~/.agents/mergecraft/<role>-request.template.md`; its first line must be `Read ~/.agents/mergecraft/<role>.md before anything else.`

Bundled skills: `scoped-verify`, `verification-before-completion`, `tdd`, `diagnosing-bugs`. `orchestration`/`orca-cli` come with Orca. Claude/Codex/Antigravity accounts are chosen by you in Orca; the flow never picks accounts. Repo rules always win over this flow.

## Optional Orca tracker

Click **Mergecraft** in the status bar to see the selected worktree’s phase and open the right-sidebar tracker. The panel lists linked Mergecraft worktrees for the selected repository, in stable alphabetical order. The selected worktree is highlighted in place. Selecting a primary checkout shows its repository’s linked worktrees. Choose **All worktrees** for the cross-repository list, including from Home. Each row shows the worktree name, plan phase and tester status. Click a worktree name to open it. **Passed** (status bar: **Review passed**) requires a PASS in that worktree’s review file for its full current commit SHA. Selection changes refresh immediately. Edits made outside Orca appear on the next 15-second refresh. The tracker reads the first 16 KiB of each plan. Git identifies linked worktrees by their separate Git and common directories.

Each tracked worktree shows its agents’ live status. Click an agent chip to focus its terminal. The status bar counts agents that are waiting, blocked or failed across all tracked worktrees. A collapsible **Agents** bar summarizes active counts and expands to list agents that need attention or are working, while **Next** stays visible on the bar. Use **Next** or **Mergecraft: Jump to next agent that needs you** in the Command Palette to cycle through panes that need you. Waiting and blocked agents come first, followed by failed agents, oldest first within each group. Finished agents appear as **Done** chips.

From the checkout you intend to keep, with Orca 1.4.312 or newer:

```sh
orca plugin inspect plugins/mergecraft-tracker --json
orca plugin dev load plugins/mergecraft-tracker --json
```

If plugins are off, turn them on in Orca Settings → Plugins first. Inspect the access request. The plugin requests `workspace:read` for project, workspace and terminal information and workspace change events, `workspace:write` to open plans and focus terminal panes, `agent:read` to list agents and receive their status changes, and `storage:own` to remember interrupted launches and prevent duplicate retries. The `trusted-worker` profile runs Node.js with your account’s access on the host. The worker reads local flow files and invokes the Orca CLI to open its own panel. To activate, run the approval command printed by Orca with the fingerprint it supplies. When updating from an earlier release, approve the new fingerprint to grant agent access.

With a local Git worktree selected, use **New** to enter a task name and an optional base branch. **Create and open layout** runs the installed `mergecraft new` in that repository. **Layout** runs `mergecraft open` for the selected linked worktree, and **Plan** opens its existing `.flow/plan.md` in Orca. If a launch may have partially completed, check Orca for the worktree and its terminals before continuing from a terminal.

When your installed launcher includes this change, `mergecraft new` and `mergecraft open` use two panes while Orca reports the tracker running or idle. An absent, disabled or unavailable tracker gets the usual terminal pane. Use `mergecraft track` at any time. To remove the local plugin, run `orca plugin dev unload local.mergecraft-tracker --json`.

## Extend
- **Skill**: add `skills/<name>/` with `SKILL.md` (frontmatter `name: <name>` and a `description`) and `agents/openai.yaml` with its Codex policy (`allow_implicit_invocation: true` so Codex may load it whenever it fits, which every bundled skill uses; `false` only for a skill that must be invoked as `$name`). `./install.sh` links every skill folder.
- **Role**: add `agents/mergecraft/<role>.md` opening with `# Mergecraft — <Role>`; for a role started from a request (every role but the Lead), `agents/mergecraft/<role>-request.template.md` whose first line is `Read ~/.agents/mergecraft/<role>.md before anything else.`; three lines `<ROLE>_AGENT/_MODEL/_EFFORT` in `mergecraft/models.conf`, and the sentences in `lead.md` that say when the Lead calls it with `mergecraft start <role> <request>`.
- **Agent CLI**: branches in `agent_bin` and `agent_flags` in `bin/mergecraft` mapping its adapter name to its terminal binary and model/effort flags, plus a Lead startup branch in `mergecraft/layout.sh` if the CLI can run the Lead.

`tests/verify_mergecraft.py` fails when a role lacks its role file, request template or config lines, or a skill lacks its frontmatter or policy.

## Models
`mergecraft/models.conf` holds each role's default agent, model and effort. Supported `<agent>` adapters are `claude`, `codex` and `antigravity` (`agy` is also accepted as an alias and normalized to `antigravity`). In terminal panes (`mergecraft model <role>` / `--for cli`), `antigravity` runs `agy --model <model> --effort <effort>`; for `mergecraft start` (`--for worker-start`), it passes `--agent antigravity --model <model> --effort <effort>` to Orca. Use base model IDs from `orca agent models --agent antigravity` (not effort-suffixed CLI aliases) when pairing `<model>` with `<effort>`.

To override one role without editing `models.conf`, set `MERGECRAFT_<ROLE>` in the environment or `mergecraft.<role>` in `git config` to `<agent>/<model>/<effort>`, top precedence first:

| Level | Command |
|---|---|
| Environment (this command/shell) | `MERGECRAFT_BUILDER=<agent>/<model>/<effort> mergecraft ...` (unset or `""` falls through; non-empty malformed values fail fast) |
| Task (this worktree) | `git config --worktree mergecraft.builder <agent>/<model>/<effort>`; needs `git config extensions.worktreeConfig true` once per repo |
| Repo (all its worktrees) | `git config --local mergecraft.builder <agent>/<model>/<effort>` |
| Machine (every repo) | `git config --global mergecraft.builder <agent>/<model>/<effort>` |
| Default (`models.conf`) | `<ROLE>_AGENT`, `<ROLE>_MODEL` and `<ROLE>_EFFORT` in `~/.orca/mergecraft/models.conf` |

Clear an exported `MERGECRAFT_<ROLE>` with `unset` (or `MERGECRAFT_<ROLE>=""`), and `git config --unset` with the same level flag goes back to the next level. `mergecraft model <role>`, run in a worktree, prints what it resolves to; a value without three parts or an agent without an adapter is refused. The Lead and the Builder pane take their command when the layout opens (the Lead adopts that pane with `worker-start --terminal`, which cannot take `--model` or `--effort`), so a change reaches them only after `mergecraft open` again; a role started with `mergecraft start` picks it up at once. A Claude Lead loads `lead.md` as its system prompt; a Codex Lead gets an initial prompt to read it, and an Antigravity Lead gets `--prompt-interactive` with the same initial prompt.

To use an existing `mergecraft-builder` Codex profile in the Builder pane, link a compatible Node executable at `${XDG_CONFIG_HOME:-$HOME/.config}/mergecraft/builder-bin/node`. Keep that directory dedicated to Node. On the next `mergecraft open` or `mergecraft new`, a Codex Builder will use that Node and `-p mergecraft-builder` if its Orca account contains `mergecraft-builder.config.toml`. Removing the Node link restores the default launch.

## Test

Run these commands from the repository root.

```sh
for f in install.sh bin/mergecraft mergecraft/*.sh agents/mergecraft/e2e/pw; do zsh -n "$f" || exit 1; done
python3 tests/verify_mergecraft.py
node --test tests/tracker.test.mjs
node --test tests/agents.test.mjs
node --test tests/ui.test.mjs
node --test tests/e2e-harness.test.mjs
orca plugin validate plugins/mergecraft-tracker
orca plugin check plugins/mergecraft-tracker
orca plugin test plugins/mergecraft-tracker
```

The Python suite uses Git and zsh in temporary repositories with stub Orca and agent commands. The Tracker worker, agent and Web UI tests use Node's built-in test runner, with temporary Git repositories for the worker and Web UI suites. Plugin validation, mount checks and panel tests need the Orca CLI and its bundled `orca/testing` module. They run headlessly with a mock host and require no running Orca app, agent sign-in or plugin activation. A live build and review round exercises the IDE, account and orchestration integration separately.

The [PR workflow](.github/workflows/verify.yml) cancels superseded runs on the same pull request and runs two jobs in parallel with Node 24.22.2: `Verify (Linux)` on `ubuntu-latest` runs the zsh syntax check, Python suite and Node tests, and `Verify (macOS · Orca plugin)` on `macos-15` uses the checksum-pinned Orca 1.4.312 arm64 bundle to run `orca plugin validate`, `orca plugin check` and `orca plugin test`. Check both job results for the tested PR commit.

MIT licensed. `tdd` and `diagnosing-bugs` are from [mattpocock/skills](https://github.com/mattpocock/skills), `verification-before-completion` from [obra/superpowers](https://github.com/obra/superpowers), both MIT; see `THIRD_PARTY_NOTICES.md`.
