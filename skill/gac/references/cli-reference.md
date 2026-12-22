# gac CLI reference

## Commands

```text
gac [options]                   Read the diff, ask the model, commit
gac commit [options]            Same as above
gac init [--force]              Write a starter .gac.json in this repository (--force overwrites)
gac config [--json]             Show resolved configuration (API key masked) and deciding layer
gac alias install [name]        Alias `git <name>` (default: auto-commit) to gac
gac alias uninstall [name]      Remove that alias
gac hook install [options]      Auto-commit after each agent turn
gac hook uninstall [options]    Remove those hooks
gac hook status                 Show which agents have the hook installed
gac hook run --agent <name>     Internal entry point used by the generated hooks
```

## Commit-mode options

| Option | Effect |
| --- | --- |
| `-a, --all` | Commit the whole work tree (default) |
| `-s, --staged` | Commit only what is already staged |
| `--split`, `--batches` | Let the model split the change into several commits |
| `--no-split`, `--no-batches` | Disable split from a lower config layer |
| `--select` | Let the model pick which files to commit now; rest stays uncommitted |
| `--no-select` | Disable select from a lower config layer |
| `--hunks` / `--hunk` | With `--select`: let the model pick individual hunks |
| `--amend` | Rewrite the previous commit instead of adding one |
| `--push` | Push after committing (`-u origin HEAD` when no upstream is set) |

## Model options

| Option | Effect |
| --- | --- |
| `--provider <openai\|anthropic>` | Provider (default `openai`) |
| `--model <name>`, `-m` | e.g. `gpt-4o-mini`, `claude-sonnet-4-5` |
| `--base-url <url>` | OpenAI-compatible endpoint or Anthropic base URL |
| `--api-key <key>` | Override `GAC_API_KEY` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` |
| `--lang <en\|zh\|ja\|ko\|auto>`, `--language` | Output language, default `en`; `auto` follows recent commits |
| `--max-diff-chars <n>` | Diff budget in characters (default 48000) |
| `--max-tokens <n>` | Response budget in tokens (default 2048) |
| `--temperature <n>` | Sampling temperature (default 0.2) |
| `--timeout <ms>`, `--timeout-ms` | Request timeout (default 60000, minimum 1000) |

Defaults: OpenAI base URL and `gpt-4o-mini`. Provider is inferred as `anthropic` when the model starts with `claude` or the base URL contains `anthropic`; also when only `ANTHROPIC_API_KEY` is set.

## Message options

| Option | Effect |
| --- | --- |
| `--emoji`, `--no-emoji` | Prefix subject with an emoji, e.g. `✨ feat: ...` |
| `--plain`, `--conventional` | Drop / keep the `type(scope):` prefix |
| `--type <type>` | Force `feat`/`fix`/`docs`/... for every commit |
| `--scope <scope>` | Force a scope |
| `--instructions <text>` | Extra instructions appended to the system prompt |
| `--template <path>` | Commit template file with `{placeholders}` |
| `--template-text <text>` | Inline commit template |
| `--exclude <glob,...>` | Extra paths whose diff body is omitted (repeatable, comma-separated) |

## Behaviour options

| Option | Effect |
| --- | --- |
| `-y, --yes` | Commit without asking |
| `--no` | Never prompt; exit 1 when there is something to commit |
| `-n, --dry-run` | Print the message, stage and commit nothing |
| `--no-verify` | Pass `--no-verify` to `git commit` |
| `--fallback` | Build a heuristic message locally if the model call fails |
| `--no-progress` | Hide elapsed-time and token/cost line |
| `--force` | Commit even during merge/rebase/cherry-pick/revert/bisect |
| `--json` | Machine-readable JSON on stdout (logs to stderr) |
| `-d, --debug` | Show HTTP and retry details |
| `--config <path>` | Use a specific config file instead of layered defaults |
| `-v, --version` | Print version |
| `-h, --help` | Print help |

Boolean flags accept `=true`/`=false` (also `1/0`, `yes/no`, `on/off`), e.g. `--split=false`.

## Interactive confirmation

When prompted, answer `e` to edit the message in `$EDITOR`. Every message of a `--split` plan can be edited. In `--json` mode the prompt goes to stderr so stdout stays parseable.

## Providers

| Provider | Configuration |
| --- | --- |
| OpenAI | `GAC_API_KEY=sk-...` (defaults) |
| DeepSeek | `GAC_BASE_URL=https://api.deepseek.com/v1` `GAC_MODEL=deepseek-chat` |
| Moonshot | `GAC_BASE_URL=https://api.moonshot.cn/v1` `GAC_MODEL=moonshot-v1-8k` |
| OpenRouter | `GAC_BASE_URL=https://openrouter.ai/api/v1` `GAC_MODEL=...` |
| Ollama | `GAC_BASE_URL=http://127.0.0.1:11434/v1` `GAC_MODEL=qwen2.5-coder` `GAC_API_KEY=ollama` |
| Anthropic | `--provider anthropic` `ANTHROPIC_API_KEY=sk-ant-...` |
| Self-hosted gateway | `GAC_BASE_URL=http://127.0.0.1:<port>/v1` `GAC_MODEL=<model>` |

## Environment variables

`GAC_API_KEY`, `GAC_BASE_URL`, `GAC_MODEL`, `GAC_PROVIDER`, `GAC_LANGUAGE`, `GAC_MAX_DIFF_CHARS`, `GAC_INSTRUCTIONS`, `GAC_EXCLUDE` (comma-separated), `GAC_TEMPERATURE`, `GAC_MAX_TOKENS`, `GAC_TIMEOUT_MS`, `GAC_SPLIT`, `GAC_SELECT`, `GAC_EMOJI`, `GAC_NO_VERIFY`, `GAC_FALLBACK`, `GAC_PUSH`, `GAC_TEMPLATE`, `GAC_TEMPLATE_FILE`, `GAC_DEBUG`, `GAC_HOOK_DISABLED=1`.

Also read: `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, and `GAC_BIN` (overrides the binary path embedded in generated hooks). `GAC_PRICE_INPUT` / `GAC_PRICE_OUTPUT` (USD per million tokens) enable a cost estimate on the timing line.

## JSON output

Success:

```json
{
  "root": "/repo",
  "skippedReason": null,
  "plan": [{ "type": "feat", "subject": "add retry", "files": ["src/a.ts"] }],
  "messages": [{ "subject": "feat: add retry", "body": "..." }],
  "committed": [{ "sha": "4f2a9c1", "subject": "feat: add retry", "files": ["src/a.ts"] }],
  "uncommitted": [],
  "pushed": false,
  "usage": { "inputTokens": 1820, "outputTokens": 76 }
}
```

`skippedReason`, `uncommitted` and `usage` are always present (`null` or `[]` when empty). On failure stdout is `{"error":{"message","hint","code"}}`. Exit codes: `0` success, `1` runtime failure or `--no` with pending changes, `2` usage error.

## Pipeline (for debugging)

1. Guard: merge/rebase/cherry-pick/revert/bisect or unresolved conflicts abort before any model call (`--force` overrides). Detached HEAD is refused; skipped when nothing changed.
2. Collect: `git status --porcelain -z`, `git diff HEAD`, untracked files and symlinks as `new file` patches; a repo with no commits diffs against the empty tree.
3. Budget: lockfiles, `dist/`, `node_modules/`, `.gacignore` and `exclude` paths are listed by name only; the remaining budget is shared per file so one big file cannot starve the rest.
4. Prompt: branch, last ten commit subjects, file stats, diff, strict JSON-only instruction; `--hunks` labels every hunk `[hunk N]`.
5. Validate: JSON extracted from prose/fences, type aliases normalised, subjects trimmed/limited, scopes lower-cased, paths must exist in the real change set, forgotten files appended to the last commit; one repair call shows the model its error before giving up.
6. Render and commit: plan rendered through the template; default stages everything, `--split` uses per-file pathspecs, `--select` stages chosen files only, `--hunks` applies chosen hunks to the index with `git apply --cached`.

## Limitations

- Text diffs only; binary files appear by name.
- `--split` triggers pre-commit hooks once per commit; partial-staging tools may fail.
- No rebase support; only new commits or `--amend`.
- Commit quality depends on the model; tune `--max-diff-chars` for cost/context.
