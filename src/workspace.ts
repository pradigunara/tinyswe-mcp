import { existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

/** Error codes surfaced to callers, both over MCP and inside the code sandbox. */
export type ToolErrorCode =
  | "ESCAPES_ROOT"
  | "NOT_FOUND"
  | "NOT_A_FILE"
  | "NOT_A_DIRECTORY"
  | "IS_BINARY"
  | "AMBIGUOUS_MATCH"
  | "NO_MATCH"
  | "BLOCKED"
  | "TIMEOUT"
  | "BAD_ARGUMENT";

export class ToolError extends Error {
  readonly code: ToolErrorCode;

  constructor(code: ToolErrorCode, message: string) {
    super(message);
    this.name = "ToolError";
    this.code = code;
  }
}

/**
 * Nearest ancestor that is a real repository, or null.
 *
 * The check is on `.git/HEAD`, not just the presence of `.git`. A stray empty
 * `.git` directory (common in temp dirs) would otherwise be treated as a repo
 * root and silently widen the workspace far above the project.
 */
function findGitRoot(start: string): string | null {
  let dir = start;
  for (;;) {
    const gitPath = path.join(dir, ".git");
    if (existsSync(gitPath)) {
      // A file here means a worktree or submodule pointer; a directory must
      // contain HEAD to be a usable repository.
      const isRepo = statSync(gitPath).isFile() || existsSync(path.join(gitPath, "HEAD"));
      if (isRepo) return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Resolve the workspace root once, and record where it came from so the choice
 * is debuggable from the server's stderr.
 *
 * Order matters. An MCP client or proxy decides the server's cwd, not the user,
 * so cwd alone is unreliable: a GUI client often starts servers in `/` or its
 * own bundle directory. An explicit variable is therefore preferred, with a git
 * root as a reasonable fallback when the server happens to be launched inside a
 * repository.
 *
 * MCP `roots` would be the protocol-native answer, but that feature is
 * deprecated as of 2026-07-28 (SEP-2577), and simple stdio proxies do not
 * forward it. Configuration is the documented replacement.
 */
function resolveInitialRoot(): { root: string; source: string } {
  const explicit = process.env.TINYSWE_MCP_ROOT;
  if (explicit?.trim()) {
    return { root: path.resolve(explicit), source: "TINYSWE_MCP_ROOT" };
  }

  const cwd = process.cwd();
  const gitRoot = findGitRoot(cwd);
  if (gitRoot) return { root: gitRoot, source: "git root above cwd" };
  return { root: cwd, source: "cwd" };
}

import { homedir } from "node:os";

const initial = resolveInitialRoot();

/**
 * Refuse a root so wide that confinement means nothing.
 *
 * If the server is started from `/` or from your home directory and nothing else
 * identifies a project, then "paths cannot escape the root" is a true statement
 * about a root that contains everything, which is worse than no claim at all.
 *
 * An explicit TINYSWE_MCP_ROOT is never refused: that is a deliberate choice.
 * Only a derived root can be accidentally enormous.
 */
export function assertUsableRoot(): void {
  if (initial.source === "TINYSWE_MCP_ROOT") return;

  const resolved = realpathSync(initial.root);
  const filesystemRoot = path.parse(resolved).root;
  if (resolved === filesystemRoot || resolved === realpathSync(homedir())) {
    throw new Error(
      `refusing to use ${resolved} as the workspace root (derived from ${initial.source}). ` +
        "Confinement would allow the entire filesystem. Set TINYSWE_MCP_ROOT to a specific " +
        "directory, or start the server from inside a project.",
    );
  }
}

/**
 * Workspace root, resolved once so symlink comparisons are stable.
 *
 * This is mutable on purpose: a Bun worker does not observe `process.env`
 * mutations made after the process started, so the sandbox worker receives the
 * root over postMessage and calls `configureRoot` before touching any path.
 */
let currentRoot = realpathSync(initial.root);
/** Per-call working directory (always confined inside `currentRoot`). */
let currentCwd = currentRoot;

/** How the root was chosen, for startup logging. */
export const rootSource = initial.source;

export function workspaceRoot(): string {
  return currentRoot;
}

export function workspaceCwd(): string {
  return currentCwd;
}

export function configureRoot(dir: string): void {
  currentRoot = realpathSync(path.resolve(dir));
  currentCwd = currentRoot;
}

/**
 * Set the per-call working directory, resolved relative to `currentRoot`
 * (never cumulatively) and confined inside it.
 */
export function configureCwd(dir?: string): string {
  if (dir === undefined) {
    currentCwd = currentRoot;
    return currentCwd;
  }
  if (typeof dir !== "string" || !dir.trim()) {
    throw new ToolError("BAD_ARGUMENT", "cwd must be a non-empty path string");
  }
  const absolute = path.resolve(currentRoot, dir);
  const resolved = resolveReal(absolute);
  if (!insideRoot(resolved)) {
    throw new ToolError("ESCAPES_ROOT", `path escapes workspace root ${currentRoot}: ${dir}`);
  }
  let stat;
  try {
    stat = statSync(resolved);
  } catch {
    throw new ToolError("NOT_FOUND", `not a directory: ${dir}`);
  }
  if (!stat.isDirectory()) {
    throw new ToolError("NOT_A_DIRECTORY", `not a directory: ${dir}`);
  }
  currentCwd = resolved;
  return currentCwd;
}

function insideDir(candidate: string, dir: string): boolean {
  return candidate === dir || candidate.startsWith(dir + path.sep);
}

function insideRoot(candidate: string): boolean {
  return insideDir(candidate, currentRoot);
}

/**
 * Auto-populated package-manager cache directories allowed as read-only symlink
 * targets when traversed through a `node_modules/` path inside the workspace.
 *
 * Bun, pnpm, npm, and Yarn commonly symlink installed packages out of
 * `node_modules/` into user-level global caches. Allowing read-only inspection
 * of those links avoids breaking `readFile`/`listDir`/`glob`/`grep` on installed
 * dependencies while keeping write tools and arbitrary symlinks strictly confined.
 */
function packageCacheRoots(): string[] {
  const home = homedir();
  const xdgData = process.env.XDG_DATA_HOME?.trim() || path.join(home, ".local", "share");
  const xdgCache = process.env.XDG_CACHE_HOME?.trim() || path.join(home, ".cache");
  const bunInstall = process.env.BUN_INSTALL?.trim() || path.join(home, ".bun");

  const candidates = [
    process.env.BUN_INSTALL_CACHE_DIR?.trim(),
    path.join(bunInstall, "install", "cache"),
    process.env.PNPM_STORE_PATH?.trim(),
    process.env.PNPM_HOME?.trim(),
    path.join(xdgData, "pnpm", "store"),
    path.join(xdgCache, "pnpm"),
    path.join(home, ".pnpm-store"),
    process.env.NPM_CONFIG_CACHE?.trim(),
    path.join(home, ".npm"),
    path.join(xdgCache, "yarn"),
    path.join(home, ".yarn"),
  ];

  const roots: string[] = [];
  const seen = new Set<string>();
  for (const dir of candidates) {
    if (!dir) continue;
    try {
      const resolved = realpathSync(path.resolve(dir));
      if (!seen.has(resolved)) {
        seen.add(resolved);
        roots.push(resolved);
      }
    } catch {
      // Cache directory does not exist on this machine.
    }
  }
  return roots;
}

function hasNodeModulesSegment(logicalAbsolute: string): boolean {
  if (!insideRoot(logicalAbsolute)) return false;
  const rel = path.relative(currentRoot, logicalAbsolute);
  return rel.split(path.sep).includes("node_modules");
}

function resolveReal(absolute: string): string {
  let probe = absolute;
  while (!existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const realProbe = realpathSync(probe);
  const remainder = path.relative(probe, absolute);
  return remainder ? path.join(realProbe, remainder) : realProbe;
}

/**
 * Resolve a caller-supplied path against the current working directory and
 * require it to stay inside ROOT.
 *
 * Symlinks are followed before the check, so a link pointing outside the root is
 * rejected. For paths that do not exist yet, the nearest existing ancestor is
 * resolved instead, which keeps `writeFile` from escaping through a symlinked
 * parent directory.
 */
export function confine(input: string): string {
  const absolute = path.resolve(currentCwd, input);
  const resolved = resolveReal(absolute);
  if (!insideRoot(resolved)) {
    throw new ToolError("ESCAPES_ROOT", `path escapes workspace root ${currentRoot}: ${input}`);
  }
  return resolved;
}

/**
 * Resolve a path for read-only tools (`readFile`, `listDir`, `glob`, `grep`).
 *
 * Identical to `confine()`, except symlinks under `node_modules/` that resolve
 * into an auto-detected package-manager cache directory are permitted read-only.
 * `display` keeps the `cwd`-relative logical path so returned paths stay
 * directly usable in follow-up calls.
 */
export function confineRead(input: string): { path: string; display: string } {
  const absolute = path.resolve(currentCwd, input);
  const resolved = resolveReal(absolute);
  if (insideRoot(resolved)) {
    return { path: resolved, display: relative(resolved) };
  }
  if (
    hasNodeModulesSegment(absolute) &&
    packageCacheRoots().some((cacheRoot) => insideDir(resolved, cacheRoot))
  ) {
    return { path: resolved, display: relative(absolute) };
  }
  throw new ToolError("ESCAPES_ROOT", `path escapes workspace root ${currentRoot}: ${input}`);
}

export function relative(p: string): string {
  return p === currentCwd ? "." : path.relative(currentCwd, p);
}

export function relativeToRoot(p: string): string {
  return p === currentRoot ? "." : path.relative(currentRoot, p);
}

export const DEFAULT_CLIP_LIMIT = 30_000;

/** Cap a string in the middle so both the start and the end survive. */
export function clip(text: string, limit = DEFAULT_CLIP_LIMIT, startLine = 1): string {
  if (text.length <= limit) return text;
  const half = Math.floor(limit / 2);
  const head = text.slice(0, half);
  const middle = text.slice(half, text.length - half);
  const tail = text.slice(-half);
  const elided = text.length - limit;

  // For multi-line text, report the exact omitted line range so a follow-up
  // readFile({ offset, limit }) lands directly on the missing slice.
  if (middle.includes("\n")) {
    const headNewlines = head.split("\n").length - 1;
    const middleNewlines = middle.split("\n").length - 1;
    const totalLines = headNewlines + middleNewlines + tail.split("\n").length;
    const omittedStart = startLine + headNewlines;
    const omittedEnd = startLine + headNewlines + middleNewlines;
    return `${head}\n\n... [${elided} chars elided, lines ${omittedStart}-${omittedEnd} of ${startLine + totalLines - 1}] ...\n\n${tail}`;
  }

  return `${head}\n\n... [${elided} chars elided] ...\n\n${tail}`;
}
