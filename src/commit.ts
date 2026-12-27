import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chat } from "./ai.ts";
import { collectDiff } from "./diff.ts";
import { GacError, PlanError, UsageError } from "./errors.ts";
import {
  applyPatchToIndex,
  busyOperation,
  collectChanges,
  commit,
  currentBranch,
  gitConfigValue,
  hasStagedChanges,
  indexHasChanges,
  isHeadPushed,
  lastCommitMessage,
  pathsWithUnstagedChanges,
  preCommitHookPath,
  push as pushBranch,
  recentSubjects,
  repoRoot,
  shortHead,
  stageAll,
  stagePaths,
} from "./git.ts";
import { buildHunkPatch, hunkCounts, parseFileDiff, type ParsedFileDiff } from "./hunks.ts";
import {
  buildFallbackPlan,
  extractJson,
  formatMessage,
  inferLanguage,
  normalizePlan,
  validateMessage,
  type NormalizeOptions,
} from "./message.ts";
import { buildMessages } from "./prompt.ts";
import { localDate } from "./template.ts";
import type { CommitPlanItem, FileChange, Message, Settings } from "./types.ts";
import { color, confirm, formatUsage, log, printMessage, setJsonMode } from "./ui.ts";

export interface RunOptions {
  cwd: string;
  settings: Settings;
  env?: NodeJS.ProcessEnv;
}

export interface CommittedEntry {
  sha: string;
  subject: string;
  files: string[];
}

export interface RunResult {
  root: string;
  plan: CommitPlanItem[];
  messages: Message[];
  committed: CommittedEntry[];
  pushed: boolean;
  skippedReason?: "no-changes" | "dry-run" | "declined" | "gated";
  /** Changed files the model chose not to commit (`--select`). */
  uncommitted?: string[];
  usage?: { inputTokens?: number; outputTokens?: number };
  /** True when the result rewrote an existing commit instead of adding one. */
  amended?: boolean;
}

export async function runAutoCommit(options: RunOptions): Promise<RunResult> {
  const env = options.env ?? process.env;
  const settings = options.settings;
  setJsonMode(settings.json);

  const root = repoRoot(options.cwd);

  validateCombinations(settings);

  // Committing during a merge or rebase is almost always a mistake; the agent
  // hooks skip those states, and the manual path has to agree.
  if (!settings.force) {
    const busy = busyOperation(root);
    if (busy) {
      throw new GacError(`Refusing to commit while ${busy}.`, {
        hint:
          "Finish it (`git merge --continue`, `git rebase --continue`) or abort it, " +
          "then retry. Pass --force to commit anyway.",
      });
    }
  }

  // Hunk mode commits straight from the index, so anything already staged
  // would be swept into the selected commit.
  if (settings.hunks && indexHasChanges(root)) {
    throw new GacError("Hunk selection needs an empty index.", {
      hint: "Run `git reset` to unstage everything, then retry with `--select --hunks`.",
    });
  }

  log.step(`Reading changes in ${color.bold(root)}`);
  const files = collectChanges(root, settings.stagedOnly);
  if (files.length === 0) {
    const message = settings.stagedOnly
      ? hasStagedChanges(root)
        ? "Nothing to commit."
        : "Nothing is staged."
      : "Nothing to commit, the work tree is clean.";
    log.info(message);
    return {
      root,
      plan: [],
      messages: [],
      committed: [],
      pushed: false,
      skippedReason: "no-changes",
    };
  }

  const conflicted = files.filter((file) => file.status === "unmerged");
  if (conflicted.length > 0) {
    const shown = conflicted.slice(0, 10).map((file) => file.path).join(", ");
    const more = conflicted.length > 10 ? `, … (+${conflicted.length - 10})` : "";
    throw new GacError(`Unresolved conflicts: ${shown}${more}`, {
      hint: "Resolve them and `git add` the result first; gac never commits conflict markers.",
    });
  }

  // `--no` is a CI gate: abort before spending a model call or touching the index.
  if (settings.neverPrompt) {
    log.info("Aborted: --no was given.");
    return { root, plan: [], messages: [], committed: [], pushed: false, skippedReason: "gated" };
  }

  log.step(`Collecting diff for ${files.length} file${files.length === 1 ? "" : "s"}`);
  const bundle = await collectDiff({
    root,
    stagedOnly: settings.stagedOnly,
    budget: settings.maxDiffChars,
    exclude: settings.exclude,
    files,
    ...(settings.hunks ? { hunks: true } : {}),
  });
  if (bundle.truncated) {
    log.warn(
      `Diff truncated to ${settings.maxDiffChars} chars (${bundle.truncatedFiles.length} file(s) shortened). ` +
        "Use --max-diff-chars to raise the budget.",
    );
  }

  const branch = currentBranch(root);
  const subjects = recentSubjects(root);
  const language = settings.language === "auto" ? inferLanguage(subjects) : settings.language;
  const previousMessage = settings.amend ? lastCommitMessage(root) : undefined;
  const prompt = buildMessages({
    branch,
    recentSubjects: subjects,
    bundle,
    language,
    split: settings.split,
    select: settings.select,
    ...(settings.hunks ? { hunks: true } : {}),
    ...(previousMessage ? { previousMessage } : {}),
    ...(settings.template ? { template: settings.template } : {}),
    typeStyle: settings.typeStyle,
    instructions: settings.instructions,
  });

  log.step(`Asking ${settings.ai.provider}/${settings.ai.model} for a commit message`);
  const planStarted = Date.now();
  const hunkMap = settings.hunks ? hunkCounts(bundle.hunks ?? []) : undefined;
  const normalizeOptions: NormalizeOptions & { split: boolean; select?: boolean } = {
    files: bundle.files.map((file) => file.path),
    split: settings.split,
    select: settings.select,
    typeStyle: settings.typeStyle,
    ...(settings.forceType ? { forceType: settings.forceType } : {}),
    ...(settings.forceScope ? { forceScope: settings.forceScope } : {}),
    ...(hunkMap ? { hunkCounts: hunkMap } : {}),
  };

  let plan: CommitPlanItem[];
  let usage: RunResult["usage"];

  try {
    const response = await requestPlan(settings, prompt, normalizeOptions, env);
    plan = response.plan;
    usage = response.usage;
  } catch (error) {
    // Selecting files is fail-closed: the heuristic cannot choose a coherent subset.
    if (!settings.fallback || settings.select) throw error;
    log.warn(`Model call failed (${error instanceof Error ? error.message : String(error)}).`);
    log.warn("Falling back to a heuristic message because `fallback` is enabled.");
    plan = buildFallbackPlan(files);
    if (plan.length === 0) throw error;
  }

  if (settings.progress) {
    const seconds = ((Date.now() - planStarted) / 1000).toFixed(1);
    log.info(color.gray(`  took ${seconds}s${formatUsage(usage, env)}`));
  }

  const templateData = settings.template
    ? {
        author: gitConfigValue(root, "user.name") ?? env.GIT_AUTHOR_NAME ?? "",
        email: gitConfigValue(root, "user.email") ?? env.GIT_AUTHOR_EMAIL ?? "",
        branch,
        date: localDate(),
      }
    : undefined;

  let formatted = plan.map((item) =>
    formatMessage(item, {
      emoji: settings.emoji,
      typeStyle: settings.typeStyle,
      ...(settings.template ? { template: settings.template } : {}),
      ...(templateData ? { templateData } : {}),
    }),
  );

  // `git commit -- <path>` takes content from the work tree, so splitting a
  // partially staged file would silently commit the unstaged hunks too.
  if (settings.stagedOnly && plan.length > 1) {
    const dirty = pathsWithUnstagedChanges(root, bundle.files.map((file) => file.path));
    if (dirty.length > 0) {
      log.warn(
        `Cannot split: ${dirty.join(", ")} also have unstaged edits. Committing everything as one commit.`,
      );
      const collapsedFiles = settings.select
        ? [...new Set(plan.flatMap((item) => item.files))]
        : bundle.files.map((file) => file.path);
      plan = [{ ...(plan[0] as CommitPlanItem), files: collapsedFiles }];
      formatted = [formatted[0] as Message];
    }
  }

  if (plan.length > 1) warnAboutPreCommitHook(root, plan.length, settings);

  // A quality gate that never blocks: printf-style warnings only.
  for (const message of formatted) {
    const problems = validateMessage(message, { customTemplate: Boolean(settings.template) });
    if (problems.length > 0) log.warn(`Commit message check: ${problems.join("; ")}.`);
  }

  printPlan(plan, formatted, settings.split, settings.select, settings.amend);

  const selectedFiles = new Set(plan.flatMap((item) => item.files));
  const unselected = settings.select
    ? bundle.files.map((file) => file.path).filter((path) => !selectedFiles.has(path))
    : [];

  if (settings.dryRun) {
    if (unselected.length > 0) logUncommitted(unselected, "Would leave uncommitted");
    log.info(color.gray("Dry run: nothing was staged or committed.\n"));
    return {
      root,
      plan,
      messages: formatted,
      committed: [],
      pushed: false,
      skippedReason: "dry-run",
      ...(settings.select ? { uncommitted: unselected } : {}),
      ...(usage ? { usage } : {}),
      ...(settings.amend ? { amended: true } : {}),
    };
  }

  let finalMessages: Message[] = formatted;

  // `git commit -- <paths>` always takes the work-tree version of the path, so
  // `--staged --select` would silently commit unstaged hunks. Refuse instead.
  if (settings.stagedOnly && settings.select) {
    const dirty = pathsWithUnstagedChanges(
      root,
      commitPaths([...selectedFiles], bundle.files),
    );
    if (dirty.length > 0) {
      throw new GacError(
        `Cannot commit only the index: ${dirty.join(", ")} also have unstaged edits.`,
        {
          hint:
            "git takes the work-tree version for path-restricted commits. " +
            "Stage the work-tree changes (`git add <paths>`), or drop --staged or --select.",
        },
      );
    }
  }

  if (!settings.yes) {
    const answer = await confirm(`Commit${plan.length > 1 ? ` ${plan.length} times` : ""}?`, {
      allowEdit: true,
    });
    if (answer === "no") {
      log.info("Aborted.");
      return { root, plan, messages: formatted, committed: [], pushed: false, skippedReason: "declined" };
    }
    if (answer === "edit") {
      if (plan.length === 1) {
        const edited = editMessage(formatted[0] as Message, env);
        if (!edited) {
          log.info("Aborted.");
          return { root, plan, messages: formatted, committed: [], pushed: false, skippedReason: "declined" };
        }
        finalMessages = [edited];
        plan = [{ ...(plan[0] as CommitPlanItem), subject: stripHeader(edited.subject, plan[0]?.type) }];
        printMessage(edited.subject, edited.body);
      } else {
        const edited = editMessages(formatted, env);
        if (!edited) {
          log.info("Aborted.");
          return { root, plan, messages: formatted, committed: [], pushed: false, skippedReason: "declined" };
        }
        finalMessages = edited;
        plan = plan.map((item, index) => ({
          ...item,
          subject: stripHeader((edited[index] as Message).subject, item.type),
        }));
      }
    }
  }

  if (settings.amend && isHeadPushed(root)) {
    log.warn("HEAD is already pushed; --amend rewrites published history. Force-push it or reset instead.");
  }

  if (!settings.stagedOnly && !settings.select && !settings.hunks) {
    log.step("Staging changes");
    stageAll(root);
  }

  const parsedSegments = settings.hunks ? parseSegments(bundle.segments ?? []) : undefined;
  const committed: CommittedEntry[] = [];
  for (let index = 0; index < plan.length; index += 1) {
    const item = plan[index] as CommitPlanItem;
    const message = finalMessages[index] as Message;
    const isLast = index === plan.length - 1;
    const amend = settings.amend && index === 0;
    const hunkEntry = item.hunkSelection ?? [];
    const usesHunks = Boolean(parsedSegments) && hunkEntry.length > 0;
    // In select mode every commit is restricted to its own files, so staged
    // leftovers the model did not choose are never swept in.
    const paths = usesHunks || amend
      ? undefined
      : settings.select || !isLast
        ? commitPaths(item.files, bundle.files)
        : undefined;

    if (!amend) {
      log.step(
        plan.length > 1
          ? `Committing ${index + 1}/${plan.length}: ${color.bold(message.subject)}`
          : `Committing: ${color.bold(message.subject)}`,
      );
    }

    try {
      if (usesHunks && parsedSegments) {
        applyPatchToIndex(root, buildHunkPatch(parsedSegments, hunkEntry));
        const whole = item.files.filter((file) => !hunkEntry.some((entry) => entry.path === file));
        if (whole.length > 0) stagePaths(root, commitPaths(whole, bundle.files));
      } else if (settings.select && !settings.stagedOnly) {
        stagePaths(root, commitPaths(item.files, bundle.files));
      }
      const sha = commit({
        cwd: root,
        message: message.subject,
        ...(message.body ? { body: message.body } : {}),
        ...(paths ? { paths } : {}),
        ...(settings.noVerify ? { noVerify: true } : {}),
        ...(amend ? { amend: true } : {}),
      });

      committed.push({ sha: sha || shortHead(root), subject: message.subject, files: item.files });
      log.success(`${sha || "committed"} ${message.subject}`);
    } catch (error) {
      if (committed.length > 0) {
        const done = committed.map((entry) => entry.sha).join(", ");
        throw new GacError(
          `${error instanceof Error ? error.message : String(error)}\n` +
            `Already committed ${committed.length} of ${plan.length}: ${done}`,
          { hint: "Inspect with `git log`, then rerun `gac` for the remaining changes." },
        );
      }
      throw error;
    }
  }

  let pushed = false;
  if (settings.push) {
    log.step("Pushing");
    pushBranch(root);
    pushed = true;
    log.success("Pushed to the remote.");
  }

  const committedPaths = new Set(committed.flatMap((entry) => entry.files));
  const uncommitted = settings.select
    ? bundle.files.map((file) => file.path).filter((path) => !committedPaths.has(path))
    : [];
  if (uncommitted.length > 0) logUncommitted(uncommitted, "Left uncommitted");

  return {
    root,
    plan,
    messages: finalMessages,
    committed,
    pushed,
    ...(settings.select ? { uncommitted } : {}),
    ...(usage ? { usage } : {}),
    ...(settings.amend ? { amended: true } : {}),
  };
}

/** Flag combinations that make no sense, rejected before any work happens. */
function validateCombinations(settings: Settings): void {
  if (settings.hunks && !settings.select) {
    throw new UsageError("--hunks only works together with --select.", "Use `gac --select --hunks`.");
  }
  if (settings.hunks && settings.stagedOnly) {
    throw new UsageError(
      "--hunks stages hunks itself, so it cannot be combined with --staged.",
      "Drop --staged and let gac encode the selected hunks, or select whole files instead.",
    );
  }
  if (settings.amend && (settings.split || settings.select)) {
    throw new UsageError(
      "--amend rewrites a single commit, so it cannot be combined with --split or --select.",
    );
  }
}

/**
 * One model call plus, when the answer cannot be used, a single repair call that
 * shows the model its own error. Malformed JSON used to be a dead end.
 */
async function requestPlan(
  settings: Settings,
  prompt: { system: string; user: string },
  normalizeOptions: NormalizeOptions & { split: boolean; select?: boolean },
  env: NodeJS.ProcessEnv,
): Promise<{ plan: CommitPlanItem[]; usage?: RunResult["usage"] }> {
  let user = prompt.user;
  let usage: RunResult["usage"];
  let lastError: unknown;

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const response = await chat(
      settings.ai,
      { system: prompt.system, user, json: true },
      {
        ...(settings.debug ? { debug: log.debug } : {}),
        ...(env.GAC_RETRY_DELAY_MS ? { retryDelayMs: Number(env.GAC_RETRY_DELAY_MS) } : {}),
      },
    );
    usage = mergeUsage(usage, response.usage);

    try {
      return { plan: normalizePlan(extractJson(response.text), normalizeOptions), ...(usage ? { usage } : {}) };
    } catch (error) {
      lastError = error;
      if (!(error instanceof PlanError) || attempt === 2) throw error;
      log.warn(`The model's answer could not be used (${firstLineOf(error.message)}). Asking again with the error.`);
      user = `${user}\n\nThe previous answer was rejected: ${error.message}\n` +
        "Answer again with a corrected JSON object only.";
    }
  }

  throw lastError instanceof Error ? lastError : new GacError("The model call failed.");
}

function mergeUsage(
  previous: RunResult["usage"],
  next: { inputTokens?: number; outputTokens?: number } | undefined,
): RunResult["usage"] {
  if (!previous) return next;
  if (!next) return previous;
  return {
    ...(previous.inputTokens !== undefined || next.inputTokens !== undefined
      ? { inputTokens: (previous.inputTokens ?? 0) + (next.inputTokens ?? 0) }
      : {}),
    ...(previous.outputTokens !== undefined || next.outputTokens !== undefined
      ? { outputTokens: (previous.outputTokens ?? 0) + (next.outputTokens ?? 0) }
      : {}),
  };
}

function firstLineOf(text: string): string {
  return text.split("\n")[0]?.trim() ?? text;
}

/** Tells the user once that --split runs their pre-commit hook repeatedly. */
function warnAboutPreCommitHook(root: string, commits: number, settings: Settings): void {
  if (settings.noVerify) return;
  const hook = preCommitHookPath(root);
  if (!hook) return;
  log.warn(
    `A pre-commit hook is installed (${hook}) and --split creates ${commits} commits, ` +
      "so it runs once per commit and must accept partial staging.",
  );
}

function parseSegments(segments: { path: string; text: string }[]): ParsedFileDiff[] {
  const parsed: ParsedFileDiff[] = [];
  for (const segment of segments) {
    const file = parseFileDiff(segment);
    if (file) parsed.push(file);
  }
  return parsed;
}

/**
 * Renames are two paths to git: the new path and the deletion of the old one.
 * A path-restricted commit must include both, otherwise the deletion is left
 * staged for a later commit (or forever).
 */
function commitPaths(paths: string[], files: FileChange[]): string[] {
  if (paths.length === 0) return paths;
  const byPath = new Map(files.map((file) => [file.path, file]));
  const out = new Set<string>();
  for (const path of paths) {
    out.add(path);
    const file = byPath.get(path);
    if (file?.status === "renamed" && file.from) out.add(file.from);
  }
  return [...out];
}

function stripHeader(subject: string, type: string | undefined): string {
  const pattern = new RegExp(`^(?:\\p{Emoji}\\uFE0F?\\s*)?${type ?? "[a-z]+"}(?:\\([^)]*\\))?!?:\\s*`, "u");
  return subject.replace(pattern, "").trim();
}

function logUncommitted(paths: string[], label: string): void {
  const shown = paths.slice(0, 12).join(", ");
  const more = paths.length > 12 ? `, … (+${paths.length - 12})` : "";
  log.info(color.gray(`${label} ${paths.length} file(s): ${shown}${more}`));
}

function printPlan(
  plan: CommitPlanItem[],
  messages: Message[],
  split: boolean,
  select = false,
  amend = false,
): void {
  if (amend) {
    const message = messages[0] as Message;
    log.info(color.bold("\nAmending the previous commit"));
    printMessage(message.subject, message.body);
    return;
  }

  if (select || (split && plan.length > 1)) {
    const title = plan.length === 1 ? "Plan: 1 commit" : `Plan: ${plan.length} commits`;
    log.info(`\n${color.bold(title)}`);
    plan.forEach((item, index) => {
      log.info(`\n${color.cyan(`${index + 1}.`)} ${color.bold((messages[index] as Message).subject)}`);
      const body = (messages[index] as Message).body;
      if (body) for (const line of body.split("\n")) log.info(`   ${color.gray(line)}`);
      for (const file of item.files) log.info(`   ${color.gray(`- ${file}`)}`);
    });
    log.info("");
    return;
  }

  const first = messages[0] as Message;
  printMessage(first.subject, first.body);
}

/** Opens $EDITOR on the draft message. Returns undefined when nothing is left. */
export function editMessage(message: Message, env: NodeJS.ProcessEnv = process.env): Message | undefined {
  const draft = `${message.subject}\n${message.body ? `\n${message.body}\n` : ""}`;
  const edited = editInEditor(draft, env);
  if (!edited) return undefined;

  const [header, ...rest] = edited.split("\n");
  const subject = (header ?? "").trim();
  // An empty first line is how a user cancels the edit.
  if (!subject) return undefined;
  const body = rest.join("\n").trim();
  return {
    subject,
    ...(body ? { body } : {}),
  };
}

/**
 * Edits every message of a multi-commit plan one after another. Returns
 * undefined when the user cancels (leaves any message empty).
 */
export function editMessages(messages: Message[], env: NodeJS.ProcessEnv = process.env): Message[] | undefined {
  const out: Message[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index] as Message;
    log.info(color.gray(`Editing commit ${index + 1}/${messages.length} in $EDITOR`));
    const draft = `${message.subject}\n${message.body ? `\n${message.body}\n` : ""}`;
    const edited = editInEditor(draft, env);
    if (!edited) return undefined;
    const [header, ...rest] = edited.split("\n");
    const subject = (header ?? "").trim();
    if (!subject) return undefined;
    const body = rest.join("\n").trim();
    out.push({ subject, ...(body ? { body } : {}) });
  }
  return out;
}

function editInEditor(draft: string, env: NodeJS.ProcessEnv): string | undefined {
  const editor =
    env.VISUAL?.trim() ||
    env.EDITOR?.trim() ||
    (process.platform === "win32" ? "notepad" : "vi");
  const dir = mkdtempSync(join(tmpdir(), "gac-"));
  const file = join(dir, "COMMIT_EDITMSG");
  writeFileSync(file, draft, "utf8");

  try {
    const result = spawnSync(`${editor} "${file}"`, { shell: true, stdio: "inherit" });
    if (result.error) throw new GacError(`Could not start the editor (${editor}): ${result.error.message}`);
    if (result.status !== 0) throw new GacError(`The editor exited with code ${result.status}.`);

    const edited = readFileSync(file, "utf8")
      .replace(/\r\n/g, "\n")
      .trim();
    return edited || undefined;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
