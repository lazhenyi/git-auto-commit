import { lstat, readFile, readlink } from "node:fs/promises";
import { join } from "node:path";
import { collectChanges, diffText } from "./git.ts";
import { annotateFileDiff, collectHunks, parseFileDiff } from "./hunks.ts";
import type { DiffBundle, DiffSegment, FileChange } from "./types.ts";

/** Files whose diff body is rarely useful for writing a commit message. */
export const DEFAULT_EXCLUDE = [
  "*.lock",
  "*.lockb",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "composer.lock",
  "Cargo.lock",
  "poetry.lock",
  "go.sum",
  "*.min.js",
  "*.min.css",
  "*.map",
  "*.snap",
  "*.svg",
  "dist/**",
  "vendor/**",
  "node_modules/**",
];

/** Per-untracked-file cap, so one generated file cannot eat the whole budget. */
const UNTRACKED_FILE_LIMIT = 12_000;
/** Below this a slice carries no information, so the file is listed without it. */
const MIN_USEFUL_SLICE = 200;

/** Converts a glob to a RegExp. Supports `*`, `**`, `?` and `{a,b}`. */
export function globToRegExp(pattern: string): RegExp {
  let out = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern.charAt(i);
    if (char === "*") {
      if (pattern[i + 1] === "*") {
        i += 1;
        if (pattern[i + 1] === "/") {
          // `**/` also matches zero directories, like gitignore.
          out += "(?:.*/)?";
          i += 1;
        } else {
          out += ".*";
        }
      } else {
        out += "[^/]*";
      }
    } else if (char === "?") {
      out += "[^/]";
    } else if (char === "{") {
      const end = pattern.indexOf("}", i);
      if (end > i) {
        const options = pattern.slice(i + 1, end).split(",").map(escapeRegExp);
        out += `(?:${options.join("|")})`;
        i = end;
      } else {
        out += "\\{";
      }
    } else {
      out += escapeRegExp(char);
    }
  }
  return new RegExp(`^${out}$`);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function isExcluded(path: string, patterns: string[]): boolean {
  const base = path.split("/").pop() ?? path;
  return patterns.some((pattern) => {
    const normalized = pattern.replace(/^\.\//, "");
    if (!normalized.includes("/")) {
      // A bare pattern matches any basename, like gitignore.
      return globToRegExp(normalized).test(base);
    }
    return globToRegExp(normalized).test(path);
  });
}

/** Splits `git diff` output into one segment per file. */
export function splitDiffSegments(raw: string): DiffSegment[] {
  const segments: DiffSegment[] = [];
  let current: DiffSegment | undefined;
  let buffer: string[] = [];

  const flush = (): void => {
    if (current) {
      current.text = buffer.join("\n");
      segments.push(current);
    }
    buffer = [];
    current = undefined;
  };

  for (const line of raw.split("\n")) {
    if (line.startsWith("diff --git ")) {
      flush();
      const path = pathFromDiffHeader(line);
      current = { path, text: "" };
      buffer.push(line);
    } else if (current) {
      buffer.push(line);
    }
  }
  flush();

  // Drop the trailing empty line git leaves behind, keeping diffs copy-pasteable.
  for (const segment of segments) segment.text = segment.text.replace(/\n+$/, "");
  return segments;
}

function pathFromDiffHeader(line: string): string {
  // `diff --git a/path b/path`; paths with spaces are quoted, which we leave be.
  const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
  return (match?.[2] ?? line).replace(/^"|"$/g, "");
}

function isBinaryContent(buffer: Buffer): boolean {
  const probe = buffer.subarray(0, Math.min(buffer.length, 8000));
  return probe.includes(0);
}

/** Builds a git-style patch for an untracked file so the model can read it. */
export async function synthesizeUntrackedSegment(
  root: string,
  file: FileChange,
): Promise<DiffSegment | undefined> {
  const absolute = join(root, file.path);
  try {
    const info = await lstat(absolute);
    if (info.isSymbolicLink()) {
      const target = await readlink(absolute);
      return {
        path: file.path,
        text: [
          `diff --git a/${file.path} b/${file.path}`,
          "new file mode 120000",
          "--- /dev/null",
          `+++ b/${file.path}`,
          "@@ -0,0 +1 @@",
          `+${target}`,
        ].join("\n"),
      };
    }
    if (!info.isFile()) return undefined;
    if (info.size > 2 * 1024 * 1024) {
      return {
        path: file.path,
        text: `new file: ${file.path} (${formatBytes(info.size)}, binary or too large to include)`,
      };
    }
    const buffer = await readFile(absolute);
    if (isBinaryContent(buffer)) {
      return {
        path: file.path,
        text: `new file: ${file.path} (binary, ${formatBytes(info.size)})`,
      };
    }
    let content = buffer.toString("utf8").replace(/\r\n/g, "\n");
    let cut = false;
    if (content.length > UNTRACKED_FILE_LIMIT) {
      content = content.slice(0, UNTRACKED_FILE_LIMIT);
      cut = true;
    }
    const lines = content.split("\n");
    if (lines.at(-1) === "") lines.pop();
    const body = lines.map((line) => `+${line}`).join("\n");
    return {
      path: file.path,
      text: [
        `diff --git a/${file.path} b/${file.path}`,
        "new file mode 100644",
        "--- /dev/null",
        `+++ b/${file.path}`,
        `@@ -0,0 +1,${lines.length} @@`,
        body,
        cut ? "\\ No newline at end of file (truncated)" : "",
      ]
        .filter((line) => line !== "")
        .join("\n"),
    };
  } catch {
    return undefined;
  }
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface TruncateOptions {
  budget: number;
}

export interface TruncateResult {
  text: string;
  rawChars: number;
  truncated: boolean;
  truncatedFiles: string[];
}

/**
 * Shares `budget` between segments instead of spending it in path order.
 *
 * Every file gets an equal share first (never more than it needs), then the
 * leftovers of the small files are handed back to the ones that were cut. A
 * single huge generated file can therefore no longer starve every file after
 * it, which used to be the common failure mode on large repositories.
 */
export function truncateSegments(segments: DiffSegment[], options: TruncateOptions): TruncateResult {
  const budget = Math.max(0, options.budget);
  const rawChars = segments.reduce((sum, segment) => sum + segment.text.length + 1, 0);

  if (rawChars <= budget) {
    return {
      text: segments.map((segment) => segment.text).join("\n"),
      rawChars,
      truncated: false,
      truncatedFiles: [],
    };
  }

  const sizes = segments.map((segment) => segment.text.length);
  const fair = perFileShare(sizes, budget);
  const allowances = sizes.map((size) => Math.min(size, fair));
  let left = budget - allowances.reduce((sum, allowance) => sum + allowance, 0);

  // Hand what the short files did not use back to the ones that were cut.
  for (let index = 0; index < sizes.length && left > 0; index += 1) {
    const size = sizes[index] as number;
    const current = allowances[index] as number;
    if (current >= size) continue;
    const extra = Math.min(size - current, left);
    allowances[index] = current + extra;
    left -= extra;
  }

  const pieces: string[] = [];
  const truncatedFiles: string[] = [];

  segments.forEach((segment, index) => {
    const size = sizes[index] as number;
    const allowance = allowances[index] as number;
    if (allowance >= size) {
      pieces.push(segment.text);
      return;
    }
    if (allowance < MIN_USEFUL_SLICE) {
      // Not enough room for a useful slice: name the file without its body.
      truncatedFiles.push(segment.path);
      return;
    }
    const cut = segment.text.slice(0, Math.max(0, allowance - 120));
    pieces.push(`${cut}\n... [diff for ${segment.path} truncated, ${formatBytes(allowance)} kept]`);
    truncatedFiles.push(segment.path);
  });

  if (truncatedFiles.length > 0) {
    pieces.push(
      "\n[NOTE] The diff above was shortened to fit the token budget. " +
        "Only mention files you have evidence for; never invent changes.",
    );
  }

  return {
    text: pieces.join("\n"),
    rawChars,
    truncated: truncatedFiles.length > 0,
    truncatedFiles,
  };
}

/** Equal share of the budget per file, capped so the total never exceeds it. */
function perFileShare(sizes: number[], budget: number): number {
  if (sizes.length === 0) return budget;
  return Math.max(0, Math.floor(budget / sizes.length));
}

export interface CollectDiffOptions {
  root: string;
  stagedOnly: boolean;
  budget: number;
  exclude?: string[];
  files?: FileChange[];
  /** Annotate every hunk with an index and expose them for hunk-level selection. */
  hunks?: boolean;
}

/** Gathers everything the model needs to see about the pending changes. */
export async function collectDiff(options: CollectDiffOptions): Promise<DiffBundle> {
  const patterns = options.exclude ?? [];
  const files = (options.files ?? collectChanges(options.root, options.stagedOnly)).map((file) => ({
    ...file,
    excluded: isExcluded(file.path, patterns),
  }));

  const raw = diffText(options.root, options.stagedOnly);
  const byPath = new Map(files.map((file) => [file.path, file]));
  const segments = splitDiffSegments(raw).filter(
    (segment) => !byPath.get(segment.path)?.excluded,
  );

  const untracked = files.filter((file) => file.status === "untracked" && !file.excluded);
  const synthesized: DiffSegment[] = [];
  for (const file of untracked) {
    const segment = await synthesizeUntrackedSegment(options.root, file);
    if (segment) synthesized.push(segment);
  }

  const allSegments = [...segments, ...synthesized];

  // A mode-only or attribute-only change has no text in `git diff`; say so
  // instead of leaving the model to guess from a file name alone.
  const covered = new Set(allSegments.map((segment) => segment.path));
  for (const file of files) {
    if (file.excluded || file.binary || covered.has(file.path)) continue;
    if (file.status === "untracked" || file.status === "ignored") continue;
    allSegments.push({
      path: file.path,
      text: `diff --git a/${file.path} b/${file.path}\n[metadata-only change: file mode or attributes, no line changes]`,
    });
  }

  // Hunk labels are added before truncation so the indices the model sees stay
  // stable even when the budget cuts a file short.
  const parsed = options.hunks ? allSegments.map((segment) => parseFileDiff(segment)) : undefined;
  const promptSegments = parsed
    ? allSegments.map((segment, index) => {
        const file = parsed[index];
        return file ? { path: segment.path, text: annotateFileDiff(file) } : segment;
      })
    : allSegments;

  const rawChars = allSegments.reduce((sum, segment) => sum + segment.text.length + 1, 0);
  const excludedFiles = files.filter((file) => file.excluded).map((file) => file.path);
  const result = truncateSegments(promptSegments, { budget: options.budget });

  return {
    files,
    text: result.text,
    rawChars,
    truncated: result.truncated,
    truncatedFiles: result.truncatedFiles,
    excludedFiles,
    ...(options.hunks ? { hunks: collectHunks(allSegments) } : {}),
    segments: allSegments,
  };
}
