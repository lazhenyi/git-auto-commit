import type { DiffHunk, DiffSegment, HunkSelection } from "./types.ts";

export interface ParsedHunk {
  /** 1-based index inside its file, matching the `[hunk N]` label. */
  index: number;
  lines: string;
}

export interface ParsedFileDiff {
  path: string;
  /** Everything before the first `@@` line (the `diff --git` / `---` / `+++` block). */
  header: string[];
  hunks: ParsedHunk[];
}

/**
 * Splits one file's diff into its file header and its `@@` hunks.
 * Returns undefined when the segment carries no hunks (binary or note-only).
 */
export function parseFileDiff(segment: DiffSegment): ParsedFileDiff | undefined {
  const header: string[] = [];
  const hunks: ParsedHunk[] = [];
  let buffer: string[] | undefined;

  for (const line of segment.text.split("\n")) {
    if (line.startsWith("@@")) {
      if (buffer) hunks.push({ index: hunks.length + 1, lines: buffer.join("\n") });
      buffer = [line];
      continue;
    }
    if (buffer) buffer.push(line);
    else header.push(line);
  }
  if (buffer) hunks.push({ index: hunks.length + 1, lines: buffer.join("\n") });

  if (hunks.length === 0) return undefined;
  return { path: segment.path, header, hunks };
}

/** Adds `[hunk N]` labels so the model can point at a single hunk. */
export function annotateFileDiff(parsed: ParsedFileDiff): string {
  const lines = [...parsed.header];
  for (const hunk of parsed.hunks) {
    lines.push(`[hunk ${hunk.index}]`);
    lines.push(hunk.lines);
  }
  return lines.join("\n");
}

/** Flattens every parsed segment into the hunk list used for validation. */
export function collectHunks(segments: DiffSegment[]): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  for (const segment of segments) {
    const parsed = parseFileDiff(segment);
    if (!parsed) continue;
    for (const hunk of parsed.hunks) {
      hunks.push({ path: parsed.path, index: hunk.index, text: hunk.lines });
    }
  }
  return hunks;
}

/**
 * Rebuilds a patch that contains only the selected hunks. The patch is applied
 * with `git apply --cached`, so the work tree keeps the unselected hunks.
 */
export function buildHunkPatch(parsed: ParsedFileDiff[], selection: HunkSelection[]): string {
  const wanted = new Map<string, Set<number>>();
  for (const entry of selection) {
    const set = wanted.get(entry.path) ?? new Set<number>();
    for (const index of entry.hunks) set.add(Math.trunc(index));
    wanted.set(entry.path, set);
  }

  const pieces: string[] = [];
  for (const file of parsed) {
    const indexes = wanted.get(file.path);
    if (!indexes || indexes.size === 0) continue;
    const chosen = file.hunks.filter((hunk) => indexes.has(hunk.index));
    if (chosen.length === 0) continue;
    pieces.push([...file.header, ...chosen.map((hunk) => hunk.lines)].join("\n"));
  }
  // `git apply` rejects a patch whose last line has no terminating newline.
  return pieces.map((piece) => `${piece}\n`).join("");
}

/** Number of hunks per path, for validating a model answer. */
export function hunkCounts(hunks: DiffHunk[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const hunk of hunks) {
    counts.set(hunk.path, Math.max(counts.get(hunk.path) ?? 0, hunk.index));
  }
  return counts;
}
