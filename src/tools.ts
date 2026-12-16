import { existsSync, lstatSync, readdirSync, readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";

import { DEFAULT_CLIP_LIMIT, ToolError, clip, confine, confineRead, relative } from "./workspace.ts";

export const MAX_READ_LINES = 2_000;
const MAX_LIST_ENTRIES = 500;
/**
 * Search results are capped and say so.
 *
 * `listDir` already returned `{path, entries, truncated}`, so an object is this
 * API's convention. An array cannot carry the flag: `JSON.stringify` drops extra
 * properties on an array, so a `truncated` attached to one is invisible to the
 * client. Measured before this: a 600-file directory reported exactly 500 paths
 * and 500 grep hits with nothing to distinguish that from a real total, and an
 * agent that then counted results, or concluded a file was absent, worked from a
 * silent lie.
 *
 * All three caps are 500 so the limit is one number to remember.
 */
const MAX_GREP_HITS = 500;
const MAX_GLOB_ENTRIES = 500;

/**
 * Never searched, even with `all`. Version-control internals are binary objects
 * and a walk of them cannot produce a useful match.
 */
const ALWAYS_SKIP = new Set([".git"]);

/**
 * Skipped only when there is no `.gitignore` to consult.
 *
 * In a repository the ignore rules are the authority, and git already excludes
 * these. This list exists for the non-repository case, where a walk has nothing
 * else to go on and `node_modules` alone can be a hundred thousand files.
 */
const HEURISTIC_SKIP = new Set([...ALWAYS_SKIP, "node_modules", ".venv", "__pycache__", "dist", "build"]);

/**
 * Lockfiles skipped by `grep` by default unless `all: true`, an explicit include
 * `glob`, or a direct file `path` is given. A single lockfile otherwise eats the
 * 500-hit cap and crowds out real source matches.
 */
const LOCKFILES = new Set([
  "uv.lock",
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "Cargo.lock",
  "Gemfile.lock",
  "poetry.lock",
  "composer.lock",
  "Pipfile.lock",
  "flake.lock",
]);

export type DirEntry = { name: string; type: "dir" | "file"; size?: number };
/**
 * A grep match. The path field is `path`, not `file`, because every other tool
 * in this API names it `path` (`readFile`, `writeFile`, `listDir`, `glob`). It was
 * `file` until a model wrote `m.path` from that pattern and got `undefined`, which
 * JSON renders as `null` with no error: `[...new Set(matches.map(m => m.path))]`
 * returned `[null]` instead of the files.
 */
export type GrepHit = {
  path: string;
  line: number;
  text: string;
  before?: string[];
  after?: string[];
};

/** A file is treated as binary when its first 8 KiB contain a NUL byte. */
const BINARY_SNIFF_BYTES = 8_192;
/** Files larger than this are never read into memory for searching. */
const MAX_SEARCH_BYTES = 5_000_000;

function isBinary(file: string): boolean {
  try {
    const handle = Bun.file(file);
    if (handle.size > MAX_SEARCH_BYTES) return true;
    const buffer = readFileSync(file);
    return buffer.subarray(0, BINARY_SNIFF_BYTES).includes(0);
  } catch {
    return true;
  }
}

/**
 * Files git would search, relative to `base`, or null when `base` is not inside a
 * work tree.
 *
 * `--cached --others --exclude-standard` is exactly "tracked plus untracked, minus
 * ignored", which is what respecting `.gitignore` means. It also picks up
 * `.git/info/exclude` and the user's global ignore file, which a hand-rolled
 * `.gitignore` parser would miss.
 *
 * Run with `cwd: base`, git scopes to that directory and returns paths relative to
 * it, so a subdirectory search needs no repository-root resolution.
 *
 * Measured at 6ms for a 288-file repository, and 4ms to fail outside one, so the
 * fallback costs nothing.
 */
function gitListedFiles(base: string): string[] | null {
  let stdout: string;
  try {
    const proc = Bun.spawnSync({
      cmd: ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      cwd: base,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    if (proc.exitCode !== 0) return null;
    stdout = proc.stdout.toString();
  } catch {
    // No git on PATH, or a cwd that disappeared. Fall back to a walk.
    return null;
  }
  return stdout.split("\0").filter(Boolean).map((entry) => path.resolve(base, entry));
}

/** Every regular file under `base`, skipping the named directories. */
function walkFiles(base: string, skip: Set<string>): string[] {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!skip.has(entry.name)) walk(full);
        continue;
      }
      // `isFile()` is false for a symlink, so a link out of the workspace is
      // never read. `git ls-files` does list symlinks, so the caller filters
      // those too rather than relying on this alone.
      if (entry.isFile()) files.push(full);
    }
  };
  walk(base);
  return files;
}

/**
 * The files a search should consider, applying `.gitignore` unless asked not to.
 *
 * Returns the enumerator's result plus whether the ignore rules were applied, so
 * the caller can tell a filtered list from a complete one.
 *
 * An explicit `path` wins over the ignore rules. `grep("x", {path: "build"})` is
 * a request for `build`, and returning nothing because `build/` is in
 * `.gitignore` would read as "no matches" when the caller pointed at the
 * directory on purpose. That case is detected from the same git call: if git
 * lists no files for a directory that has some, the directory itself is ignored,
 * so fall back to walking it.
 */
/**
 * Walk a non-repository directory, delegating any nested git repository to
 * `git ls-files` so multi-repo workspaces still respect each repo's `.gitignore`.
 */
function walkWithSubRepos(base: string): { files: string[]; filtered: boolean } {
  const files: string[] = [];
  let filtered = false;
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (HEURISTIC_SKIP.has(entry.name)) continue;
        if (existsSync(path.join(full, ".git"))) {
          const subListed = gitListedFiles(full);
          if (subListed !== null) {
            files.push(...subListed);
            filtered = true;
            continue;
          }
        }
        walk(full);
        continue;
      }
      if (entry.isFile()) files.push(full);
    }
  };
  walk(base);
  return { files, filtered };
}

function searchFiles(base: string, all: boolean): { files: string[]; filtered: boolean } {
  if (all) return { files: walkFiles(base, ALWAYS_SKIP), filtered: false };
  const listed = gitListedFiles(base);
  if (listed === null) return walkWithSubRepos(base);
  if (listed.length === 0) {
    const walked = walkFiles(base, HEURISTIC_SKIP);
    // A directory with files that git will not list is itself ignored, so honor
    // the explicit path. An empty directory just stays empty.
    if (walked.length > 0) return { files: walked, filtered: false };
  }
  return { files: listed, filtered: true };
}

export function readFile(
  input: string,
  options: { offset?: number; limit?: number; numbered?: boolean } = {},
): { path: string; startLine: number; content: string; totalLines: number } {
  const { path: target, display } = confineRead(input);
  let stat;
  try {
    stat = statSync(target);
  } catch {
    throw new ToolError("NOT_FOUND", `not a file: ${input}`);
  }
  if (!stat.isFile()) throw new ToolError("NOT_A_FILE", `not a file: ${input}`);
  if (isBinary(target)) throw new ToolError("IS_BINARY", `binary file, ${stat.size} bytes: ${input}`);

  const start = Math.max(1, Math.floor(options.offset ?? 1));
  const limit = Math.max(1, Math.min(Math.floor(options.limit ?? MAX_READ_LINES), MAX_READ_LINES));

  const lines = readFileSync(target, "utf8").split("\n");
  const slice = lines.slice(start - 1, start - 1 + limit);
  // Unnumbered by default so callers inside `code` can parse or match `content`
  // directly (e.g. JSON.parse) without stripping prefixes. Pass `numbered: true`
  // to get compact unpadded line numbers.
  const rendered =
    options.numbered === true
      ? slice.map((line, index) => `${start + index}\t${line}`).join("\n")
      : slice.join("\n");

  return {
    path: display,
    startLine: start,
    content: slice.length ? clip(rendered, DEFAULT_CLIP_LIMIT, start) : `(no lines at offset ${start})`,
    totalLines: lines.length,
  };
}

export function writeFile(input: string, content: string): { path: string; bytes: number } {
  const target = confine(input);
  try {
    if (statSync(target).isDirectory()) {
      throw new ToolError("NOT_A_FILE", `path is a directory: ${input}`);
    }
  } catch (error) {
    if (error instanceof ToolError) throw error;
  }
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content, "utf8");
  return { path: relative(target), bytes: Buffer.byteLength(content, "utf8") };
}

export type EditHunk = { old: string; new: string; replaceAll?: boolean };
export type EditResult = { path: string; replaced: number; startLine: number; endLine: number };

function occurrenceLines(text: string, needle: string, maxLines = 8): string {
  const lines: number[] = [];
  let pos = 0;
  while (pos <= text.length) {
    const idx = text.indexOf(needle, pos);
    if (idx === -1) break;
    if (lines.length < maxLines) {
      lines.push(text.slice(0, idx).split("\n").length);
    } else {
      return `${lines.join(", ")}, …`;
    }
    pos = idx + Math.max(1, needle.length);
  }
  return lines.join(", ");
}

/** Produce a targeted hint when an exact `editFile` match misses due to line endings, whitespace, or drift. */
function noMatchHint(text: string, oldString: string): string {
  const normText = text.replace(/\r\n/g, "\n");
  const normOld = oldString.replace(/\r\n/g, "\n");
  if (normText !== text && normText.includes(normOld)) {
    return "; file uses CRLF (\\r\\n) line endings";
  }
  const fileLines = normText.split("\n");
  const collapse = (value: string) =>
    value
      .split("\n")
      .map((line) => line.trim().replace(/[ \t]+/g, " "))
      .join("\n");
  const normNeedle = collapse(normOld);
  if (normNeedle.trim().length > 0) {
    const windowSize = normOld.split("\n").length;
    for (let i = 0; i <= fileLines.length - windowSize; i += 1) {
      if (collapse(fileLines.slice(i, i + windowSize).join("\n")) === normNeedle) {
        return `; similar text found around line ${i + 1} with different whitespace/indentation`;
      }
    }
  }
  // Anchor fallback: locate the first substantive line of oldString so the caller
  // can see the drifted lines immediately without spending a separate readFile turn.
  const anchor = normOld
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length >= 6);
  if (anchor) {
    const hits: number[] = [];
    for (let i = 0; i < fileLines.length; i += 1) {
      if (fileLines[i]!.trim() === anchor) hits.push(i);
    }
    if (hits.length === 0) {
      for (let i = 0; i < fileLines.length; i += 1) {
        if (fileLines[i]!.includes(anchor)) hits.push(i);
      }
    }
    if (hits.length > 0 && hits.length <= 5) {
      const first = hits[0]!;
      const preview = fileLines
        .slice(first, first + 3)
        .map((line, idx) => `${first + idx + 1}: ${line.trimEnd()}`)
        .join(" | ");
      const clipped = preview.length <= 200 ? preview : `${preview.slice(0, 199)}…`;
      const where = hits.map((i) => i + 1).join(", ");
      return `; first line matches at line ${where} (${clipped})`;
    }
  }
  return "";
}

function applyOneHunk(
  text: string,
  input: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
  label?: string,
): { updated: string; replaced: number; startLine: number; endLine: number } {
  const prefix = label ? `${label}: ` : "";
  if (oldString === newString) {
    throw new ToolError("BAD_ARGUMENT", `${prefix}oldString and newString are identical`);
  }
  if (oldString.length === 0) {
    throw new ToolError("BAD_ARGUMENT", `${prefix}oldString must not be empty`);
  }

  const occurrences = text.split(oldString).length - 1;
  if (occurrences === 0) {
    throw new ToolError(
      "NO_MATCH",
      `${prefix}oldString not found in ${input}${noMatchHint(text, oldString)}`,
    );
  }
  if (occurrences > 1 && !replaceAll) {
    const lines = occurrenceLines(text, oldString);
    throw new ToolError(
      "AMBIGUOUS_MATCH",
      `${prefix}oldString appears ${occurrences} times in ${input} (lines ${lines}); add surrounding context or set replaceAll`,
    );
  }

  const firstIdx = text.indexOf(oldString);
  const startLine = text.slice(0, firstIdx).split("\n").length;
  const replaced = replaceAll ? occurrences : 1;

  if (replaceAll && occurrences > 1) {
    const parts = text.split(oldString);
    const updated = parts.join(newString);
    const tailLen = parts[parts.length - 1]!.length;
    const span = updated.slice(0, updated.length - tailLen);
    const spanLines = span.split("\n").length;
    const endLine =
      newString.endsWith("\n") && newString.length > 0 ? Math.max(startLine, spanLines - 1) : spanLines;
    return { updated, replaced, startLine, endLine };
  }

  const updated = text.slice(0, firstIdx) + newString + text.slice(firstIdx + oldString.length);
  const newLines = newString.split("\n").length;
  const endLine =
    newString.endsWith("\n") && newString.length > 0
      ? Math.max(startLine, startLine + newLines - 2)
      : startLine + newLines - 1;
  return { updated, replaced, startLine, endLine };
}

export function editFile(input: string, edits: EditHunk | EditHunk[]): EditResult;
export function editFile(
  input: string,
  oldString: string,
  newString: string,
  options?: { replaceAll?: boolean },
): EditResult;
export function editFile(
  input: string,
  oldOrEdits: string | EditHunk | EditHunk[],
  newString?: string,
  options: { replaceAll?: boolean } = {},
): EditResult {
  const target = confine(input);
  let stat;
  try {
    stat = statSync(target);
  } catch {
    throw new ToolError("NOT_FOUND", `not a file: ${input}`);
  }
  if (!stat.isFile()) throw new ToolError("NOT_A_FILE", `not a file: ${input}`);

  if (Array.isArray(oldOrEdits)) {
    if (oldOrEdits.length === 0) {
      throw new ToolError("BAD_ARGUMENT", "edits array must not be empty");
    }
    let current = readFileSync(target, "utf8");
    let totalReplaced = 0;
    let minStart = Number.POSITIVE_INFINITY;
    let maxEnd = 0;

    // Validate and apply every hunk in memory first so a failure never leaves
    // the file half-mutated on disk.
    for (let i = 0; i < oldOrEdits.length; i += 1) {
      const hunk = oldOrEdits[i];
      if (
        typeof hunk !== "object" ||
        hunk === null ||
        typeof hunk.old !== "string" ||
        typeof hunk.new !== "string"
      ) {
        throw new ToolError("BAD_ARGUMENT", `edit[${i}]: must be { old: string, new: string, replaceAll?: boolean }`);
      }
      const step = applyOneHunk(
        current,
        input,
        hunk.old,
        hunk.new,
        hunk.replaceAll === true,
        `edit[${i}]`,
      );
      current = step.updated;
      totalReplaced += step.replaced;
      minStart = Math.min(minStart, step.startLine);
      maxEnd = Math.max(maxEnd, step.endLine);
    }

    writeFileSync(target, current, "utf8");
    return { path: relative(target), replaced: totalReplaced, startLine: minStart, endLine: maxEnd };
  }

  if (typeof oldOrEdits === "object" && oldOrEdits !== null) {
    if (typeof oldOrEdits.old !== "string" || typeof oldOrEdits.new !== "string") {
      throw new ToolError("BAD_ARGUMENT", "edit must be { old: string, new: string, replaceAll?: boolean }");
    }
    const text = readFileSync(target, "utf8");
    const result = applyOneHunk(text, input, oldOrEdits.old, oldOrEdits.new, oldOrEdits.replaceAll === true);
    writeFileSync(target, result.updated, "utf8");
    return {
      path: relative(target),
      replaced: result.replaced,
      startLine: result.startLine,
      endLine: result.endLine,
    };
  }

  if (typeof oldOrEdits !== "string" || typeof newString !== "string") {
    throw new ToolError(
      "BAD_ARGUMENT",
      "editFile expects (path, old, new, options?), (path, { old, new, replaceAll? }), or (path, edits[])",
    );
  }
  const text = readFileSync(target, "utf8");
  const result = applyOneHunk(text, input, oldOrEdits, newString, options.replaceAll === true);
  writeFileSync(target, result.updated, "utf8");
  return {
    path: relative(target),
    replaced: result.replaced,
    startLine: result.startLine,
    endLine: result.endLine,
  };
}

export function listDir(input = "."): { path: string; entries: DirEntry[]; truncated: boolean } {
  const { path: target, display } = confineRead(input);
  let stat;
  try {
    stat = statSync(target);
  } catch {
    throw new ToolError("NOT_FOUND", `not a directory: ${input}`);
  }
  if (!stat.isDirectory()) throw new ToolError("NOT_A_DIRECTORY", `not a directory: ${input}`);

  const all = readdirSync(target, { withFileTypes: true }).sort((a, b) => {
    if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
    return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  });

  const entries = all.slice(0, MAX_LIST_ENTRIES).map((entry): DirEntry => {
    if (entry.isDirectory()) return { name: entry.name, type: "dir" };
    try {
      return { name: entry.name, type: "file", size: statSync(path.join(target, entry.name)).size };
    } catch {
      return { name: entry.name, type: "file" };
    }
  });

  return { path: display, entries, truncated: all.length > entries.length };
}

export type GlobResult = {
  paths: string[];
  truncated: boolean;
  ignored: boolean;
  /**
   * Present only when the result is empty but a recursive pattern would match.
   *
   * A slashless pattern is top-level only, which is standard glob and matches
   * bash, Node, and `Bun.Glob`, because `*` does not cross `/`. But an empty
   * result is then indistinguishable from "this file does not exist": reported as
   * `glob("*cardpack*")` returning `[]` when four files matched the recursive form.
   * The hint costs one extra scan, paid only when the result is already empty, and
   * it changes no result that is not empty.
   */
  hint?: string;
};
export type GrepResult = { matches: GrepHit[]; truncated: boolean; ignored: boolean };
export type GrepFilesResult = { paths: string[]; truncated: boolean; ignored: boolean };

export function glob(
  pattern: string,
  options: { path?: string; all?: boolean } = {},
): GlobResult {
  const { path: base, display: baseDisplay } = confineRead(options.path ?? ".");
  try {
    if (!statSync(base).isDirectory()) throw new ToolError("NOT_A_DIRECTORY", `not a directory: ${options.path}`);
  } catch (error) {
    if (error instanceof ToolError) throw error;
    throw new ToolError("NOT_FOUND", `not a directory: ${options.path ?? "."}`);
  }

  // Same file set as `grep`, so the two cannot disagree about what exists.
  // `Bun.Glob` does not read `.gitignore` or skip `node_modules`/`.git` (verified),
  // so filtering against `searchFiles` keeps both tools aligned inside and outside
  // a repository.
  const { files: candidates, filtered } = searchFiles(base, options.all === true);
  const allowed = new Set(candidates);

  /** Scan one pattern, applying the same candidate filter as `grep`. */
  const scan = (candidate: string, limit: number): { paths: string[]; truncated: boolean } => {
    const paths: string[] = [];
    let cut = false;
    for (const match of new Bun.Glob(candidate).scanSync({ cwd: base, onlyFiles: true })) {
      const full = path.resolve(base, match);
      if (!allowed.has(full)) continue;
      if (paths.length >= limit) {
        cut = true;
        break;
      }
      paths.push(path.join(baseDisplay, match));
    }
    return { paths: paths.sort(), truncated: cut };
  };

  const found = scan(pattern, MAX_GLOB_ENTRIES);

  // Empty and slashless: say whether a recursive pattern would have matched.
  if (found.paths.length === 0 && !pattern.includes("/")) {
    const recursive = `**/${pattern}`;
    const wider = scan(recursive, MAX_GLOB_ENTRIES);
    if (wider.paths.length > 0) {
      return {
        ...found,
        ignored: filtered,
        hint: `no top-level match; ${JSON.stringify(recursive)} finds ${wider.paths.length}`,
      };
    }
  }

  return { ...found, ignored: filtered };
}

export type GrepOptions = {
  path?: string;
  /**
   * One filter, or several applied in order the way `rg -g` takes several.
   * A leading `!` negates, and `\!` asks for a literal `!`.
   */
  glob?: string | string[];
  /**
   * Overrides the smart-case default. Omit it to get smart case, which is what
   * most searches want; pass `false` to force an exact case match.
   */
  ignoreCase?: boolean;
  fixed?: boolean;
  /** Search ignored files and lockfiles too, the way `rg --no-ignore` does. */
  all?: boolean;
  /** Lines of surrounding context (0-10) attached as `before`/`after` arrays. */
  context?: number;
  /** Cap matches collected per file (like `rg -m`). */
  maxPerFile?: number;
  /** Cap total matches (or matching paths with filesOnly:true) across all files (default/max 500). */
  maxMatches?: number;
  /** Return matching file paths only (like `rg -l`). */
  filesOnly?: boolean;
};

export function grep(pattern: string, options: GrepOptions & { filesOnly: true }): GrepFilesResult;
export function grep(pattern: string, options?: GrepOptions & { filesOnly?: false }): GrepResult;
export function grep(pattern: string, options?: GrepOptions): GrepResult | GrepFilesResult;
export function grep(pattern: string, options: GrepOptions = {}): GrepResult | GrepFilesResult {
  const { path: base, display: baseDisplay } = confineRead(options.path ?? ".");

  const contextLines =
    options.context === undefined
      ? 0
      : Math.max(0, Math.min(10, Math.floor(options.context)));
  const maxPerFile =
    options.maxPerFile === undefined
      ? Number.POSITIVE_INFINITY
      : Math.max(1, Math.floor(options.maxPerFile));
  const maxMatches =
    options.maxMatches === undefined
      ? MAX_GREP_HITS
      : Math.max(1, Math.min(Math.floor(options.maxMatches), MAX_GREP_HITS));
  const filesOnly = options.filesOnly === true;

  /**
   * Smart case, the way `rg -S` works: an all-lowercase pattern matches any case,
   * and any uppercase letter in the pattern makes it exact.
   */
  const smartCase = !/[A-Z]/.test(pattern);
  const ignoreCase = options.ignoreCase ?? smartCase;
  const regex = new RegExp(options.fixed ? escapeRegex(pattern) : pattern, ignoreCase ? "i" : "");
  const filters = toGlobFilters(options.glob);
  const hasInclude = filters.some((filter) => !filter.negated);
  const skipLockfiles = options.all !== true && !hasInclude;

  const hits: GrepHit[] = [];
  const matchingPaths: string[] = [];
  let truncated = false;
  let skippedLockfile = false;

  /** Search one file. Returns false when the global cap has been reached. */
  const searchFile = (full: string, isExplicitFile: boolean): boolean => {
    const baseName = path.basename(full);
    if (!isExplicitFile && skipLockfiles && LOCKFILES.has(baseName)) {
      skippedLockfile = true;
      return true;
    }

    // Filter on the name before touching the file.
    if (filters.length > 0) {
      const passes = accepts(filters, baseName, path.relative(base, full), hasInclude);
      if (!passes) return true;
    }

    let buffer: Buffer;
    try {
      const stats = lstatSync(full);
      if (!stats.isFile() || stats.size > MAX_SEARCH_BYTES) return true;
      buffer = readFileSync(full);
    } catch {
      return true;
    }
    if (buffer.subarray(0, BINARY_SNIFF_BYTES).includes(0)) return true;

    const lines = buffer.toString("utf8").split("\n");
    let fileHits = 0;
    for (let index = 0; index < lines.length; index += 1) {
      if (!regex.test(lines[index] ?? "")) continue;
      if (filesOnly) {
        if (matchingPaths.length >= maxMatches) {
          truncated = true;
          return false;
        }
        const displayPath = full === base ? baseDisplay : path.join(baseDisplay, path.relative(base, full));
        matchingPaths.push(displayPath);
        return true;
      }
      if (hits.length >= maxMatches) {
        truncated = true;
        return false;
      }
      const displayPath = full === base ? baseDisplay : path.join(baseDisplay, path.relative(base, full));
      const hit: GrepHit = { path: displayPath, line: index + 1, text: lines[index] ?? "" };
      if (contextLines > 0) {
        hit.before = lines.slice(Math.max(0, index - contextLines), index);
        hit.after = lines.slice(index + 1, index + 1 + contextLines);
      }
      hits.push(hit);
      fileHits += 1;
      if (fileHits >= maxPerFile) return true;
    }
    return true;
  };

  let stat;
  try {
    stat = statSync(base);
  } catch {
    throw new ToolError("NOT_FOUND", `not a path: ${options.path ?? "."}`);
  }

  if (stat.isFile()) {
    searchFile(base, true);
    return filesOnly
      ? { paths: matchingPaths, truncated, ignored: false }
      : { matches: hits, truncated, ignored: false };
  }

  const { files: candidates, filtered } = searchFiles(base, options.all === true);
  for (const file of candidates) {
    if (!searchFile(file, false)) break;
  }
  const ignored = filtered || skippedLockfile;
  return filesOnly
    ? { paths: matchingPaths, truncated, ignored }
    : { matches: hits, truncated, ignored };
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** One compiled glob filter, with the two decisions ripgrep makes per pattern. */
type GlobFilter = { matcher: Bun.Glob; byName: boolean; negated: boolean };

/**
 * Compile `glob` into ordered filters, mirroring `rg -g`.
 *
 * A leading `!` negates. `\!` asks for a literal `!`, so a file really named
 * `!important.md` stays reachable. Everything else passes through untouched,
 * including a `!` that is not in first position.
 *
 * `Bun.Glob` negates a leading `!` by itself, which would fight the ordered
 * decision in `accepts`, so a negated pattern has the bang stripped here and the
 * ordering takes over. A `\!` escape is left intact, because `Bun.Glob` already
 * reads it as a literal bang and stripping it would leave `bang.ts`, which does
 * not match `!bang.ts`.
 */
function toGlobFilters(glob: string | string[] | undefined): GlobFilter[] {
  if (glob === undefined) return [];
  return (Array.isArray(glob) ? glob : [glob]).map((raw) => {
    const negated = raw.startsWith("!") && !raw.startsWith("\\!");
    const body = negated ? raw.slice(1) : raw;
    // The slash test looks at the pattern with the escape removed, so `\!dir/x`
    // is still recognised as a path pattern.
    const plain = raw.startsWith("\\!") ? raw.slice(1) : body;
    return { matcher: new Bun.Glob(body), byName: !plain.includes("/"), negated };
  });
}

/**
 * Decide whether one file passes the filters.
 *
 * The last filter that matches decides, so a later include rescues a file an
 * earlier negation removed, and the reverse. When nothing matches, the answer
 * depends on what kind of filter was given: a list containing an include means
 * "only these", so an unmatched file is out, while a list of nothing but
 * negations means "everything except these", so an unmatched file is in. That is
 * what makes `-g '!*.ts'` on its own a usable search.
 */
function accepts(
  filters: GlobFilter[],
  name: string,
  relativePath: string,
  hasInclude: boolean,
): boolean {
  let decision: boolean | undefined;
  for (const filter of filters) {
    if (filter.matcher.match(filter.byName ? name : relativePath)) decision = !filter.negated;
  }
  return decision ?? !hasInclude;
}
