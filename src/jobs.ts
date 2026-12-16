import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { groupLeaderPrefix, mergeEnv, resolveArgv, stripAnsi, validateArgv } from "./command.ts";
import { ToolError, clip, confine, relativeToRoot, workspaceRoot } from "./workspace.ts";

/**
 * Ensure a private `0o700` directory owned by the current user and not a symlink.
 * Prevents multi-user `/tmp` pre-creation or symlink hijacking.
 */
function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory()) {
    throw new ToolError("NOT_A_DIRECTORY", `job directory is not a real directory: ${dir}`);
  }
  const uid = process.getuid?.();
  if (uid !== undefined && stat.uid !== uid) {
    throw new ToolError("BLOCKED", `job directory is not owned by current user: ${dir}`);
  }
  chmodSync(dir, 0o700);
}

/**
 * Private, per-user, per-workspace job store.
 *
 * Uses `$XDG_RUNTIME_DIR/tinyswe-mcp-jobs/<hash>` when available (already a
 * per-user `0o700` tmpfs on Linux) and falls back to `<tmpdir>/tinyswe-mcp-jobs-<uid>/<hash>`.
 * Scoping by workspace root keeps concurrent sessions on different projects from
 * seeing or interfering with each other's jobs.
 */
export function jobsRoot(): string {
  const uid = process.getuid?.() ?? 0;
  const xdg = process.env.XDG_RUNTIME_DIR?.trim();
  let parent: string;
  if (xdg && existsSync(xdg)) {
    try {
      const st = lstatSync(xdg);
      parent = st.isDirectory() && st.uid === uid
        ? path.join(xdg, "tinyswe-mcp-jobs")
        : path.join(tmpdir(), `tinyswe-mcp-jobs-${uid}`);
    } catch {
      parent = path.join(tmpdir(), `tinyswe-mcp-jobs-${uid}`);
    }
  } else {
    parent = path.join(tmpdir(), `tinyswe-mcp-jobs-${uid}`);
  }
  ensurePrivateDir(parent);
  const scope = createHash("sha256").update(workspaceRoot()).digest("hex").slice(0, 12);
  const scoped = path.join(parent, scope);
  ensurePrivateDir(scoped);
  return scoped;
}

/**
 * Old jobs are removed when a new one starts rather than on a timer, because a
 * timer would need a process to hold it and that is the state this design avoids.
 */
const MAX_AGE_MS = 12 * 60 * 60 * 1000;

/**
 * How long `job()` waits when the caller does not say.
 *
 * Long enough to cover a typical build step in one call, and short enough that a
 * client with a 30s cap still gets an answer rather than a cut-off call. A caller
 * that wants to wait longer says so; the wait is always clamped to the call.
 */
export const DEFAULT_WAIT = 30;

/**
 * Maximum seconds one `job(id, { wait })` poll may block before returning
 * `{ running: true }` cleanly.
 *
 * Remote MCP clients/gateways often abort tool calls around ~60s even when the
 * outer `TINYSWE_MCP_TIMEOUT` is much higher. Capping a single poll avoids
 * client-side `DEADLINE_EXCEEDED` errors that lose the job handle and output.
 * Configurable via `TINYSWE_MCP_MAX_JOB_WAIT` (seconds; `0` disables the cap).
 */
export const DEFAULT_MAX_JOB_WAIT = 45;

export function maxJobWait(raw: string | undefined = process.env.TINYSWE_MCP_MAX_JOB_WAIT): number {
  const trimmed = raw?.trim();
  if (!trimmed) return DEFAULT_MAX_JOB_WAIT;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return DEFAULT_MAX_JOB_WAIT;
  if (parsed <= 0) return Number.POSITIVE_INFINITY;
  return Math.max(1, Math.floor(parsed));
}
const TAIL_BYTES = 40_000;

export type JobHandle = { id: string; pid: number; running: true };

export type JobState = {
  id: string;
  running: boolean;
  /** null while the job runs, because a running process has no exit code yet. */
  code: number | null;
  output: string;
  ms: number;
};

export type JobSummary = {
  id: string;
  running: boolean;
  code: number | null;
  cwd: string;
  argv: string[];
  ms: number;
};

type JobMeta = {
  argv?: string[];
  cwd?: string;
  started?: number;
  pid?: number;
};

function jobDir(id: string): string {
  // The id comes from the model, so it is checked as a shape, not sanitised: it
  // must be one of ours, or the path is a traversal.
  if (!/^[0-9a-f]{16}$/.test(id)) {
    throw new ToolError("NOT_FOUND", `no such job: ${id}`);
  }
  return path.join(jobsRoot(), id);
}

function readIfPresent(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

function readMeta(dir: string): JobMeta {
  try {
    return JSON.parse(readIfPresent(path.join(dir, "meta.json")) || "{}") as JobMeta;
  } catch {
    return {};
  }
}

function readPgid(dir: string, meta: JobMeta): number | null {
  const raw = readIfPresent(path.join(dir, "pid")).trim();
  const parsed = Number.parseInt(raw, 10);
  if (Number.isInteger(parsed) && parsed > 0) return parsed;
  if (typeof meta.pid === "number" && Number.isInteger(meta.pid) && meta.pid > 0) return meta.pid;
  return null;
}

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "EPERM") return true;
  }
  try {
    process.kill(pgid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code === "EPERM";
  }
}

function prune(root: string): void {
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return;
  }
  const cutoff = Date.now() - MAX_AGE_MS;
  for (const entry of entries) {
    const dir = path.join(root, entry);
    try {
      // Only finished jobs are removed. A long build can outlive any age limit,
      // and deleting its directory would turn a running job into NOT_FOUND.
      if (!existsSync(path.join(dir, "status"))) continue;
      if (statSync(dir).mtimeMs < cutoff) rmSync(dir, { recursive: true, force: true });
    } catch {
      // A job that vanished between the listing and the stat needs no cleanup.
    }
  }
}

/** The log is the only thing worth returning, and only its tail is useful. */
function outputOf(dir: string): string {
  const file = path.join(dir, "out");
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return "";
  }
  try {
    // Seek to the tail rather than reading a multi-megabyte build log on every poll.
    const size = fstatSync(fd).size;
    if (size === 0) return "";
    const start = Math.max(0, size - TAIL_BYTES);
    const length = size - start;
    const buffer = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const read = readSync(fd, buffer, offset, length - offset, start + offset);
      if (read === 0) break;
      offset += read;
    }
    let slice = buffer.subarray(0, offset);
    // Starting mid-file can land inside a multi-byte UTF-8 sequence; skip leading
    // continuation bytes (10xxxxxx) so the first character is not U+FFFD.
    if (start > 0) {
      let skip = 0;
      while (skip < slice.length && skip < 3 && (slice[skip]! & 0xc0) === 0x80) skip += 1;
      if (skip > 0) slice = slice.subarray(skip);
    }
    return clip(stripAnsi(slice.toString("utf8")));
  } catch {
    return "";
  } finally {
    closeSync(fd);
  }
}

function snapshot(id: string, dir: string, started: number): JobState {
  const output = outputOf(dir);
  const status = readIfPresent(path.join(dir, "status"));
  if (status) {
    const parsed = JSON.parse(status) as { code: number; ms: number };
    return { id, running: false, code: parsed.code, output, ms: parsed.ms };
  }
  return { id, running: true, code: null, output, ms: Date.now() - started };
}

/**
 * Start a command in the background and return at once.
 *
 * The launcher is spawned through `setsid`, so it is in its own session: it is
 * not killed when the `code` worker that started it is terminated at the end of
 * the call, nor when the server exits. Verified against Bun 1.4 by terminating
 * the worker and checking the child is still alive.
 *
 * `timeout` and `raw` do not apply. A background job has no call to be capped by,
 * and `rtk` rewrites output that a caller is about to read in full.
 */
export function startBackground(
  command: string | string[],
  options: { cwd?: string; env?: Record<string, string> } = {},
): JobHandle {
  const argv = resolveArgv(command);
  // Validated before spawning, for the same reason `run` validates before it
  // wraps: the launcher takes a program as an argument, so it would hide the
  // real program from the check.
  validateArgv(argv);
  const env = mergeEnv(options.env);

  const cwd = confine(options.cwd ?? ".");
  if (!statSync(cwd).isDirectory()) {
    throw new ToolError("NOT_A_DIRECTORY", `cwd is not a directory: ${options.cwd ?? "."}`);
  }

  const root = jobsRoot();
  prune(root);
  const id = randomBytes(8).toString("hex");
  const dir = path.join(root, id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const started = Date.now();
  writeFileSync(
    path.join(dir, "meta.json"),
    JSON.stringify({ argv, cwd: relativeToRoot(cwd), started }),
    { mode: 0o600 },
  );

  const launcher = path.join(import.meta.dir, "job.ts");
  const proc = Bun.spawn({
    // The launcher inherits `cwd`, so the command runs where the caller asked
    // without the launcher needing to parse it.
    cmd: [...groupLeaderPrefix(), process.execPath, launcher, dir, ...argv],
    cwd,
    env,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });

  writeFileSync(
    path.join(dir, "meta.json"),
    JSON.stringify({ argv, cwd: relativeToRoot(cwd), started, pid: proc.pid }),
    { mode: 0o600 },
  );

  return { id, pid: proc.pid, running: true };
}

/**
 * List background jobs in this workspace, newest first.
 */
export function listJobs(): JobSummary[] {
  const root = jobsRoot();
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return [];
  }
  const items: Array<JobSummary & { started: number }> = [];
  for (const id of entries) {
    if (!/^[0-9a-f]{16}$/.test(id)) continue;
    const dir = path.join(root, id);
    const meta = readMeta(dir);
    const started = meta.started ?? 0;
    const status = readIfPresent(path.join(dir, "status"));
    if (status) {
      try {
        const parsed = JSON.parse(status) as { code: number; ms: number };
        items.push({
          id,
          running: false,
          code: parsed.code,
          cwd: meta.cwd ?? ".",
          argv: meta.argv ?? [],
          ms: parsed.ms,
          started,
        });
        continue;
      } catch {
        // Fall through to running state if status is mid-write.
      }
    }
    items.push({
      id,
      running: true,
      code: null,
      cwd: meta.cwd ?? ".",
      argv: meta.argv ?? [],
      ms: started ? Date.now() - started : 0,
      started,
    });
  }
  items.sort((a, b) => b.started - a.started);
  return items.map(({ started: _s, ...summary }) => summary);
}

/**
 * Stop a running background job (SIGTERM its process group, then SIGKILL if it
 * does not exit within a short grace window) and return its final state.
 */
export async function killJob(id: string): Promise<JobState> {
  const dir = jobDir(id);
  if (!existsSync(dir)) throw new ToolError("NOT_FOUND", `no such job: ${id}`);

  const meta = readMeta(dir);
  const started = meta.started ?? Date.now();
  const existing = snapshot(id, dir, started);
  if (!existing.running) return existing;

  const pgid = readPgid(dir, meta);
  const signalGroup = (signal: "SIGTERM" | "SIGKILL"): void => {
    if (pgid === null) return;
    try {
      process.kill(-pgid, signal);
    } catch {
      try {
        process.kill(pgid, signal);
      } catch {
        // Process already exited.
      }
    }
  };

  signalGroup("SIGTERM");
  const graceDeadline = Date.now() + 1_500;
  while (Date.now() < graceDeadline) {
    const current = snapshot(id, dir, started);
    if (!current.running) return current;
    if (pgid !== null && !groupAlive(pgid)) break;
    await Bun.sleep(50);
  }

  if (!existsSync(path.join(dir, "status"))) {
    signalGroup("SIGKILL");
    const killDeadline = Date.now() + 400;
    while (Date.now() < killDeadline) {
      if (existsSync(path.join(dir, "status"))) break;
      if (pgid !== null && !groupAlive(pgid)) break;
      await Bun.sleep(40);
    }
    if (!existsSync(path.join(dir, "status"))) {
      writeFileSync(
        path.join(dir, "status"),
        JSON.stringify({ code: 137, ms: Date.now() - started }),
        { mode: 0o600 },
      );
    }
  }

  return snapshot(id, dir, started);
}

/**
 * Wait up to `wait` seconds for a job to finish, then report its state.
 *
 * Waiting is a poll rather than a blocking wait because the job is a different
 * process tree, and its exit status is a file: there is nothing to await here.
 */
export async function readJob(
  id: string,
  waitSeconds?: number,
  capSeconds?: number,
  maxWaitSeconds: number = maxJobWait(),
): Promise<JobState> {
  const dir = jobDir(id);
  if (!existsSync(dir)) throw new ToolError("NOT_FOUND", `no such job: ${id}`);

  const meta = readMeta(dir);
  const started = meta.started ?? Date.now();

  const requested = Math.max(0, waitSeconds ?? Math.min(DEFAULT_WAIT, maxWaitSeconds));
  // Never wait past the end of the call or the per-poll ceiling: a client or
  // worker timeout loses the answer even though the background job is still fine.
  const ceiling = capSeconds === undefined ? requested : Math.max(0, capSeconds - 2);
  const deadline = Date.now() + Math.min(requested, ceiling, maxWaitSeconds) * 1000;

  for (;;) {
    const state = snapshot(id, dir, started);
    if (!state.running) return state;
    const left = deadline - Date.now();
    if (left <= 0) return state;
    await Bun.sleep(Math.min(250, left));
  }
}
