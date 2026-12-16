# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.3.0] - 2026-12-16

### Added

- `--amend`: rewrite the previous commit with the pending changes, using its message as context.
- `--select --hunks`: let the model choose individual hunks. The diff labels every hunk with
  `[hunk N]`, and the selection is applied to the index with `git apply --cached`, leaving the
  remaining hunks in the work tree.
- `.gacignore`: repository-level globs whose diff bodies are omitted from the prompt.
- `gac config` now reports which layer decided every value (`[flag]`, `[environment]`, `[repo]`,
  `[user]`, `[explicit]`, `[default]`).
- Elapsed time and token usage after every model call, plus a cost estimate driven by
  `GAC_PRICE_INPUT` / `GAC_PRICE_OUTPUT`; `--no-progress` hides the line.
- `install.ps1`: PowerShell installer that verifies `SHA256SUMS`, installs under
  `%LOCALAPPDATA%\Programs\gac` and updates the user `PATH`.
- Every message of a `--split` plan can now be edited in `$EDITOR`, not just single commits.
- The release workflow publishes to npm with provenance; CI runs Biome and a coverage pass and
  tests on Node 26.

### Changed

- The diff budget is shared per file instead of being spent in path order, so one large file can no
  longer starve the files after it.
- The merge/rebase guard moved into `runAutoCommit`, so `gac` and the agent hooks behave the same;
  `--force` overrides it.
- Unresolved conflicts are refused before any model call.
- A metadata-only change (file mode) now produces an explicit note instead of an empty diff.
- `--split` warns when a pre-commit hook is installed, because it runs once per commit.
- Biome replaces ad-hoc style checks (`npm run lint`, `npm run format`).

### Fixed

- An unusable model answer triggers one repair call that shows the model its validation error
  instead of failing the whole run.
- `--max-tokens` is documented in `--help` and the README.
- Unexpected errors no longer print a stack trace unless `--debug` is given.

## [0.2.1] - earlier

- Custom commit templates (`--template`, `--template-text`, `templateFile`).
- Agent hooks for Claude Code, Codex and OpenCode.
