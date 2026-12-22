# Configuration and templates

## Precedence and files

**flags > environment > repository config > user config > defaults**

| Layer | Location |
| --- | --- |
| Repository config | `.gac.json` or `.git-auto-commit.json` at repo root |
| Repository ignore | `.gacignore` at repo root, one glob per line |
| User config | `~/.config/git-auto-commit/config.json` (`$XDG_CONFIG_HOME` respected) |
| Explicit config | `--config <path>` bypasses the layered defaults |

`gac init [--force]` writes a starter `.gac.json`. `gac config` prints every resolved value with its deciding layer: `[flag]`, `[environment]`, `[repo]`, `[user]`, `[explicit]`, or `[default]`; `gac config --json` is machine-readable. Unknown keys are ignored with a warning on stderr.

Keep API keys in environment variables — if a repo config contains `apiKey`, `gac` warns because the file may be committed.

## Config keys

Config files accept the same keys:

| Key | Type | Default | Notes |
| --- | --- | --- | --- |
| `provider` | `openai` \| `anthropic` | `openai` | |
| `baseUrl` | string | provider default | trailing slashes stripped |
| `model` | string | `gpt-4o-mini` (OpenAI) | |
| `apiKey` | string | from env | avoid in repo config |
| `temperature` | number | `0.2` | |
| `maxTokens` | number | `2048` | |
| `timeoutMs` | number | `60000` | minimum `1000` |
| `language` | `en` \| `zh` \| `ja` \| `ko` \| `auto` | `en` | `auto` follows recent commit subjects |
| `maxDiffChars` | number | `48000` | diff budget |
| `split` | boolean | `false` | |
| `select` | boolean | `false` | |
| `emoji` | boolean | `false` | |
| `noVerify` | boolean | `false` | |
| `typeStyle` | `conventional` \| `plain` | `conventional` | `plain` = no `type:` prefix |
| `instructions` | string | `""` | extra model instructions |
| `template` | string | — | inline template, wins over `templateFile` in same layer |
| `templateFile` | string | — | path resolved against repo root; absolute and `~/` work |
| `exclude` | string[] | `[]` | globs whose diff bodies are omitted |
| `fallback` | boolean | `false` | heuristic message when model call fails |
| `stagedOnly` | boolean | `false` | |
| `amend` | boolean | `false` | |
| `hunks` | boolean | `false` | |
| `progress` | boolean | `true` | |
| `push` | boolean | `false` | |

`template` and `templateFile` describe the same thing: the highest layer that sets either wins; inline text wins within that layer.

### Starter `.gac.json`

```json
{
  "provider": "openai",
  "model": "gpt-4o-mini",
  "language": "en",
  "maxDiffChars": 48000,
  "split": false,
  "select": false,
  "emoji": false,
  "exclude": ["fixtures/**"],
  "instructions": "use module names as scope, never mention ticket numbers"
}
```

## `.gacignore`

```text
# one glob per line
*.log
fixtures/**
```

Matching paths are still committed; only their diff body is omitted from the prompt — exactly like `exclude`. Built-in defaults already omit lockfiles, `dist/`, `node_modules/` and similar generated paths by name.

## Templates

Templates are plain text with placeholders. Pass a file (`--template .gac/commit-template.txt`, recommended) or inline text (`--template-text "[{type}] {subject}"`). The template must contain `{subject}` or `{header}`.

```text
{header}

{body}

Signed-off-by: {author} <{email}>
Refs: {branch} {date}
```

| Placeholder | Value |
| --- | --- |
| `{type}` | `feat`, `fix`, `docs`, ... |
| `{scope}` | Scope without parentheses, or empty |
| `{scopeParens}` | `(api)` or empty |
| `{subject}` | Model's subject line without type prefix |
| `{header}` | Default `type(scope): subject` line (honours `--plain` and `--emoji`) |
| `{body}` | Model's body, or empty |
| `{breaking}` | `!` for breaking changes, otherwise empty |
| `{emoji}` | Type emoji plus a space, or empty |
| `{author}` / `{email}` | `git config user.name` / `user.email` |
| `{branch}` | Current branch |
| `{date}` | Local date `YYYY-MM-DD` |

Template semantics:

- Static text is never asked from the model; the model receives the template and fills the fields, so it will not repeat trailers/footers.
- A template controls the whole message: `--plain` and `--emoji` only affect `{header}` and `{emoji}`, and conventional-commit lint warnings are skipped.
- Empty `()` or `[]` left by an empty scope are removed; unknown placeholders stay untouched.
- Paths in `templateFile` / `--template` resolve against the repository root (absolute and `~/` also work). When installing agent hooks, relative paths become absolute, so a user-scope hook with a relative template path is tied to the repository it was installed from — `gac hook install` warns about it.
- Errors: missing file suggests checking the path or using `--template-text`; template without `{subject}`/`{header}` is a usage error (exit 2).
