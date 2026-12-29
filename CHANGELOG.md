# Changelog

See [GitHub Releases](https://github.com/andiez02dev/ass3m/releases) for earlier versions.

## 0.8.0 (unreleased)

- **Breaking change.** The runtime, role files, launcher, Git keys and environment variables now use ASS3M. Keep your old checkout and follow the [upgrade and rollback instructions](README.md#upgrade-from-mergecraft) before updating. Existing installations require an explicit terminal migration.
- Console saves personal settings separately from the runtime. Tracker keeps its published identity and can reopen a registered legacy editor.

## 0.7.0

- The read-only **ASS3M** panel in Orca’s right sidebar shows the current worktree’s stage, agents, review and QA status. Open the full Tracker from the panel to act on a task. [#44](https://github.com/andiez02dev/ass3m/pull/44)
- The Tracker task page puts the six workflow steps in one place. Select a step to see its agents, evidence and recent activity. **All sessions**, **Activity history** and **Git details** remain available on the page. [#46](https://github.com/andiez02dev/ass3m/pull/46)
- ASS3M continues to pass each role’s configured reasoning effort. Interactive Codex 0.180.0 can warn that `-c model_reasoning_effort=…` is deprecated. The override stays in place because the interactive, resume and fork commands have no `--effort` option in that version. [#45](https://github.com/andiez02dev/ass3m/pull/45)
- Role guides specify how to clean up verification resources, and Ubuntu pull-request CI runs the Orca plugin checks. [#42](https://github.com/andiez02dev/ass3m/pull/42) [#43](https://github.com/andiez02dev/ass3m/pull/43)

### Upgrade from 0.6.0

**Orca.** In **Settings → Plugins**, open **Update needs review** for ASS3M and approve the new sidebar panel. Orca keeps 0.6.0 running until you approve. Open the Tracker and select **Update ASS3M** to update the local runtime and keep your model settings.

**Terminal.** Save your previous revision, local changes and active `~/.orca/mergecraft/models.conf` before upgrading. In your ASS3M checkout, set `release_ref` to `v0.7.0` or the full commit SHA for that release, then run:

```sh
git fetch --tags origin
git switch --detach "$release_ref"
```

For an existing **linked** install, use the same checkout. Git keeps edits to its `mergecraft/models.conf` because the packaged file is identical between 0.6.0 and 0.7.0. Finish the upgrade and check the installation:

```sh
./install.sh
./install.sh --status
```

For an existing **copied** install with an untouched runtime, run `./install.sh --copy` and `./install.sh --status`. If you edited the copied runtime or its model settings, move the old runtime into a newly created backup directory first. Carry its settings into the candidate checkout, then install and check the new copy:

```sh
backup_dir=$(mktemp -d "$HOME/.orca/mergecraft-0.6.0.XXXXXXXX") &&
mv "$HOME/.orca/mergecraft" "$backup_dir/mergecraft" &&
cp "$backup_dir/mergecraft/models.conf" mergecraft/models.conf &&
./install.sh --copy &&
./install.sh --status
```

Keep the saved runtime and any backup ID the installer prints. Reconcile any other runtime edits from that copy. For a different checkout or rollback, see the [upgrade and recovery guide](https://github.com/andiez02dev/ass3m/blob/v0.7.0/README.md#upgrade-from-mergecraft).

### Known limits

- **Activity history** keeps up to 50 agent status changes per tracked worktree in memory. It starts when the Tracker observes the worktree, and the agent history and finished-session role associations reset when Orca or the plugin restarts. Git commits and `.flow` file timestamps come from the worktree.
- Plugin Setup supports local Git projects on macOS. If you use a custom `CLAUDE_CONFIG_DIR`, install the skills there yourself. Release checks cover Orca 1.4.324 and Linux package CI on 1.4.312. Signed-in agents, Setup on Linux and the automatic update after 12 hours are outside the upgrade checks.
- Run **Remove ASS3M** before uninstalling the Orca plugin if you want to remove files installed by Setup. Edited role guides can block Setup or Remove, and a manually copied runtime can be retained. If you enable both a development copy and an installed copy, you may see two **ASS3M** status items.
- A new task may show **Plan file unsafe** until its plan exists.
