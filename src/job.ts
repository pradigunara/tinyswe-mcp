/**
 * Launcher for a background job.
 *
 *   bun job.ts <jobDir> <command...>
 *
 * It exists for one reason: nothing inside a `code` call can wait for a long
 * command, because the worker that call runs in is terminated when the call ends.
 * This process is started with `setsid`, in its own session, so it outlives both
 * the worker and the server, and it writes the exit status to a file. That file
 * is the job's whole state, which is why any later call can read it.
 */
import { closeSync, openSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const [dir, ...argv] = process.argv.slice(2);
if (!dir || !argv.length) {
  process.exit(2);
}

const meta = JSON.parse(readFileSync(path.join(dir, "meta.json"), "utf8")) as {
  started?: number;
};
const started = meta.started ?? Date.now();
const outFile = path.join(dir, "out");
const statusFile = path.join(dir, "status");
// Record this launcher's PID (the process group leader under setsid) so
// `job(id, { kill: true })` can signal the exact process group.
writeFileSync(path.join(dir, "pid"), String(process.pid));

const fd = openSync(outFile, "a");
let child: ReturnType<typeof Bun.spawn> | null = null;
let killed = false;

// Catch SIGTERM when the process group is signalled so we stay alive long enough
// to reap the child and write `status`.
process.on("SIGTERM", () => {
  killed = true;
  try {
    child?.kill("SIGTERM");
  } catch {
    // Child may already have exited from the group signal.
  }
});

try {
  child = Bun.spawn({
    cmd: argv,
    stdin: "ignore",
    stdout: fd,
    stderr: fd,
  });
  const exitCode = await child.exited;
  const code = exitCode === 0 && killed ? 143 : exitCode;
  writeFileSync(statusFile, JSON.stringify({ code, ms: Date.now() - started }));
} catch (error) {
  // A missing program must be readable as a result, not as a job that never
  // finishes: `run` reports the same case as exit 127.
  const message = (error as { message?: string }).message ?? String(error);
  writeFileSync(outFile, `failed to execute ${argv[0]}: ${message}\n`);
  writeFileSync(statusFile, JSON.stringify({ code: 127, ms: Date.now() - started }));
} finally {
  closeSync(fd);
}
