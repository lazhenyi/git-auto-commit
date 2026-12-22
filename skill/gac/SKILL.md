---
name: gac
description: Use the `gac` CLI to write AI-generated Conventional Commit messages and commit in git — single commits, split/selective/hunk-level commits, amends, templates, and turn-end agent hooks for Claude Code, Codex and OpenCode. Use when the user mentions gac, git auto commit, "generate a commit message", "commit my changes with AI", splitting a diff into several commits, choosing which files to commit, or installing an auto-commit hook.
---

# gac — git auto commit

`gac` reads the working-tree diff, asks a model for Conventional Commit message(s), stages, and commits. Reach for it whenever the user wants an AI-written commit message, a multi-commit split, or an auto-commit hook installed.

## Operating rules for agents

1. **Prefer `--dry-run` first** when the user only wants to see, review, or tune the message. It touches nothing.
2. **Confirm before committing** unless the user said to commit (`-y`) or the task is an explicitly unattended pipeline. If stdin is not a TTY, `gac` aborts unless `-y` or `--no` is passed.
3. **Read the output as data** when scripting: add `--json` and parse stdout; human logs go to stderr.
4. **Never bypass the safety guard silently.** A merge/rebase/cherry-pick/revert/bisect in progress aborts `gac`; only add `--force` when the user explicitly asks.
5. **Check configuration before blaming the model**: `gac config` shows the resolved value and which layer (`[flag]`, `[environment]`, `[repo]`, `[user]`, `[explicit]`, `[default]`) decided it.

## Quick start

```bash
export GAC_API_KEY=sk-...            # or OPENAI_API_KEY / ANTHROPIC_API_KEY
gac --dry-run                        # preview message, touch nothing
gac                                  # review, confirm, commit
gac -y                               # skip confirmation
gac -y --push                        # commit and push
```

Run inside a git repository. Non-interactive shells refuse to prompt: use `-y` to commit unattended, or `--no` as a CI gate that exits 1 when a commit is pending.

## Pick the right commit mode

| Situation | Command |
| --- | --- |
| Default: commit the whole work tree | `gac -y` |
| Only what is already staged | `gac -s -y` |
| One change should become several commits | `gac --split -y` |
| Model should pick a coherent subset of files, rest stays uncommitted | `gac --select -y` |
| One file mixes unrelated changes; pick hunks inside it | `gac --select --hunks -y` |
| Fold pending changes into HEAD and rewrite its message | `gac --amend -y` |
| Pick files then batch them | `gac --select --split -y` |
| Never prompt, fail if anything is pending (CI) | `gac --no` |

Mode preconditions and conflicts:

- `--select` commits only the listed files; untracked and already-staged files are left alone. If the model selects nothing, `gac` fails instead of committing everything. It prints `Left uncommitted N file(s): ...`; `--json` exposes `uncommitted`.
- `--select --staged` refuses to run when a selected file has unstaged edits (restricted commits take the work-tree version).
- `--hunks` needs an empty index (`git reset` first), cannot combine with `--staged` or `--amend`, and only sees hunks inside the diff budget.
- `--amend` cannot combine with `--split` or `--select`; it warns when HEAD is already pushed.
- `--split` runs the pre-commit hook once per commit, so tools like lint-staged must accept partial staging.

## Shape the message

```bash
gac --lang zh --emoji -y                       # language + emoji prefix
gac --type feat --scope api -y                 # force type / scope
gac --plain -y                                 # drop `type(scope):` prefix
gac --instructions "use module names as scope, never mention ticket numbers" -y
gac --template .gac/commit-template.txt -y     # placeholders: {type} {subject} {body} ...
gac --template-text "[{type}] {subject}" -y
gac --max-diff-chars 80000 -y                  # raise/lower diff budget
gac --fallback -y                              # local heuristic message if the model fails
```

A template controls the whole message: it must contain `{subject}` or `{header}`; static text is never sent to the model, and conventional-commit lint warnings are skipped. `--template-text` wins over `--template` in the same layer. See `references/config-and-templates.md` for every placeholder.

## Ignore noisy paths

```text
# .gacignore at repo root, one glob per line
*.log
fixtures/**
```

Matching files are still committed; only their diff body is omitted from the prompt. Same effect as `--exclude "fixtures/**,*.lock"` and the `exclude` config array.

## Configuration

Precedence: **flags > environment > repo config > user config > defaults**.

```bash
gac init                 # write starter .gac.json in the repo
gac config               # resolved config + deciding layer
gac config --json
```

- Repo config: `.gac.json` or `.git-auto-commit.json`. User defaults: `~/.config/git-auto-commit/config.json` (`$XDG_CONFIG_HOME` respected).
- Keep API keys in env vars; `gac` warns when a repo config contains `apiKey`.
- Providers: any OpenAI-compatible `/chat/completions` endpoint via `GAC_BASE_URL` + `GAC_MODEL` (DeepSeek, Moonshot, OpenRouter, Ollama, gateways), or Anthropic via `--provider anthropic` + `ANTHROPIC_API_KEY`. Auto-detected when the model starts with `claude` or base URL contains `anthropic`.
- Full key list, env vars, and template placeholders: `references/config-and-templates.md`.

## Scripting and CI

```bash
gac --dry-run --json | jq -r '.messages[0].subject'
gac -y --push
```

`--json` writes only JSON to stdout; logs go to stderr. Fields: `root`, `skippedReason`, `plan`, `messages`, `committed`, `uncommitted`, `pushed`, `usage`. On failure stdout is `{"error":{"message","hint","code"}}`. Exit codes: `0` success, `1` runtime failure or `--no` with pending changes, `2` usage error. Full flag and JSON reference: `references/cli-reference.md`.

## Alias and agent hooks

```bash
gac alias install                    # git auto-commit -> gac (default name)
gac alias uninstall [name]

gac hook install                     # Claude Code + Codex + OpenCode, user scope (default)
gac hook install --agent claude --project --select --split
gac hook uninstall --agent all
gac hook status
```

Commit-behaviour flags (`--split`, `--select`, `--emoji`, `--lang`, ...) are baked into the generated hook. Hooks run at turn end, commit only when there are changes, skip merges/rebases/detached HEAD, guard concurrency with `.git/gac-hook.lock`, log to `.git/gac-hook.log`, and never fail the agent turn. Disable temporarily with `GAC_HOOK_DISABLED=1`. Codex requires `[features] hooks = true` (installer warns). Per-agent file paths, scope behaviour, and hook troubleshooting: `references/hooks.md`.

## Troubleshooting

- **Nothing to commit / guard fired**: `--json` shows `skippedReason`. Remove the guard only with `--force` when the user asks.
- **No TTY abort**: add `-y` to commit or `--no` for a failing gate.
- **Auth/model/URL errors**: run `gac config` and check `provider`, `model`, `baseUrl`, `apiKey` layer; add `--debug` for HTTP/retry details.
- **Model answer unusable**: `gac` already retries once with the validation error; `--fallback` switches to a local heuristic message.
- **Windows**: user config resolves under `%USERPROFILE%\.config`; hook paths are Windows-aware, but verify the generated command if the agent runs hooks through `cmd.exe`.
- Full flag list on the machine: `gac --help`.
