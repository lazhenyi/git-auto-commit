import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readIgnoreFile, resolveSettings } from "../src/config.ts";

function isolatedEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  // XDG_CONFIG_HOME keeps the developer's real user config out of the test.
  return { ...extra, XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), "gac-cfg-")) };
}

test("origins report which layer decided each setting", () => {
  const root = mkdtempSync(join(tmpdir(), "gac-repo-"));
  const env = isolatedEnv({ GAC_MODEL: "env-model" });

  const fromEnv = resolveSettings({ root, env });
  assert.equal(fromEnv.settings.ai.model, "env-model");
  assert.equal(fromEnv.origins.model, "environment");
  assert.equal(fromEnv.origins.language, "default");
  assert.equal(fromEnv.origins.progress, "default");

  const fromFlag = resolveSettings({ root, env, flags: { model: "flag-model" } });
  assert.equal(fromFlag.settings.ai.model, "flag-model");
  assert.equal(fromFlag.origins.model, "flag");
});

test("new behaviour flags are recorded with their origin", () => {
  const root = mkdtempSync(join(tmpdir(), "gac-repo-"));
  const { settings, origins } = resolveSettings({
    root,
    env: isolatedEnv(),
    flags: { amend: true, hunks: true, progress: false },
  });

  assert.equal(settings.amend, true);
  assert.equal(settings.hunks, true);
  assert.equal(settings.progress, false);
  assert.equal(origins.amend, "flag");
  assert.equal(origins.hunks, "flag");
  assert.equal(origins.progress, "flag");
});

test(".gacignore patterns join the exclude list", () => {
  const root = mkdtempSync(join(tmpdir(), "gac-repo-"));
  writeFileSync(join(root, ".gacignore"), "# generated\n*.log\n\nfixtures/**\n", "utf8");

  assert.deepEqual(readIgnoreFile(root), ["*.log", "fixtures/**"]);

  const { settings, origins } = resolveSettings({ root, env: isolatedEnv() });
  assert.ok(settings.exclude.includes("*.log"));
  assert.ok(settings.exclude.includes("fixtures/**"));
  assert.equal(origins.exclude, "repo");
});

test("readIgnoreFile tolerates a missing file", () => {
  const root = mkdtempSync(join(tmpdir(), "gac-repo-"));
  assert.deepEqual(readIgnoreFile(root), []);
});
