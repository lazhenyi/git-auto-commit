# Agent hooks

`gac` can auto-commit at the end of every agent turn: read the diff, commit if there is anything to commit, exit silently otherwise.

```bash
gac hook install                    # all three agents, user scope (default)
gac hook install --agent claude     # just one: claude | codex | opencode | all
gac hook install --agent all --select --split   # bake behaviour flags into the hook
gac hook install --agent codex --project        # only this repository
gac hook install --agent opencode --user
gac hook status
gac hook uninstall --agent all
gac hook uninstall --agent claude --project
```

## Install targets

| Agent | User scope | Project scope | Event |
| --- | --- | --- | --- |
| Claude Code | `~/.claude/settings.json` | `.claude/settings.json` | `Stop` |
| Codex | `~/.codex/hooks.json` | `.codex/hooks.json` | `Stop` |
| OpenCode | `~/.config/opencode/plugins/gac-auto-commit.ts` | `.opencode/plugins/gac-auto-commit.ts` | `session.idle` |

On Windows `~` is `%USERPROFILE%`, and `~/.config` resolves under it.

Installation **merges** instead of overwriting: existing hooks stay, reinstalling replaces only `gac`'s entry, and the original file is copied to `.gac.bak`.

The generated command uses the absolute path of the `gac` executable when `gac` is a standalone binary. When `gac` runs through `node`, the hook falls back to `gac` on `PATH`; `GAC_BIN` overrides the binary path embedded in hooks.

Commit-behaviour flags passed to `hook install` (`--split`, `--select`, `--hunks`, `--emoji`, `--lang`, `--instructions`, `--template`, ...) are baked into the generated hook command. `--strict` makes `hook run` exit non-zero when a commit fails (normally hook runs always exit 0).

Codex needs `[features] hooks = true` in `~/.codex/config.toml`; the installer checks and warns when missing.

## Safety rules

- No changes → no model call, no cost.
- Skipped during merge, rebase, cherry-pick, revert and bisect, and on a detached HEAD.
- `.git/gac-hook.lock` prevents concurrent runs (stale after ten minutes).
- Claude's `stop_hook_active` is respected to avoid recursive hooks.
- Hook runs write nothing to stdout and always exit 0 (unless `--strict`), so a failed commit cannot break the agent turn. Results go to `.git/gac-hook.log`.
- Disable temporarily with `GAC_HOOK_DISABLED=1` without uninstalling.
- Hook command quoting is POSIX-style by default and Windows-aware for paths with spaces. If the agent runs hooks through `cmd.exe` rather than a POSIX shell, verify the generated command once.

## Status and troubleshooting

`gac hook status` lists which agents have gac's hook installed, for user and project scope, and prints the log path.

- **Hook never fires**: confirm `gac hook status`, the agent's hook setting (Codex feature flag), and that the agent's hook system is enabled; check `.git/gac-hook.log`.
- **Gac not found in hook**: hook runs under a limited PATH; install with the standalone binary or set `GAC_BIN` to its absolute path and reinstall.
- **Repeated concurrent runs**: stale `.git/gac-hook.lock` clears after ten minutes; remove it manually only if no gac process is running.
- **Template path**: relative `--template` paths are expanded to absolute at install time; reinstall from the repo if the repo moves.
- **Uninstall**: `gac hook uninstall --agent all` (add `--project` for project-scope installs); only gac's entry is removed.
