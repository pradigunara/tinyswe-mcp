import { closeSync, existsSync, lstatSync, mkdtempSync, openSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { ToolError, clip, confine, relative } from "./workspace.ts";

/** Read a positive whole number of seconds from the environment. */
function envSeconds(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

/**
 * Timeout defaults are configurable because a test suite is a normal thing to
 * run through `run`, and a hardcoded 120s would kill it with no way to adjust.
 *
 * `TINYSWE_MCP_TIMEOUT` is the default for both a `run` command and a whole
 * `code` call, so the two layers agree. When they disagreed, a `run` that asked
 * for 300s was still killed by a `code` call capped at 60s.
 */
export const DEFAULT_TIMEOUT = envSeconds("TINYSWE_MCP_TIMEOUT", 120);

/** A ceiling so a single call cannot hang the server indefinitely. */
export const MAX_TIMEOUT = Math.max(DEFAULT_TIMEOUT, envSeconds("TINYSWE_MCP_MAX_TIMEOUT", 600));

/**
 * Commands `rtk` has a filter for, by program name.
 *
 * Wrapping everything was the first attempt and it was wrong twice: a `run()`
 * of `echo` came back marked as filtered when nothing had been filtered, and
 * every call paid rtk's startup for no gain. `rtk` passes unknown commands
 * through untouched, so wrapping them only adds latency and a misleading flag.
 *
 * Derived from `rtk --help`, which lists the programs it proxies, and checked by
 * measurement on a real repository:
 *
 *   ls -la        1899 -> 570     wc -l *.ts      687 -> 189
 *   git status     509 -> 131     git log -n 20  3462 -> 1448
 *   git diff      2563 -> 2106
 *
 * `grep`, `rg`, and `bun` were measured as no-ops (4693 -> 4693, 43497 -> 42908)
 * and are left out. That is most of this project's own traffic, so expect the
 * saving to be limited to git and directory listings. Our own `grep` and
 * `listDir` tools are the better answer for searching anyway.
 */
const RTK_FILTERED_PROGRAMS = new Set([
  "git",
  "gh",
  "glab",
  "ls",
  "tree",
  "find",
  "wc",
  "diff",
  "docker",
  "kubectl",
  "oc",
  "psql",
  "aws",
  "pnpm",
  "dotnet",
  "deps",
  "wget",
  "json",
]);

/**
 * Whether to route this command's output through `rtk` (github.com/rtk-ai/rtk).
 *
 * Off by default, and deliberately not auto-detected. rtk rewrites the output of
 * the commands it knows into a summary, which is a real saving on a large `git
 * log` but changes what the model reads. A server that silently altered command
 * output because an unrelated binary happened to be on `PATH` would be a
 * surprise, so the operator opts in.
 */
export function rtkEnabled(): boolean {
  const raw = process.env.TINYSWE_MCP_RTK?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

/**
 * `rtk` on `PATH`, or null. Cached because the answer cannot change while the
 * process runs, and `Bun.which` walks `PATH` on every call.
 */
let rtkBinary: string | null | undefined;
function rtkPath(): string | null {
  if (rtkBinary === undefined) {
    try {
      rtkBinary = Bun.which("rtk");
    } catch {
      rtkBinary = null;
    }
  }
  return rtkBinary;
}

/**
 * Whether rtk will actually be used: enabled by the operator and installed.
 *
 * Both halves matter for what the model is told. `init` uses this to decide
 * whether to mention rtk at all, and a launch that set the flag on a machine
 * without rtk filters nothing, so mentioning it would be a false lead.
 */
export function rtkActive(): boolean {
  return rtkEnabled() && rtkPath() !== null;
}

/**
 * Whether this argv should be wrapped.
 *
 * The caller's argv is validated *before* wrapping, so the wrapper cannot be
 * used to smuggle a program past the checks: `rtk` is itself refused as argv[0]
 * from the model, and the inner command is what `validateArgv` inspected. That
 * ordering is the whole safety argument, so wrapping must never happen first.
 */
export function shouldWrapWithRtk(argv: string[]): boolean {
  if (!rtkActive()) return false;
  const program = path.basename(argv[0] ?? "");
  return RTK_FILTERED_PROGRAMS.has(program);
}

/**
 * Characters that mean "chain, redirect, expand, or glob". The command string is
 * tokenized and executed WITHOUT a shell, so these can never be interpreted.
 * Rejecting them up front turns a silent behavioural surprise into a clear error.
 */
const SHELL_OPERATORS = /[;&|<>$`()*?\n\r]/;

/**
 * Terminal colour and cursor sequences.
 *
 * A model cannot use colour, so an SGR sequence is pure noise in its context: a
 * coloured compiler log spends five characters per coloured token to convey
 * nothing. Non-TTY output usually has none, but tools that honour a forced
 * `--color=always` do, so the sequences are removed at the source.
 */
const ANSI =
  /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001b\\)|[@-Z\\-_=>])/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI, "");
}

/**
 * Programs refused as argv[0]. This is an exact name check, so it cannot be
 * obfuscated the way a regex over a command string could. Shells and interpreters
 * are included because running one would restore the chaining this design removes.
 */
const FORBIDDEN_PROGRAMS = new Map<string, string>([
  ["sudo", "privilege escalation"],
  ["doas", "privilege escalation"],
  ["su", "privilege escalation"],
  ["mkfs", "filesystem modification"],
  ["mke2fs", "filesystem modification"],
  ["fdisk", "partition modification"],
  ["parted", "partition modification"],
  ["wipefs", "partition modification"],
  ["shutdown", "system power state"],
  ["reboot", "system power state"],
  ["poweroff", "system power state"],
  ["halt", "system power state"],
  ["sh", "shell chaining"],
  ["bash", "shell chaining"],
  ["zsh", "shell chaining"],
  ["dash", "shell chaining"],
  ["ksh", "shell chaining"],
  ["fish", "shell chaining"],
  ["env", "shell chaining"],
  ["xargs", "shell chaining"],
  ["eval", "shell chaining"],
  ["exec", "shell chaining"],
  // Command wrappers. Each of these takes a program to run as its own argument,
  // so allowing one would put the real program past this check: `rtk bash -c ...`
  // ran a shell while `bash -c ...` was refused. The list is the wrapper class
  // rather than only the one that was found, because the next wrapper to be
  // installed would reopen the same hole.
  ["rtk", "command wrapper"],
  ["nohup", "command wrapper"],
  ["nice", "command wrapper"],
  ["ionice", "command wrapper"],
  ["stdbuf", "command wrapper"],
  ["timeout", "command wrapper"],
  ["setsid", "command wrapper"],
  ["chroot", "command wrapper"],
  ["script", "command wrapper"],
  ["watch", "command wrapper"],
  ["flock", "command wrapper"],
  ["parallel", "command wrapper"],
  ["unbuffer", "command wrapper"],
]);

export type RunResult = {
  code: number;
  output: string;
  timedOut: boolean;
  cwd: string;
  ms: number;
  argv: string[];
};

/**
 * Split a command string into argv, honouring single and double quotes.
 *
 * There is no expansion of any kind: `$VAR`, `~`, and `*` stay literal. Since the
 * command runs without a shell, that is the truthful behaviour rather than a
 * limitation to work around.
 *
 * Shell operators are rejected only when they are UNQUOTED. A quoted `|` is data:
 * no shell exists to interpret it, so it reaches the program as one character of
 * one argument. The check used to run on the raw string, which made `run` unable
 * to express `rg 'a|b'`, `find -name '*.ts'`, or any lookbehind — the very
 * commands this tool exists to run. Unquoted operators are still refused, since
 * that is the case where a caller expects a shell that is not there.
 */
export function tokenize(command: string): string[] {
  const argv: string[] = [];
  const operators = new Set<string>();
  let current = "";
  let quote: '"' | "'" | null = null;
  let hasToken = false;

  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;

    if (quote) {
      // Inside double quotes, honour \" and \\ so callers can pass embedded
      // quotes without breaking tokenization. Other \x sequences (such as \d in
      // regexes) stay literal; single quotes stay strictly literal like POSIX.
      if (quote === '"' && char === "\\") {
        const next = command[index + 1];
        if (next === '"' || next === "\\") {
          current += next;
          index += 1;
          continue;
        }
      }
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      hasToken = true;
      continue;
    }
    if (SHELL_OPERATORS.test(char)) {
      operators.add(char);
      continue;
    }
    if (/\s/.test(char)) {
      if (hasToken) {
        argv.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += char;
    hasToken = true;
  }

  if (quote) throw new ToolError("BAD_ARGUMENT", `unterminated ${quote} quote in command`);
  if (operators.size) {
    const found = [...operators].join(" ");
    throw new ToolError(
      "BAD_ARGUMENT",
      `shell operators are not supported outside quotes (found: ${found}). ` +
        "This tool runs one command with no shell, so chaining, redirection, expansion, and " +
        "globbing are unavailable. Use the code tool to compose calls, tools.glob for " +
        "globbing, and the cwd argument instead of cd. Quote the character to pass it " +
        "literally to the program.",
    );
  }
  if (hasToken) argv.push(current);
  if (!argv.length) throw new ToolError("BAD_ARGUMENT", "command is empty");
  return argv;
}

/**
 * Resolve either a command string (tokenized with no shell) or a pre-split argv
 * array (skipping tokenization and quoting completely).
 */
export function resolveArgv(command: string | string[]): string[] {
  if (typeof command === "string") return tokenize(command);
  if (!Array.isArray(command)) {
    throw new ToolError("BAD_ARGUMENT", "command must be a string or string[]");
  }
  if (!command.length) throw new ToolError("BAD_ARGUMENT", "command is empty");
  const argv: string[] = [];
  for (const part of command) {
    if (typeof part !== "string") {
      throw new ToolError("BAD_ARGUMENT", "command argv entries must be strings");
    }
    argv.push(part);
  }
  if (!argv[0]!.trim()) throw new ToolError("BAD_ARGUMENT", "command program is empty");
  return argv;
}

/**
 * Merge caller-supplied per-command environment overrides onto `process.env`.
 * Validates keys and values up front so a non-string or malformed key fails with
 * a typed `BAD_ARGUMENT` rather than a silent coercion.
 */
export function mergeEnv(
  overrides?: Record<string, string>,
): Record<string, string | undefined> {
  if (overrides === undefined) return process.env;
  if (typeof overrides !== "object" || overrides === null || Array.isArray(overrides)) {
    throw new ToolError("BAD_ARGUMENT", "env must be an object mapping variable names to strings");
  }
  const merged: Record<string, string | undefined> = { ...process.env };
  for (const [key, value] of Object.entries(overrides)) {
    if (!key || key.includes("=") || key.includes("\0")) {
      throw new ToolError("BAD_ARGUMENT", `invalid environment variable name: ${JSON.stringify(key)}`);
    }
    if (typeof value !== "string") {
      throw new ToolError("BAD_ARGUMENT", `env[${JSON.stringify(key)}] must be a string`);
    }
    merged[key] = value;
  }
  return merged;
}

export function validateArgv(argv: string[]): void {
  const program = path.basename(argv[0]!);
  const reason = FORBIDDEN_PROGRAMS.get(program);
  if (reason) {
    throw new ToolError("BLOCKED", `blocked (${reason}): ${program} may not be executed`);
  }
  if (program === "dd" && argv.some((arg) => arg.startsWith("of=/dev/"))) {
    throw new ToolError("BLOCKED", "blocked (raw disk write): dd of=/dev/...");
  }
  if (program === "find" && argv.includes("-exec")) {
    throw new ToolError("BLOCKED", "blocked (shell chaining): find -exec");
  }
}

/**
 * Clamp a requested timeout to the ceiling, and to `cap` when the caller has
 * less time available.
 *
 * `cap` exists because a `run` inside `code` shares the sandbox's budget. Asking
 * for 600s inside a call that has 20s left would just be killed by the worker,
 * so the effective timeout is the smaller of the two.
 */
export function clampTimeout(timeout: number | undefined, cap?: number): number {
  const value = Math.floor(timeout ?? DEFAULT_TIMEOUT);
  const ceiling = cap !== undefined && cap > 0 ? Math.min(MAX_TIMEOUT, Math.floor(cap)) : MAX_TIMEOUT;
  return Math.max(1, Math.min(value, ceiling));
}

/**
 * `setsid` puts the command in its own process group so a timeout can reap
 * children too. Background jobs rely on the same prefix for a second reason: a
 * new session survives the worker that started it.
 */
export function groupLeaderPrefix(): string[] {
  try {
    return statSync("/usr/bin/setsid").isFile() ? ["setsid"] : [];
  } catch {
    return [];
  }
}

/**
 * Preferred parent directory for foreground `run()` temp output files.
 *
 * Uses `$XDG_RUNTIME_DIR` when available and owned by the current user (a
 * per-user `0o700` tmpfs on Linux, avoiding unnecessary SSD writes), falling
 * back to `os.tmpdir()`.
 */
export function runTempBase(): string {
  const uid = process.getuid?.();
  const xdg = process.env.XDG_RUNTIME_DIR?.trim();
  if (xdg && existsSync(xdg)) {
    try {
      const st = lstatSync(xdg);
      if (st.isDirectory() && (uid === undefined || st.uid === uid)) {
        return xdg;
      }
    } catch {
      // Fall through to os.tmpdir().
    }
  }
  return tmpdir();
}

function createRunTempDir(): string {
  const base = runTempBase();
  try {
    return mkdtempSync(path.join(base, "tinyswe-mcp-"));
  } catch {
    if (base !== tmpdir()) {
      return mkdtempSync(path.join(tmpdir(), "tinyswe-mcp-"));
    }
    throw new ToolError("BAD_ARGUMENT", `cannot create temporary directory under ${base}`);
  }
}

/**
 * Execute an already-validated argv with no shell, in a directory the caller has
 * already checked.
 *
 * This is the low-level primitive. `runCommand` adds tokenizing and workspace
 * confinement on top; skill scripts call it directly because they live outside
 * the workspace root and do their own containment check.
 *
 * Safety properties:
 *  - No shell, so arguments cannot be re-interpreted. `;`, `$(...)`, and quoting
 *    tricks have no meaning here.
 *  - stdin is closed, so a command cannot consume the JSON-RPC pipe.
 *  - Output goes to a temp file, so a backgrounded child holding a pipe open
 *    cannot stall the read.
 *  - A timeout kills the whole process group, leaving no orphans.
 */
export async function execArgv(
  argv: string[],
  options: {
    cwd: string;
    timeout?: number;
    cwdLabel?: string;
    cap?: number;
    /**
     * Spawn through `rtk`, which summarises the output of the commands it has a
     * filter for. Only the spawn changes: `argv` is reported back unchanged, so
     * the result always names the command the caller asked for.
     */
    rtk?: boolean;
    /** Extra environment variables merged onto `process.env` for this command only. */
    env?: Record<string, string>;
    /** Text fed to the child's stdin instead of closing it. */
    input?: string;
  },
): Promise<RunResult> {
  const timeoutMs = clampTimeout(options.timeout, options.cap) * 1000;
  const dir = createRunTempDir();
  const outFile = path.join(dir, "out");
  const fd = openSync(outFile, "w");
  const started = Date.now();
  const label = options.cwdLabel ?? options.cwd;
  const rtk = options.rtk === true;
  // The model's argv is reported back either way; only the spawn differs, so a
  // filtered result still names the command that was asked for.
  const spawnArgv = rtk ? ["rtk", ...argv] : argv;

  let timedOut = false;
  try {
    let proc: ReturnType<typeof Bun.spawn>;
    try {
      proc = Bun.spawn({
        cmd: [...groupLeaderPrefix(), ...spawnArgv],
        cwd: options.cwd,
        env: mergeEnv(options.env),
        stdin: options.input !== undefined ? new TextEncoder().encode(options.input) : "ignore",
        stdout: fd,
        stderr: fd,
      });
    } catch (error) {
      const message = (error as { message?: string }).message ?? String(error);
      return {
        code: 127,
        output: `failed to execute ${spawnArgv[0]}: ${message}`,
        timedOut: false,
        cwd: label,
        ms: Date.now() - started,
        argv,
      };
    }

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-proc.pid, "SIGKILL");
      } catch {
        proc.kill("SIGKILL");
      }
    }, timeoutMs);

    let code: number;
    try {
      code = await proc.exited;
    } finally {
      clearTimeout(timer);
    }

    return {
      code,
      output: stripAnsi(readFileSync(outFile, "utf8")),
      timedOut,
      cwd: label,
      ms: Date.now() - started,
      argv,
    };
  } finally {
    closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Run a single command from the model, confined to the workspace root.
 *
 * `argv[0]` is checked by exact name rather than by regex, which is possible
 * because no shell is involved.
 */
export async function runCommand(
  command: string | string[],
  options: {
    cwd?: string;
    timeout?: number;
    cap?: number;
    raw?: boolean;
    env?: Record<string, string>;
    input?: string;
  } = {},
): Promise<RunResult> {
  if (options.input !== undefined && typeof options.input !== "string") {
    throw new ToolError("BAD_ARGUMENT", "input must be a string");
  }
  const argv = resolveArgv(command);
  // Validate before wrapping, never after: the wrapper takes a program as an
  // argument, so a wrapped argv would hide the real program from this check.
  validateArgv(argv);
  // Validate env up front before spawning or creating temp dirs.
  mergeEnv(options.env);

  const cwd = confine(options.cwd ?? ".");
  if (!statSync(cwd).isDirectory()) {
    throw new ToolError("NOT_A_DIRECTORY", `cwd is not a directory: ${options.cwd ?? "."}`);
  }

  return execArgv(argv, {
    cwd,
    timeout: options.timeout,
    cwdLabel: relative(cwd),
    cap: options.cap,
    // Skip rtk when feeding stdin so the filter wrapper cannot swallow or alter input.
    rtk: !options.raw && options.input === undefined && shouldWrapWithRtk(argv),
    env: options.env,
    input: options.input,
  });
}

export function formatRun(result: RunResult): string {
  // No rtk note here: this formats skill script runs, which execute a script
  // directly and are never wrapped. A `code` call returns the RunResult itself,
  // and API_DOC explains the `raw` escape.
  const header =
    `exit_code=${result.code} cwd=${result.cwd} ms=${result.ms}` +
    (result.timedOut
      ? " note=timed out, process group killed. Raise it with run(..., {timeout}) plus the code " +
        "tool's timeout, or set TINYSWE_MCP_TIMEOUT"
      : "");
  const body = result.output.trim() ? clip(result.output.replace(/\n+$/, "")) : "(no output)";
  return `${header}\n${body}`;
}
