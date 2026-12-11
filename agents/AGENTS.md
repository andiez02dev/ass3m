# Verification

- Never claim work is done, fixed, or passing until you have run the relevant check (tests, typecheck, build, or exercising the real feature) in this session and seen it succeed.
- Report the command you ran and its result. If a check fails or could not be run, say so plainly instead of claiming success.

# Git push

- Before any `git push`, tell the user in chat what you will push (repository, branch, remote and commits) and wait for their explicit confirmation there. Push only after they confirm; never treat silence as consent.

# Skills

- Bug, crash, failing test, or slowdown: use the `diagnosing-bugs` skill before proposing a fix.
- New feature or behavior change with a test setup available: use the `tdd` skill.
- In Codex, when using the shared engineering skills imported from Claude/Cursor, read `~/.agents/docs/harness/codex.md` once per session if it exists (optional, not part of this repo) for tool and model mappings.

# Mergecraft

Mergecraft role instructions apply when the prompt names a Mergecraft role or the worktree has `.flow/plan.md`. Then read your role file before anything else: `~/.agents/mergecraft/<role>.md`, the role name in lowercase (a Claude Lead opened by `layout.sh` already has it as its system prompt). One task = one worktree = one branch; hand-offs go through files in `.flow/` at the worktree root (ignored by git), never through chat paste. The repo's own AGENTS.md wins on any conflict (branch lifetime, checks, push rules). If your role is unclear, ask.

When choosing a name for `mergecraft new`, follow `~/.agents/mergecraft/commit-policy.md` § Naming even before a Mergecraft role or plan is active.
