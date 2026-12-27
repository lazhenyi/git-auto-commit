import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "../src/cli.ts";
import { editMessage, editMessages } from "../src/commit.ts";
import { repoRoot } from "../src/git.ts";
import { makeRepo, openAiReply, planReply, runCli, startFakeServer } from "./helpers.ts";

const MODEL_FLAGS = ["--model", "fake-1", "--api-key", "test-key", "--lang", "en"];

test("commits everything with an AI-written conventional message", async () => {
  const server = await startFakeServer(() =>
    planReply({
      commits: [{ type: "feat", subject: "add greeting", body: "Explain why.", breaking: false }],
    }),
  );
  const repo = makeRepo();
  try {
    repo.write("hello.txt", "hello world\n");
    repo.write("README.md", "# demo\n");
    repo.git("add", "README.md");

    const result = await runCli(["--yes", "--base-url", server.baseUrl, ...MODEL_FLAGS], { cwd: repo.path });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(repo.subjects().at(-1), "feat: add greeting");
    assert.equal(repo.git("log", "-1", "--pretty=%b"), "Explain why.");
    assert.equal(repo.status(), "");
    assert.equal(repo.commitCount(), 2);

    const prompt = String((server.requests[0]?.body.messages as { content: string }[])[1]?.content);
    assert.match(prompt, /hello world/);
    assert.match(prompt, /README\.md/);
    assert.match(prompt, /Unified diff/);
    assert.deepEqual(server.requests[0]?.body.response_format, { type: "json_object" });
  } finally {
    await server.close();
  }
});

test("--dry-run prints the message and leaves the repository untouched", async () => {
  const server = await startFakeServer(() => planReply({ commits: [{ type: "fix", subject: "repair thing" }] }));
  const repo = makeRepo();
  try {
    repo.write("a.txt", "content\n");
    const before = repo.commitCount();
    const result = await runCli(["--dry-run", "--yes", "--base-url", server.baseUrl, ...MODEL_FLAGS], {
      cwd: repo.path,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /fix: repair thing/);
    assert.match(result.stdout, /Dry run/);
    assert.equal(repo.commitCount(), before);
    assert.equal(repo.status(), "?? a.txt");
    assert.equal(server.requests.length, 1);
  } finally {
    await server.close();
  }
});

test("--split produces one commit per file group", async () => {
  const server = await startFakeServer(() =>
    planReply({
      commits: [
        { type: "feat", subject: "add api", files: ["src/api.ts"] },
        { type: "docs", subject: "document api", files: ["README.md"] },
      ],
    }),
  );
  const repo = makeRepo();
  try {
    repo.write("src/api.ts", "export const api = 1;\n");
    repo.write("README.md", "# api\n");

    const result = await runCli(["--split", "--yes", "--base-url", server.baseUrl, ...MODEL_FLAGS], {
      cwd: repo.path,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(repo.subjects(), ["chore: initial commit", "feat: add api", "docs: document api"]);
    assert.equal(repo.status(), "");

    const head = repo.git("rev-parse", "HEAD");
    const parent = repo.git("rev-parse", "HEAD~1");
    assert.deepEqual(repo.filesIn(head), ["README.md"]);
    assert.deepEqual(repo.filesIn(parent), ["src/api.ts"]);
  } finally {
    await server.close();
  }
});

test("--staged commits only the index and leaves the work tree alone", async () => {
  const server = await startFakeServer(() => planReply({ commits: [{ type: "feat", subject: "add a" }] }));
  const repo = makeRepo();
  try {
    repo.write("a.txt", "aaa\n");
    repo.write("b.txt", "bbb\n");
    repo.git("add", "a.txt");

    const result = await runCli(["--staged", "--yes", "--base-url", server.baseUrl, ...MODEL_FLAGS], {
      cwd: repo.path,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(repo.subjects().at(-1), "feat: add a");
    assert.equal(repo.status(), "?? b.txt");

    const prompt = String((server.requests[0]?.body.messages as { content: string }[])[1]?.content);
    assert.match(prompt, /a\.txt/);
    assert.doesNotMatch(prompt, /bbb/);
  } finally {
    await server.close();
  }
});

test("a clean work tree exits successfully without calling the model", async () => {
  const server = await startFakeServer(() => planReply({ commits: [{ type: "chore", subject: "never" }] }));
  const repo = makeRepo();
  try {
    const result = await runCli(["--yes", "--base-url", server.baseUrl, ...MODEL_FLAGS], { cwd: repo.path });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Nothing to commit/);
    assert.equal(server.requests.length, 0);
  } finally {
    await server.close();
  }
});

test("a missing API key fails with an actionable hint", async () => {
  const repo = makeRepo();
  const result = await runCli(["--yes"], { cwd: repo.path });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /No API key/);
  assert.match(result.stderr, /GAC_API_KEY/);
});

test("--json keeps stdout machine-readable", async () => {
  const server = await startFakeServer(() => planReply({ commits: [{ type: "feat", subject: "add x" }] }));
  const repo = makeRepo();
  try {
    repo.write("x.txt", "x\n");
    const result = await runCli(["--json", "--dry-run", "--yes", "--base-url", server.baseUrl, ...MODEL_FLAGS], {
      cwd: repo.path,
    });
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout) as {
      plan: { type: string; subject: string }[];
      messages: { subject: string }[];
      skippedReason: string;
      uncommitted: unknown[];
      usage: unknown;
    };
    assert.equal(payload.skippedReason, "dry-run");
    assert.equal(payload.messages[0]?.subject, "feat: add x");
    assert.equal(payload.plan[0]?.type, "feat");
    assert.deepEqual(payload.uncommitted, []);
    assert.equal(payload.usage, null);
    assert.match(result.stderr, /Reading changes/);
  } finally {
    await server.close();
  }
});

test("init writes a config file and config reports the resolved settings", async () => {
  const repo = makeRepo();

  const init = await runCli(["init"], { cwd: repo.path });
  assert.equal(init.status, 0, init.stderr);
  const configPath = join(repo.path, ".gac.json");
  assert.ok(existsSync(configPath));

  const again = await runCli(["init"], { cwd: repo.path });
  assert.match(again.stderr, /already exists/);

  const forced = await runCli(["init", "--force"], { cwd: repo.path });
  assert.equal(forced.status, 0, forced.stderr);

  const config = await runCli(["config", "--json", "--api-key", "abcdefghijkl"], { cwd: repo.path });
  assert.equal(config.status, 0, config.stderr);
  const resolved = JSON.parse(config.stdout) as Record<string, unknown>;
  assert.equal(resolved.apiKey, "abcd…ijkl");
  assert.equal(resolved.language, "en");
  assert.equal(resolved.select, false);
  assert.match(String(resolved.endpoint), /chat\/completions/);
  assert.ok(Array.isArray(resolved.exclude));
});

test("flags override repository config, which overrides defaults", async () => {
  const server = await startFakeServer(() => planReply({ commits: [{ type: "chore", subject: "noop" }] }));
  const repo = makeRepo();
  try {
    repo.write("x.txt", "x\n");
    writeFileSync(
      join(repo.path, ".gac.json"),
      JSON.stringify({ model: "from-repo", temperature: 0.9 }),
      "utf8",
    );

    const fromRepo = await runCli(["--dry-run", "--yes", "--base-url", server.baseUrl, "--api-key", "k"], {
      cwd: repo.path,
    });
    assert.equal(fromRepo.status, 0, fromRepo.stderr);
    assert.equal(server.requests[0]?.body.model, "from-repo");
    assert.equal(server.requests[0]?.body.temperature, 0.9);

    const fromFlag = await runCli(
      ["--dry-run", "--yes", "--base-url", server.baseUrl, "--api-key", "k", "--model", "from-flag"],
      { cwd: repo.path },
    );
    assert.equal(fromFlag.status, 0, fromFlag.stderr);
    assert.equal(server.requests[1]?.body.model, "from-flag");
  } finally {
    await server.close();
  }
});

test("unknown options and unknown commands fail with exit code 2", async () => {
  const repo = makeRepo();
  const badFlag = await runCli(["--nope"], { cwd: repo.path });
  assert.equal(badFlag.status, 2);
  assert.match(badFlag.stderr, /Unknown option/);

  const badCommand = await runCli(["deploy"], { cwd: repo.path });
  assert.equal(badCommand.status, 2);
  assert.match(badCommand.stderr, /Unknown command/);
});

test("the alias subcommand installs and removes git auto-commit", async () => {
  const repo = makeRepo();
  const home = mkdtempSync(join(tmpdir(), "gac-home-"));
  const env = { HOME: home, XDG_CONFIG_HOME: home };

  const install = await runCli(["alias", "install"], { cwd: repo.path, env });
  assert.equal(install.status, 0, install.stderr);

  const value = await runCli(["alias", "install"], { cwd: repo.path, env });
  assert.equal(value.status, 0);

  const configFile = join(home, ".gitconfig");
  assert.match(readFileSync(configFile, "utf8"), /auto-commit = !?gac/);

  const uninstall = await runCli(["alias", "uninstall"], { cwd: repo.path, env });
  assert.equal(uninstall.status, 0, uninstall.stderr);
  assert.doesNotMatch(readFileSync(configFile, "utf8"), /auto-commit/);
});

test("a repository without commits can still be committed to", async () => {
  const server = await startFakeServer(() =>
    planReply({ commits: [{ type: "feat", subject: "first commit" }] }),
  );
  const repo = makeRepo({ initialCommit: false });
  try {
    repo.write("first.txt", "hello\n");
    const result = await runCli(["--yes", "--base-url", server.baseUrl, ...MODEL_FLAGS], {
      cwd: repo.path,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(repo.subjects().at(-1), "feat: first commit");
    const firstPrompt = (server.requests[0]?.body.messages as { content: string }[])[1]?.content ?? "";
    assert.match(firstPrompt, /first\.txt/);
  } finally {
    await server.close();
  }
});

test("--fallback commits a heuristic message when the model keeps failing", async () => {
  const server = await startFakeServer(() => ({ status: 500, raw: "boom" }));
  const repo = makeRepo();
  try {
    repo.write("notes.txt", "some notes\n");
    const result = await runCli(
      ["--fallback", "--yes", "--base-url", server.baseUrl, ...MODEL_FLAGS],
      { cwd: repo.path, env: { GAC_RETRY_DELAY_MS: "1" } },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(repo.subjects().at(-1), "chore: update a.txt".replace("a.txt", "notes.txt"));
    assert.equal(repo.status(), "");
  } finally {
    await server.close();
  }
});

test(
  "a failing pre-commit hook is reported, and --no-verify bypasses it",
  { skip: process.platform === "win32" ? "needs a POSIX pre-commit hook" : false },
  async () => {
  const server = await startFakeServer(() => planReply({ commits: [{ type: "feat", subject: "hook test" }] }));
  const repo = makeRepo();
  try {
    repo.write("h.txt", "hook\n");
    const hook = join(repo.path, ".git/hooks/pre-commit");
    writeFileSync(hook, "#!/bin/sh\necho 'lint failed' >&2\nexit 1\n", "utf8");
    chmodSync(hook, 0o755);

    const blocked = await runCli(["--yes", "--base-url", server.baseUrl, ...MODEL_FLAGS], {
      cwd: repo.path,
    });
    assert.equal(blocked.status, 1);
    assert.match(blocked.stderr, /git commit failed/);
    assert.match(blocked.stderr, /--no-verify/);
    assert.equal(repo.subjects().at(-1), "chore: initial commit");

    const bypassed = await runCli(
      ["--yes", "--no-verify", "--base-url", server.baseUrl, ...MODEL_FLAGS],
      { cwd: repo.path },
    );
    assert.equal(bypassed.status, 0, bypassed.stderr);
    assert.equal(repo.subjects().at(-1), "feat: hook test");
  } finally {
    await server.close();
  }
});

test("--push publishes the new commit to the upstream", async () => {
  const server = await startFakeServer(() => planReply({ commits: [{ type: "feat", subject: "push me" }] }));
  const repo = makeRepo();
  const remote = mkdtempSync(join(tmpdir(), "gac-remote-"));
  try {
    repo.git("init", "--bare", "-q", remote);
    repo.git("remote", "add", "origin", remote);
    repo.write("p.txt", "push\n");

    const result = await runCli(
      ["--yes", "--push", "--base-url", server.baseUrl, ...MODEL_FLAGS],
      { cwd: repo.path },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Pushed/);
    assert.equal(repo.git("--git-dir", remote, "log", "-1", "--all", "--pretty=%s"), "feat: push me");
  } finally {
    await server.close();
  }
});

test("lock files are listed but their diff bodies are excluded", async () => {
  const server = await startFakeServer(() => planReply({ commits: [{ type: "build", subject: "update lock" }] }));
  const repo = makeRepo();
  try {
    repo.write("pnpm-lock.yaml", "LOCKFILE_SECRET_CONTENT\n");
    repo.write("src/app.ts", "export const app = 1;\n");
    const result = await runCli(["--dry-run", "--yes", "--base-url", server.baseUrl, ...MODEL_FLAGS], {
      cwd: repo.path,
    });
    assert.equal(result.status, 0, result.stderr);
    const prompt = String((server.requests[0]?.body.messages as { content: string }[])[1]?.content);
    assert.match(prompt, /pnpm-lock\.yaml/);
    assert.doesNotMatch(prompt, /LOCKFILE_SECRET_CONTENT/);
    assert.match(prompt, /export const app/);
  } finally {
    await server.close();
  }
});

test("language auto-detect follows the repository history", async () => {
  const server = await startFakeServer(() => planReply({ commits: [{ type: "feat", subject: "新增功能" }] }));
  const repo = makeRepo();
  try {
    repo.git("commit", "-q", "--allow-empty", "-m", "feat: 新增登录页");
    repo.git("commit", "-q", "--allow-empty", "-m", "fix: 修复崩溃问题");
    repo.write("zh.txt", "中文内容\n");
    const result = await runCli(
      ["--dry-run", "--yes", "--lang", "auto", "--base-url", server.baseUrl, "--model", "fake-1", "--api-key", "k"],
      { cwd: repo.path },
    );
    assert.equal(result.status, 0, result.stderr);
    const system = String((server.requests[0]?.body.messages as { content: string }[])[0]?.content);
    assert.match(system, /简体中文/);
    assert.match(result.stdout, /feat: 新增功能/);
  } finally {
    await server.close();
  }
});

test("--split refuses to split files that have unstaged edits on top of staged ones", async () => {
  const server = await startFakeServer(() =>
    planReply({
      commits: [
        { type: "feat", subject: "add a", files: ["a.txt"] },
        { type: "feat", subject: "add b", files: ["b.txt"] },
      ],
    }),
  );
  const repo = makeRepo();
  try {
    repo.write("a.txt", "staged a\n");
    repo.write("b.txt", "staged b\n");
    repo.git("add", "a.txt", "b.txt");
    repo.write("a.txt", "later edit\n");

    const result = await runCli(
      ["--staged", "--split", "--yes", "--base-url", server.baseUrl, ...MODEL_FLAGS],
      { cwd: repo.path },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /Cannot split/);
    assert.equal(repo.commitCount(), 2);
    assert.equal(repo.git("show", "HEAD:a.txt"), "staged a");
    assert.equal(readFileSync(join(repo.path, "a.txt"), "utf8"), "later edit\n");
    assert.equal(repo.status(), "M a.txt");
  } finally {
    await server.close();
  }
});

test("non-ASCII and space-containing paths survive the whole pipeline", async () => {
  const server = await startFakeServer(() =>
    planReply({ commits: [{ type: "docs", subject: "更新中文文档" }] }),
  );
  const repo = makeRepo();
  try {
    repo.write("文档.md", "旧内容\n");
    repo.write("my notes.txt", "old\n");
    repo.git("add", ".");
    repo.git("commit", "-q", "-m", "chore: track files");
    repo.write("文档.md", "新内容\n");
    repo.write("my notes.txt", "new\n");

    const dry = await runCli(
      ["--dry-run", "--yes", "--base-url", server.baseUrl, "--model", "fake-1", "--api-key", "k", "--lang", "zh"],
      { cwd: repo.path },
    );
    assert.equal(dry.status, 0, dry.stderr);
    const prompt = (server.requests[0]?.body.messages as { content: string }[])[1]?.content ?? "";
    assert.match(prompt, /文档\.md/);
    assert.match(prompt, /my notes\.txt/);
    assert.doesNotMatch(prompt, /\\346\\226\\207/);

    const real = await runCli(
      ["--yes", "--base-url", server.baseUrl, "--model", "fake-1", "--api-key", "k", "--lang", "zh"],
      { cwd: repo.path },
    );
    assert.equal(real.status, 0, real.stderr);
    assert.equal(repo.subjects().at(-1), "docs: 更新中文文档");
    assert.equal(repo.status(), "");
  } finally {
    await server.close();
  }
});

test("a non-interactive run without --yes refuses to commit", async () => {
  const server = await startFakeServer(() => planReply({ commits: [{ type: "feat", subject: "never" }] }));
  const repo = makeRepo();
  try {
    repo.write("x.txt", "x\n");
    const result = await runCli(["--base-url", server.baseUrl, ...MODEL_FLAGS], { cwd: repo.path });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Aborted/);
    assert.equal(repo.commitCount(), 1);
    assert.equal(repo.status(), "?? x.txt");
  } finally {
    await server.close();
  }
});

test("the default language is English, even when history is Chinese", async () => {
  const server = await startFakeServer(() => planReply({ commits: [{ type: "feat", subject: "add English subject" }] }));
  const repo = makeRepo();
  try {
    repo.git("commit", "-q", "--allow-empty", "-m", "feat: 新增登录页");
    repo.git("commit", "-q", "--allow-empty", "-m", "fix: 修复崩溃问题");
    repo.write("a.txt", "hello\n");
    const result = await runCli(["--dry-run", "--yes", "--base-url", server.baseUrl, "--model", "fake-1", "--api-key", "k"], {
      cwd: repo.path,
    });
    assert.equal(result.status, 0, result.stderr);
    const system = String((server.requests[0]?.body.messages as { content: string }[])[0]?.content);
    assert.match(system, /in English/);
    assert.doesNotMatch(system, /简体中文/);
  } finally {
    await server.close();
  }
});

test("already-staged deletions do not break staging or split commits", async () => {
  const server = await startFakeServer(() =>
    planReply({
      commits: [
        { type: "refactor", subject: "drop the placeholder binary", files: ["src/main.rs"] },
        { type: "feat", subject: "add util", files: ["util.txt"] },
      ],
    }),
  );
  const repo = makeRepo();
  try {
    repo.write("src/main.rs", "fn main() {}\n");
    repo.git("add", ".");
    repo.git("commit", "-q", "-m", "chore: add placeholder");
    repo.git("rm", "-q", "src/main.rs");
    repo.write("util.txt", "util\n");

    const result = await runCli(
      ["--split", "--yes", "--base-url", server.baseUrl, ...MODEL_FLAGS],
      { cwd: repo.path },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(repo.subjects().slice(-2), [
      "refactor: drop the placeholder binary",
      "feat: add util",
    ]);
    assert.equal(repo.status(), "");
    assert.deepEqual(repo.filesIn(repo.git("rev-parse", "HEAD~1")), ["src/main.rs"]);
  } finally {
    await server.close();
  }
});

test("plain deletion staging works without --split too", async () => {
  const server = await startFakeServer(() =>
    planReply({ commits: [{ type: "chore", subject: "remove old file" }] }),
  );
  const repo = makeRepo();
  try {
    repo.write("old.txt", "gone\n");
    repo.git("add", "old.txt");
    repo.git("commit", "-q", "-m", "chore: add old file");
    repo.git("rm", "-q", "old.txt");

    const result = await runCli(["--yes", "--base-url", server.baseUrl, ...MODEL_FLAGS], {
      cwd: repo.path,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(repo.subjects().at(-1), "chore: remove old file");
    assert.equal(repo.status(), "");
  } finally {
    await server.close();
  }
});

test("--select --split commits only the chosen batches and leaves the rest untouched", async () => {
  const server = await startFakeServer(() =>
    planReply({
      commits: [
        { type: "feat", subject: "add a", files: ["src/a.ts"] },
        { type: "docs", subject: "write readme", files: ["README.md"] },
      ],
    }),
  );
  const repo = makeRepo();
  try {
    repo.write("src/a.ts", "export const a = 1;\n");
    repo.write("README.md", "# demo\n");
    repo.write("scratch.md", "wip\n");

    const result = await runCli(
      ["--select", "--split", "--yes", "--base-url", server.baseUrl, ...MODEL_FLAGS],
      { cwd: repo.path },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(repo.subjects().slice(-2), ["feat: add a", "docs: write readme"]);
    assert.equal(repo.status(), "?? scratch.md");
    assert.match(result.stdout, /Left uncommitted 1 file\(s\): scratch\.md/);

    const prompt = String((server.requests[0]?.body.messages as { content: string }[])[0]?.content);
    assert.match(prompt, /Omit files/);
  } finally {
    await server.close();
  }
});

test("--select --fallback leaves all changes untouched when the model fails", async () => {
  const server = await startFakeServer(() => ({ status: 500, raw: "boom" }));
  const repo = makeRepo();
  try {
    repo.write("a.txt", "a\n");
    repo.write("b.txt", "b\n");
    repo.git("add", "a.txt");
    const before = repo.status();
    const count = repo.commitCount();

    const result = await runCli(
      ["--select", "--fallback", "--yes", "--base-url", server.baseUrl, ...MODEL_FLAGS],
      { cwd: repo.path, env: { GAC_RETRY_DELAY_MS: "1" } },
    );
    assert.equal(result.status, 1, result.stderr);
    assert.equal(repo.commitCount(), count);
    assert.equal(repo.status(), before);
  } finally {
    await server.close();
  }
});

test(
  "--select treats pathspec metacharacters in filenames literally",
  { skip: process.platform === "win32" ? "Windows does not allow '*' in filenames" : false },
  async () => {
    const server = await startFakeServer(() =>
      planReply({ commits: [{ type: "fix", subject: "update literal file", files: ["*"] }] }),
    );
    const repo = makeRepo();
    try {
      repo.write("*", "before\n");
      repo.write("b.txt", "before\n");
      repo.git("add", "--all");
      repo.git("commit", "-q", "-m", "chore: add files");
      repo.write("*", "after\n");
      repo.write("b.txt", "after\n");

      const result = await runCli(
        ["--select", "--yes", "--base-url", server.baseUrl, ...MODEL_FLAGS],
        { cwd: repo.path },
      );
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(repo.filesIn("HEAD"), ["*"]);
      assert.equal(repo.status(), "M b.txt");
      assert.equal(repo.git("diff", "--cached", "--name-only"), "");
      assert.equal(repo.git("diff", "--name-only"), "b.txt");
    } finally {
      await server.close();
    }
  },
);

test(
  "--select preserves glob pathspec matching inside Git hooks",
  { skip: process.platform === "win32" ? "needs a POSIX pre-commit hook" : false },
  async () => {
    const server = await startFakeServer(() =>
      planReply({ commits: [{ type: "feat", subject: "add text", files: ["selected.txt"] }] }),
    );
    const repo = makeRepo();
    try {
      repo.write("selected.txt", "selected\n");
      repo.write("other.txt", "other\n");
      const hook = join(repo.path, ".git/hooks/pre-commit");
      writeFileSync(
        hook,
        "#!/bin/sh\ntest \"$(git diff --cached --name-only -- '*.txt')\" = selected.txt\n",
        "utf8",
      );
      chmodSync(hook, 0o755);

      const result = await runCli(
        ["--select", "--yes", "--base-url", server.baseUrl, ...MODEL_FLAGS],
        { cwd: repo.path },
      );
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(repo.filesIn("HEAD"), ["selected.txt"]);
      assert.equal(repo.status(), "?? other.txt");
    } finally {
      await server.close();
    }
  },
);

test("--select alone picks one file and reports the rest as uncommitted (JSON)", async () => {
  const server = await startFakeServer(() =>
    planReply({ commits: [{ type: "feat", subject: "add a", files: ["a.txt"] }] }),
  );
  const repo = makeRepo();
  try {
    repo.write("a.txt", "a\n");
    repo.write("b.txt", "b\n");

    const result = await runCli(
      ["--select", "--dry-run", "--json", "--yes", "--base-url", server.baseUrl, ...MODEL_FLAGS],
      { cwd: repo.path },
    );
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout) as {
      plan: { files: string[] }[];
      uncommitted: string[];
      skippedReason: string;
    };
    assert.deepEqual(payload.plan[0]?.files, ["a.txt"]);
    assert.deepEqual(payload.uncommitted, ["b.txt"]);
    assert.equal(payload.skippedReason, "dry-run");
    assert.equal(repo.commitCount(), 1);
  } finally {
    await server.close();
  }
});

test("--select never sweeps up files that were already staged", async () => {
  const server = await startFakeServer(() =>
    planReply({ commits: [{ type: "feat", subject: "add other", files: ["other.txt"] }] }),
  );
  const repo = makeRepo();
  try {
    repo.write("keep.txt", "v1\n");
    repo.git("add", "keep.txt");
    repo.git("commit", "-q", "-m", "chore: keep");
    repo.write("keep.txt", "v2\n");
    repo.git("add", "keep.txt");
    repo.write("other.txt", "other\n");

    const result = await runCli(
      ["--select", "--yes", "--base-url", server.baseUrl, ...MODEL_FLAGS],
      { cwd: repo.path },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(repo.subjects().at(-1), "feat: add other");
    assert.deepEqual(repo.filesIn("HEAD"), ["other.txt"]);
    assert.equal(repo.status(), "M  keep.txt");
    assert.equal(repo.git("show", ":keep.txt"), "v2");
  } finally {
    await server.close();
  }
});

test("-y is the short form of --yes: it commits without prompting", async () => {
  const server = await startFakeServer(() =>
    planReply({ commits: [{ type: "feat", subject: "short yes flag" }] }),
  );
  const repo = makeRepo();
  try {
    repo.write("short.txt", "yes\n");
    const result = await runCli(["-y", "--base-url", server.baseUrl, ...MODEL_FLAGS], {
      cwd: repo.path,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(repo.subjects().at(-1), "feat: short yes flag");
    assert.doesNotMatch(result.stdout, /Commit\?/);
    assert.doesNotMatch(result.stdout, /\[Y\/n/);
  } finally {
    await server.close();
  }
});

test("a template file shapes the committed message and the prompt", async () => {
  const server = await startFakeServer(() =>
    planReply({
      commits: [{ type: "feat", subject: "add templated", body: "Why it matters." }],
    }),
  );
  const repo = makeRepo();
  try {
    repo.write(
      "commit-template.txt",
      "[{type}] {subject}\n\n{body}\n\nSigned-off-by: {author} <{email}>\nRefs: {branch} {date}",
    );
    writeFileSync(
      join(repo.path, ".gac.json"),
      JSON.stringify({ templateFile: "commit-template.txt" }),
      "utf8",
    );
    repo.write("t.txt", "templated\n");

    const result = await runCli(["--yes", "--base-url", server.baseUrl, ...MODEL_FLAGS], {
      cwd: repo.path,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(repo.git("log", "-1", "--pretty=%s"), "[feat] add templated");
    const body = repo.git("log", "-1", "--pretty=%b");
    assert.match(body, /Why it matters\./);
    assert.match(body, /Signed-off-by: Test User <test@example\.com>/);
    assert.match(body, /Refs: main \d{4}-\d{2}-\d{2}/);

    const prompt = (server.requests[0]?.body.messages as { content: string }[])[1]?.content ?? "";
    assert.match(prompt, /Commit template/);
    assert.match(prompt, /Signed-off-by/);
  } finally {
    await server.close();
  }
});

test("--template-text overrides a repository template", async () => {
  const server = await startFakeServer(() =>
    planReply({ commits: [{ type: "fix", subject: "override me", body: "ignored body" }] }),
  );
  const repo = makeRepo();
  try {
    repo.write("commit-template.txt", "[{type}] {subject}");
    writeFileSync(
      join(repo.path, ".gac.json"),
      JSON.stringify({ templateFile: "commit-template.txt" }),
      "utf8",
    );
    repo.write("x.txt", "x\n");

    const result = await runCli(
      ["--yes", "--template-text", "CUSTOM: {subject}", "--base-url", server.baseUrl, ...MODEL_FLAGS],
      { cwd: repo.path },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(repo.git("log", "-1", "--pretty=%s"), "CUSTOM: override me");
    assert.equal(repo.git("log", "-1", "--pretty=%b"), "");
  } finally {
    await server.close();
  }
});

test("config reports the resolved template and rejects a missing template file", async () => {
  const repo = makeRepo();
  repo.write("tpl.txt", "{header}");
  writeFileSync(join(repo.path, ".gac.json"), JSON.stringify({ templateFile: "tpl.txt" }), "utf8");

  const config = await runCli(["config", "--json"], { cwd: repo.path });
  assert.equal(config.status, 0, config.stderr);
  const resolved = JSON.parse(config.stdout) as { template: string; templateFile: string };
  assert.equal(resolved.template, "{header}");
  assert.equal(resolved.templateFile, join(repoRoot(repo.path), "tpl.txt"));

  writeFileSync(join(repo.path, ".gac.json"), JSON.stringify({ templateFile: "missing.txt" }), "utf8");
  const missing = await runCli(["config"], { cwd: repo.path });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /Could not read commit template/);

  writeFileSync(join(repo.path, ".gac.json"), JSON.stringify({ template: "no placeholder" }), "utf8");
  const invalid = await runCli(["config"], { cwd: repo.path });
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /must contain \{subject\} or \{header\}/);
});

test("hook install quotes template arguments and absolutises template files", async () => {
  const home = mkdtempSync(join(tmpdir(), "gac-tpl-home-"));
  const env = { HOME: home, XDG_CONFIG_HOME: join(home, ".config"), GAC_BIN: "/opt/gac" };
  const repo = makeRepo();
  repo.write("tpl.txt", "[{type}] {subject}");

  const inline = await runCli(
    ["hook", "install", "--agent", "claude", "--template-text", "X {subject} Y"],
    { cwd: repo.path, env },
  );
  assert.equal(inline.status, 0, inline.stderr);
  const readCommand = (): string => {
    const parsed = JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf8")) as {
      hooks: { Stop: { hooks: { command: string }[] }[] };
    };
    return parsed.hooks.Stop.flatMap((group) => group.hooks.map((hook) => hook.command)).join("\n");
  };
  assert.match(readCommand(), /--template-text "X \{subject\} Y"/);

  const file = await runCli(["hook", "install", "--agent", "claude", "--template", "tpl.txt"], {
    cwd: repo.path,
    env,
  });
  assert.equal(file.status, 0, file.stderr);
  assert.ok(readCommand().includes(`--template ${join(repoRoot(repo.path), "tpl.txt")}`), readCommand());
  assert.match(file.stderr, /repository-relative template/);
});

test("template precedence: flag > env > repo", async () => {
  const repo = makeRepo();
  writeFileSync(join(repo.path, ".gac.json"), JSON.stringify({ template: "[repo] {subject}" }), "utf8");

  const fromEnv = await runCli(["config", "--json"], {
    cwd: repo.path,
    env: { GAC_TEMPLATE: "[env] {subject}" },
  });
  assert.equal(fromEnv.status, 0, fromEnv.stderr);
  assert.equal((JSON.parse(fromEnv.stdout) as { template: string }).template, "[env] {subject}");

  const fromFlag = await runCli(["config", "--json", "--template-text", "[flag] {subject}"], {
    cwd: repo.path,
    env: { GAC_TEMPLATE: "[env] {subject}" },
  });
  assert.equal(fromFlag.status, 0, fromFlag.stderr);
  assert.equal((JSON.parse(fromFlag.stdout) as { template: string }).template, "[flag] {subject}");
});

test("boolean flags accept explicit inline values", () => {
  assert.equal(parseArgs(["--split=false"]).flags.split, false);
  assert.equal(parseArgs(["--split=yes"]).flags.split, true);
  assert.equal(parseArgs(["--json=0"]).flags.json, false);
  assert.throws(() => parseArgs(["--split=maybe"]), /expects true or false/);
});

test("config files reject values of the wrong type", async () => {
  const repo = makeRepo();
  writeFileSync(join(repo.path, ".gac.json"), JSON.stringify({ split: "yes" }), "utf8");
  const boolean = await runCli(["config"], { cwd: repo.path });
  assert.equal(boolean.status, 2);
  assert.match(boolean.stderr, /Invalid "split".*true or false/);

  writeFileSync(join(repo.path, ".gac.json"), JSON.stringify({ temperature: "0.5" }), "utf8");
  const number = await runCli(["config"], { cwd: repo.path });
  assert.equal(number.status, 2);
  assert.match(number.stderr, /Invalid "temperature".*number/);
});

test("--json reports usage errors as a JSON object", async () => {
  const repo = makeRepo();
  const result = await runCli(["--json", "--nope"], { cwd: repo.path });
  assert.equal(result.status, 2);
  const payload = JSON.parse(result.stdout) as { error: { message: string; hint: string | null; code: number } };
  assert.match(payload.error.message, /Unknown option/);
  assert.equal(payload.error.code, 2);
  assert.match(result.stderr, /Unknown option/);
});

test("--fallback commits without an API key", async () => {
  const repo = makeRepo();
  repo.write("offline.txt", "offline\n");
  const result = await runCli(["--fallback", "--yes"], { cwd: repo.path });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(repo.commitCount(), 2);
  assert.equal(repo.subjects().at(-1), "chore: update offline.txt");
  assert.match(result.stderr, /Falling back/);
});

test("--no exits 1 when a commit is pending and 0 on a clean tree", async () => {
  const repo = makeRepo();
  repo.write("gate.txt", "x\n");
  const blocked = await runCli(["--no"], { cwd: repo.path });
  assert.equal(blocked.status, 1);
  assert.match(blocked.stdout, /--no/);
  assert.equal(repo.commitCount(), 1);

  repo.git("clean", "-fd");
  const clean = await runCli(["--no"], { cwd: repo.path });
  assert.equal(clean.status, 0);
  assert.match(clean.stdout, /Nothing to commit/);
});

test("--staged --select refuses to commit the work-tree version", async () => {
  const server = await startFakeServer(() =>
    planReply({ commits: [{ type: "feat", subject: "index only", files: ["f.txt"] }] }),
  );
  const repo = makeRepo();
  try {
    repo.write("f.txt", "base\n");
    repo.git("add", "f.txt");
    repo.git("commit", "-qm", "add f");
    repo.write("f.txt", "staged\n");
    repo.git("add", "f.txt");
    repo.write("f.txt", "worktree\n");
    const before = repo.commitCount();

    const result = await runCli(
      ["--staged", "--select", "--yes", "--base-url", server.baseUrl, ...MODEL_FLAGS],
      { cwd: repo.path },
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /unstaged edits/);
    assert.equal(repo.commitCount(), before);
    assert.equal(repo.git("show", ":f.txt"), "staged");
    assert.equal(repo.status(), "MM f.txt");
  } finally {
    await server.close();
  }
});

test("--select keeps both sides of a rename together", async () => {
  const server = await startFakeServer(() =>
    planReply({ commits: [{ type: "refactor", subject: "rename old", files: ["new.txt"] }] }),
  );
  const repo = makeRepo();
  try {
    repo.write("old.txt", "a\nb\n");
    repo.git("add", "old.txt");
    repo.git("commit", "-qm", "add old");
    repo.git("mv", "old.txt", "new.txt");

    const result = await runCli(
      ["--select", "--yes", "--base-url", server.baseUrl, ...MODEL_FLAGS],
      { cwd: repo.path },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(repo.status(), "");
    assert.deepEqual(repo.filesIn("HEAD"), ["new.txt"]);
    assert.ok(!repo.git("ls-tree", "--name-only", "HEAD").includes("old.txt"));
  } finally {
    await server.close();
  }
});

test(
  "editMessage keeps Markdown headings and treats an empty subject as a cancel",
  { skip: process.platform === "win32" ? "needs a POSIX shell" : false },
  () => {
    const dir = mkdtempSync(join(tmpdir(), "gac-editor-"));
    const editor = join(dir, "editor.sh");
    writeFileSync(
      editor,
      "#!/bin/sh\ncat > \"$1\" <<'EOF'\nfeat: edited\n\n# Heading\nbody\nEOF\n",
      "utf8",
    );
    chmodSync(editor, 0o755);
    const edited = editMessage({ subject: "old", body: "old" }, { EDITOR: editor, VISUAL: "" });
    assert.equal(edited?.subject, "feat: edited");
    assert.equal(edited?.body, "# Heading\nbody");

    const cancel = join(dir, "cancel.sh");
    writeFileSync(cancel, "#!/bin/sh\n: > \"$1\"\n", "utf8");
    chmodSync(cancel, 0o755);
    assert.equal(editMessage({ subject: "old" }, { EDITOR: cancel, VISUAL: "" }), undefined);
  },
);

const hasScript = process.platform === "linux" && !spawnSync("script", ["--version"]).error;

test(
  "--json keeps stdout pure while prompting on a TTY",
  { skip: hasScript ? false : "requires util-linux script on Linux" },
  async () => {
    const server = await startFakeServer(() =>
      planReply({ commits: [{ type: "feat", subject: "pty prompt" }] }),
    );
    const repo = makeRepo();
    const dir = mkdtempSync(join(tmpdir(), "gac-pty-"));
    const out = join(dir, "stdout.json");
    const err = join(dir, "stderr.log");
    try {
      repo.write("pty.txt", "x\n");
      const quote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;
      const cli = resolve(import.meta.dirname, "../src/cli.ts");
      const command =
        `${quote(process.execPath)} ${quote(cli)} --json --base-url ${quote(server.baseUrl)} ` +
        `--model fake-1 --api-key k > ${quote(out)} 2> ${quote(err)}`;
      const child = spawn("script", ["-qec", command, "/dev/null"], {
        cwd: repo.path,
        stdio: ["pipe", "ignore", "ignore"],
      });
      child.stdin?.end("y\n");
      const status = await new Promise<number>((done) =>
        child.on("close", (code) => done(code ?? 1)),
      );
      const stdout = readFileSync(out, "utf8");
      const stderr = readFileSync(err, "utf8");
      assert.equal(status, 0, stderr);
      const payload = JSON.parse(stdout) as { messages: { subject: string }[] };
      assert.equal(payload.messages[0]?.subject, "feat: pty prompt");
      assert.match(stderr, /Commit\?/);
    } finally {
      await server.close();
    }
  },
);

test("refuses to commit during a merge, and --force goes ahead", async () => {
  const server = await startFakeServer(() =>
    planReply({ commits: [{ type: "feat", subject: "merge work" }] }),
  );
  const repo = makeRepo();
  try {
    repo.write("a.txt", "content\n");
    writeFileSync(join(repo.path, ".git", "MERGE_HEAD"), `${repo.git("rev-parse", "HEAD")}\n`);

    const blocked = await runCli(["--yes", "--base-url", server.baseUrl, ...MODEL_FLAGS], {
      cwd: repo.path,
    });
    assert.equal(blocked.status, 1);
    assert.match(blocked.stderr, /merge in progress/);
    assert.match(blocked.stderr, /--force/);
    // The guard runs before the model, so nothing was spent.
    assert.equal(server.requests.length, 0);

    const forced = await runCli(
      ["--yes", "--dry-run", "--force", "--base-url", server.baseUrl, ...MODEL_FLAGS],
      { cwd: repo.path },
    );
    assert.equal(forced.status, 0, forced.stderr);
    assert.equal(server.requests.length, 1);
  } finally {
    await server.close();
  }
});

test("no textual diff is produced for a metadata-only change", async () => {
  const server = await startFakeServer(() =>
    planReply({ commits: [{ type: "chore", subject: "update script mode" }] }),
  );
  const repo = makeRepo();
  try {
    repo.write("run.sh", "#!/bin/sh\necho hi\n");
    repo.git("add", "-A");
    repo.git("commit", "-m", "chore: add script");
    // Windows has no POSIX mode bits, so update-index is what registers the
    // change there; on Linux the work tree itself must be executable or the
    // later `git add --all` would silently reset the index back to 0644.
    chmodSync(join(repo.path, "run.sh"), 0o755);
    repo.git("update-index", "--chmod=+x", "run.sh");

    const result = await runCli(["--yes", "--base-url", server.baseUrl, ...MODEL_FLAGS], {
      cwd: repo.path,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(repo.commitCount(), 3);
    assert.equal(repo.subjects().at(-1), "chore: update script mode");
    const prompt = String((server.requests[0]?.body.messages as { content: string }[])[1]?.content);
    assert.match(prompt, /run\.sh/);
  } finally {
    await server.close();
  }
});

test("asks the model again when the first answer cannot be used", async () => {
  const server = await startFakeServer((_request, index) =>
    index === 0
      ? openAiReply("Sure! I would call this a feat commit.")
      : planReply({ commits: [{ type: "fix", subject: "handle the retry" }] }),
  );
  const repo = makeRepo();
  try {
    repo.write("a.txt", "content\n");
    const result = await runCli(["--yes", "--base-url", server.baseUrl, ...MODEL_FLAGS], {
      cwd: repo.path,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(server.requests.length, 2);
    const repairPrompt = String((server.requests[1]?.body.messages as { content: string }[])[1]?.content);
    assert.match(repairPrompt, /previous answer was rejected/);
    assert.equal(repo.subjects().at(-1), "fix: handle the retry");
  } finally {
    await server.close();
  }
});

test("--amend rewrites the previous commit instead of adding one", async () => {
  const server = await startFakeServer(() =>
    planReply({
      commits: [{ type: "chore", subject: "project seed", body: "Now with the extra file." }],
    }),
  );
  const repo = makeRepo();
  try {
    repo.write("extra.txt", "more\n");
    const before = repo.commitCount();

    const result = await runCli(
      ["--yes", "--amend", "--base-url", server.baseUrl, ...MODEL_FLAGS],
      { cwd: repo.path },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(repo.commitCount(), before);
    assert.equal(repo.subjects().at(-1), "chore: project seed");
    assert.equal(repo.git("log", "-1", "--pretty=%b"), "Now with the extra file.");
    assert.equal(repo.status(), "");

    const prompt = String((server.requests[0]?.body.messages as { content: string }[])[1]?.content);
    assert.match(prompt, /Previous commit message/);
    assert.match(prompt, /initial commit/);
  } finally {
    await server.close();
  }
});

test("--select --hunks commits only the chosen hunk", async () => {
  const server = await startFakeServer(() =>
    planReply({
      commits: [
        {
          type: "feat",
          subject: "change the first line",
          files: ["app.ts"],
          hunks: [{ path: "app.ts", hunks: [1] }],
        },
      ],
    }),
  );
  const repo = makeRepo();
  try {
    const lines = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`);
    repo.write("app.ts", `${lines.join("\n")}\n`);
    repo.git("add", "-A");
    repo.git("commit", "-m", "chore: add app");

    lines[0] = "changed top";
    lines[24] = "changed bottom";
    repo.write("app.ts", `${lines.join("\n")}\n`);

    const result = await runCli(
      ["--yes", "--select", "--hunks", "--base-url", server.baseUrl, ...MODEL_FLAGS],
      { cwd: repo.path },
    );
    assert.equal(result.status, 0, result.stderr);

    const committed = repo.git("show", "HEAD:app.ts");
    assert.match(committed, /changed top/);
    assert.match(committed, /line 25/);
    // The second hunk stays in the work tree, uncommitted and unstaged.
    const remaining = repo.git("diff");
    assert.match(remaining, /changed bottom/);
    assert.ok(!remaining.includes("changed top"));
    assert.equal(repo.git("diff", "--cached"), "");
  } finally {
    await server.close();
  }
});

test("--select --hunks refuses to run with a non-empty index", async () => {
  const server = await startFakeServer(() =>
    planReply({ commits: [{ type: "feat", subject: "never used", files: ["app.ts"] }] }),
  );
  const repo = makeRepo();
  try {
    repo.write("app.ts", "hello\n");
    repo.git("add", "app.ts");
    const result = await runCli(
      ["--yes", "--select", "--hunks", "--base-url", server.baseUrl, ...MODEL_FLAGS],
      { cwd: repo.path },
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /empty index/);
    assert.equal(server.requests.length, 0);
  } finally {
    await server.close();
  }
});

test(".gacignore keeps a file body out of the prompt", async () => {
  const server = await startFakeServer(() =>
    planReply({ commits: [{ type: "feat", subject: "add notes" }] }),
  );
  const repo = makeRepo();
  try {
    repo.write(".gacignore", "generated.txt\n");
    repo.write("generated.txt", "SECRET_BODY_MARKER\n");
    repo.write("notes.md", "hello\n");

    const result = await runCli(["--dry-run", "--yes", "--base-url", server.baseUrl, ...MODEL_FLAGS], {
      cwd: repo.path,
    });
    assert.equal(result.status, 0, result.stderr);
    const prompt = String((server.requests[0]?.body.messages as { content: string }[])[1]?.content);
    assert.match(prompt, /generated\.txt/);
    assert.match(prompt, /\[diff omitted\]/);
    assert.ok(!prompt.includes("SECRET_BODY_MARKER"));
  } finally {
    await server.close();
  }
});

test("reports elapsed time and token usage, and --no-progress hides it", async () => {
  const server = await startFakeServer(() =>
    openAiReply(JSON.stringify({ commits: [{ type: "feat", subject: "timed run" }] }), {
      prompt: 120,
      completion: 30,
    }),
  );
  const repo = makeRepo();
  try {
    repo.write("a.txt", "content\n");
    const shown = await runCli(["--dry-run", "--yes", "--base-url", server.baseUrl, ...MODEL_FLAGS], {
      cwd: repo.path,
    });
    assert.equal(shown.status, 0, shown.stderr);
    assert.match(shown.stdout, /took \d+\.\ds \(120 in \/ 30 out\)/);

    const hidden = await runCli(
      ["--dry-run", "--yes", "--no-progress", "--base-url", server.baseUrl, ...MODEL_FLAGS],
      { cwd: repo.path },
    );
    assert.equal(hidden.status, 0, hidden.stderr);
    assert.doesNotMatch(hidden.stdout, /took \d+\.\ds/);
  } finally {
    await server.close();
  }
});

test(
  "editMessages edits every commit of a split plan",
  { skip: process.platform === "win32" ? "needs a POSIX shell" : false },
  () => {
    const dir = mkdtempSync(join(tmpdir(), "gac-editor-"));
    const editor = join(dir, "editor.sh");
    // Rewrites the subject to the message index, so both edits are observable.
    writeFileSync(
      editor,
      "#!/bin/sh\nprintf 'fix: rewritten %s\\n' \"$(wc -l < \"$1\")\" > \"$1\"\n",
      "utf8",
    );
    chmodSync(editor, 0o755);

    const edited = editMessages(
      [
        { subject: "feat: one" },
        { subject: "feat: two", body: "body" },
      ],
      { EDITOR: editor, VISUAL: "" },
    );
    assert.equal(edited?.length, 2);
    assert.match(edited?.[0]?.subject ?? "", /rewritten/);
    assert.match(edited?.[1]?.subject ?? "", /rewritten/);
  },
);
