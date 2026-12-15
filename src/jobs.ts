import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { groupLeaderPrefix, mergeEnv, resolveArgv, stripAnsi, validateArgv } from "./command.ts";
import { ToolError, clip, confine, relative } from "./workspace.ts";

/**
 * Background jobs.
 *
 * The reason this exists is the client, not the server: a remote client caps a
 * tool call well below the time a build or a test suite needs (the browser
 * extension bridge stops at 30s), so a long command cannot be waited out inside
 * one call. It has to outlive the call, and then be polled.
 *
 * A job is a directory and nothing else: `out` (the log), `status` (written by
 * the launcher on exit), `meta.json` (what was asked). No table lives in this
 * process, so a job survives the `code` worker that started it and the server
 * that spawned the worker. Any later call, in any process, can read it.
 */
const JOBS_ROOT = path.join(tmpdir(), "tinyswe-mcp-jobs");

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
const DEFAULT_WAIT = 30;

export type JobHandle = { id: string; pid: number; running: true };

export type JobState = {
  id: string;
  running: boolean;
  /** null while the job runs, because a running process has no exit code yet. */
  code: number | null;
  output: string;
  ms: number;
};

function jobDir(id: string): string {
  // The id comes from the model, so it is checked as a shape, not sanitised: it
  // must be one of ours, or the path is a traversal.
  if (!/^[0-9a-f]{16}$/.test(id)) {
    throw new ToolError("NOT_FOUND", `no such job: ${id}`);
  }
  return path.join(JOBS_ROOT, id);
}

function readIfPresent(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

function prune(): void {
  let entries: string[];
  try {
    entries = readdirSync(JOBS_ROOT);
  } catch {
    return;
  }
  const cutoff = Date.now() - MAX_AGE_MS;
  for (const entry of entries) {
    const dir = path.join(JOBS_ROOT, entry);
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
  const text = readIfPresent(path.join(dir, "out"));
  // A build can write megabytes, and every poll would re-read all of it.
  const tail = text.length > 40_000 ? text.slice(-40_000) : text;
  return clip(stripAnsi(tail));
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

  mkdirSync(JOBS_ROOT, { recursive: true });
  prune();
  const id = randomBytes(8).toString("hex");
  const dir = path.join(JOBS_ROOT, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, "meta.json"),
    JSON.stringify({ argv, cwd: relative(cwd), started: Date.now() }),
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

  return { id, pid: proc.pid, running: true };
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
): Promise<JobState> {
  const dir = jobDir(id);
  if (!existsSync(dir)) throw new ToolError("NOT_FOUND", `no such job: ${id}`);

  const meta = JSON.parse(readIfPresent(path.join(dir, "meta.json")) || "{}") as {
    started?: number;
  };
  const started = meta.started ?? Date.now();

  const requested = Math.max(0, waitSeconds ?? DEFAULT_WAIT);
  // Never wait past the end of the call: the worker is killed there, and a killed
  // poll loses the answer even though the job is fine.
  const ceiling = capSeconds === undefined ? requested : Math.max(0, capSeconds - 2);
  const deadline = Date.now() + Math.min(requested, ceiling) * 1000;

  for (;;) {
    const state = snapshot(id, dir, started);
    if (!state.running) return state;
    const left = deadline - Date.now();
    if (left <= 0) return state;
    await Bun.sleep(Math.min(250, left));
  }
}
