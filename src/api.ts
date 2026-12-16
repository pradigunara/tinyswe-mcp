import path from "node:path";

import { agentStatus, killAgent, listAgents, startAgent, waitAgent } from "./agents.ts";
import type { AgentRunOptions } from "./agents/types.ts";
import { DEFAULT_TIMEOUT, MAX_TIMEOUT, runCommand } from "./command.ts";
import { emit } from "./events.ts";
import { discoverInstructions } from "./instructions.ts";
import { DEFAULT_WAIT, killJob, listJobs, maxJobWait, readJob, startBackground } from "./jobs.ts";
import { editFile, glob, grep, listDir, readFile, writeFile, type EditHunk, type GrepOptions } from "./tools.ts";
import { confine, relativeToRoot, workspaceCwd, workspaceRoot } from "./workspace.ts";

/** Keep one event line short; the UI truncates further to fit its column. */
function short(text: string, max = 90): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** The failure kind, which is what a UI needs and all it has room for. */
function errorCode(error: unknown): string {
  const code = (error as { code?: string } | undefined)?.code;
  return code ?? "error";
}

/**
 * A result count, or nothing at all when the shape is not what was expected.
 *
 * `glob` and `grep` returned bare arrays when this switch was written, and the
 * summary read `.length` off them. Both became `{paths, ...}` and
 * `{matches, ...}` so they could report truncation, and `.length` on an object
 * is `undefined` rather than an error: the `try` around this switch never fired,
 * and every activity line read "undefined paths" for two releases.
 *
 * So the count is read from the field, and a missing field returns an empty
 * string. A blank column is a visible gap; "undefined" is a bug the viewer has
 * to interpret.
 */
function count(value: unknown, noun: string, truncated: unknown): string {
  if (!Array.isArray(value)) return "";
  // `500+` says the cap was hit, which is the one thing a caller must know
  // before trusting a count as the total.
  return `${value.length}${truncated === true ? "+" : ""} ${noun}`;
}

/**
 * A compact outcome per tool, sized for one screen line.
 *
 * Generic `JSON.stringify` length would be uniform but meaningless: "1.2k" says
 * nothing about whether a read succeeded. These say what happened in a few
 * characters, which is the whole point of the view.
 */
function summarise(tool: string, value: unknown): string {
  try {
    const record = value as Record<string, unknown>;
    switch (tool) {
      case "readFile":
        return `${(record.content as string).length} ch`;
      case "writeFile":
        return `+${record.bytes} b`;
      case "editFile": {
        const replaced = record.replaced as number;
        return `${replaced} edit${replaced === 1 ? "" : "s"}`;
      }
      case "listDir":
        return `${(record.entries as unknown[]).length} entries`;
      case "glob":
        return count(record.paths, "paths", record.truncated);
      case "grep":
        if (Array.isArray(record.paths)) return count(record.paths, "files", record.truncated);
        return count(record.matches, "hits", record.truncated);
      case "run":
        // A background start has no exit code yet. Reading `code` anyway would
        // print "exit undefined", which is the bug that hid in this switch for
        // two releases.
        if (record.running === true) return "started";
        return record.timedOut ? `exit ${record.code} timeout` : `exit ${record.code}`;
      case "job":
        if (Array.isArray(value)) return `${value.length} job${value.length === 1 ? "" : "s"}`;
        return record.running === true ? "running" : `exit ${record.code}`;
      case "agent.list":
        return Array.isArray(value) ? `${value.length} run${value.length === 1 ? "" : "s"}` : "";
      case "agent.run":
      case "agent.wait":
      case "agent.kill": {
        const turns = typeof record.turns === "number" ? record.turns : 0;
        if (record.running === true) return turns > 0 ? `${turns}t running` : "running";
        if (record.ok === true) return turns > 0 ? `done (${turns}t)` : "done";
        return `exit ${record.code ?? "?"}`;
      }
      default:
        return "";
    }
  } catch {
    return "";
  }
}

/**
 * Discovered instruction files, accumulated for one `code` call.
 *
 * The worker is fresh on every call, so what was already delivered lives in the
 * parent and arrives here as `known`; whatever this call finds is returned and
 * the parent merges it. Without that split, the same AGENTS.md would be pasted
 * into every result.
 */
export type Discovery = {
  known: Set<string>;
  /**
   * Rendered blocks, keyed by absolute path.
   *
   * Keyed rather than appended so a later call can withdraw one. When the agent
   * reads an AGENTS.md itself, the block found by an earlier `listDir` in the
   * same call would otherwise repeat the same text in one result.
   */
  blocks: Map<string, string>;
  paths: string[];
};

/**
 * Time one tool call and emit it for the supervising UI.
 *
 * The tools are a mix of sync and async, so both shapes are handled here rather
 * than at seven call sites. A rejection is reported and rethrown untouched, so
 * sandbox code still sees the original error with its `code`.
 *
 * `dir` is the directory the call touches, if it has one. Discovery hangs here
 * because this is the single choke point every tool already passes through, so
 * no tool can be added without also reporting where it worked.
 */
function timed<R>(
  tool: string,
  target: string,
  run: () => R,
  discovery?: Discovery,
  dir?: string,
): R {
  if (discovery && dir !== undefined) {
    // Never let discovery break the tool it is describing.
    try {
      const found = discoverInstructions(dir, discovery.known);
      for (const file of found.paths) discovery.known.add(file);
      found.paths.forEach((file, index) => discovery.blocks.set(file, found.blocks[index]!));
      discovery.paths.push(...found.paths);
    } catch {
      // A missing or unreadable instruction file is not a tool failure.
    }
  }

  const started = Date.now();
  const label = short(target);
  const report = (ok: boolean, detail: string): void =>
    emit({ t: "op", tool, target: label, ms: Date.now() - started, ok, detail });

  try {
    const value = run();
    if (value instanceof Promise) {
      return value.then(
        (settled: unknown) => {
          report(true, summarise(tool, settled));
          return settled;
        },
        (error: unknown) => {
          report(false, errorCode(error));
          throw error;
        },
      ) as R;
    }
    report(true, summarise(tool, value));
    return value;
  } catch (error) {
    report(false, errorCode(error));
    throw error;
  }
}

/**
 * The API available inside the `code` sandbox.
 *
 * Tool failures throw an Error with a `code` property, so sandbox code can catch
 * and branch on the failure kind instead of pattern-matching prose.
 *
 * `remainingSeconds` reports the time left in the outer `code` budget, so `run`
 * clamps to it. Without that, `run(cmd, { timeout: 600 })` inside a call with
 * 20s left would be killed by the worker with no explanation.
 *
 * Each call is wrapped by `timed` so a viewer can show what the agent did inside
 * a `code` call, which is invisible from outside: the gateway sees one MCP call
 * and no detail. The wrapper is a single choke point, so no tool can be added
 * without being reported.
 */
export function createApi(
  remainingSeconds?: () => number,
  discovery?: Discovery,
  eventLog?: string,
  maxJobWaitSeconds?: number,
) {
  const run = (
    command: string | string[],
    options: {
      cwd?: string;
      timeout?: number;
      raw?: boolean;
      background?: boolean;
      env?: Record<string, string>;
      input?: string;
    } = {},
  ) => {
    if (options.background === true) return startBackground(command, { cwd: options.cwd, env: options.env });
    return runCommand(command, {
      cwd: options.cwd,
      timeout: options.timeout,
      raw: options.raw,
      cap: remainingSeconds?.(),
      env: options.env,
      input: options.input,
    });
  };

  /** The directory a path argument lives in, resolved, or undefined. */
  const dirOf = (input: string): string | undefined => {
    try {
      return path.dirname(confine(input));
    } catch {
      return undefined;
    }
  };
  /** A directory argument, resolved, or undefined. */
  const asDir = (input: string | undefined): string | undefined => {
    try {
      return confine(input ?? ".");
    } catch {
      return undefined;
    }
  };

  /**
   * `readFile` of an AGENTS.md returns a pointer, not the text.
   *
   * Instructions have one canonical channel: the `<agents>` block. Sending them
   * through `readFile` as well gave the model the same file twice in one result.
   * Measured on a 19 KB file: a 33.5 KB result, 99% of it that one file repeated,
   * because a `listDir` in the same call had already queued the block.
   *
   * So an explicit read forces the block and hands back `$agents::<path>`, which
   * follows the `$ref::@@1` convention already used for lifted text. The read
   * still validates the path and reports the size, and it re-delivers a file that
   * an earlier call already sent, because an explicit read is a request for the
   * current content: the agent may have just edited it.
   */
  const readFileTool = (
    input: string,
    options: { offset?: number; limit?: number; numbered?: boolean } = {},
  ) => {
    let explicit: string | undefined;
    try {
      const resolved = confine(input);
      if (path.basename(resolved) === "AGENTS.md") explicit = resolved;
    } catch {
      // Confinement failure is the tool's error to report, not this check's.
    }
    if (explicit === undefined) {
      return timed("readFile", input, () => readFile(input, options), discovery, dirOf(input));
    }
    if (discovery) {
      discovery.known.delete(explicit);
      discovery.blocks.delete(explicit);
    }
    const file = timed("readFile", input, () => readFile(input, options), discovery, dirOf(input));
    const label = path.relative(workspaceRoot(), explicit) || "AGENTS.md";
    return { ...file, content: `$agents::${label}` };
  };

  /** A write or edit changes the file, so a later discovery must send it again. */
  const forgetIfInstruction = (input: string): void => {
    if (!discovery) return;
    try {
      const resolved = confine(input);
      if (path.basename(resolved) !== "AGENTS.md") return;
      discovery.known.delete(resolved);
      discovery.blocks.delete(resolved);
    } catch {
      // Nothing to forget for a path that does not resolve.
    }
  };

  return {
    root: workspaceRoot(),
    cwd: relativeToRoot(workspaceCwd()),
    readFile: readFileTool,
    writeFile: (input: string, content: string) => {
      forgetIfInstruction(input);
      return timed("writeFile", input, () => writeFile(input, content), discovery, dirOf(input));
    },
    editFile: (
      input: string,
      oldOrEdits: string | EditHunk | EditHunk[],
      newString?: string,
      options: { replaceAll?: boolean } = {},
    ) => {
      forgetIfInstruction(input);
      return timed(
        "editFile",
        input,
        () =>
          typeof oldOrEdits === "string"
            ? editFile(input, oldOrEdits, newString as string, options)
            : editFile(input, oldOrEdits),
        discovery,
        dirOf(input),
      );
    },
    listDir: (input = ".") =>
      timed("listDir", input, () => listDir(input), discovery, asDir(input)),
    glob: (pattern: string, options: { path?: string } = {}) =>
      timed("glob", pattern, () => glob(pattern, options), discovery, asDir(options.path)),
    grep: (pattern: string, options: GrepOptions = {}) =>
      timed("grep", pattern, () => grep(pattern, options), discovery, asDir(options.path)),
    // `run` deliberately does not discover. It is a shell command, and the path
    // it touches is only knowable from its arguments; guessing there would fire
    // on every `git status`. File tools know the directory, so they carry it.
    run: (
      command: string | string[],
      options: {
        cwd?: string;
        timeout?: number;
        raw?: boolean;
        background?: boolean;
        env?: Record<string, string>;
        input?: string;
      } = {},
    ) => timed("run", Array.isArray(command) ? command.join(" ") : command, () => run(command, options)),
    job: (id?: string, options: { wait?: number; kill?: boolean } = {}) => {
      if (id === undefined) return timed("job", "list", async () => listJobs());
      if (options.kill === true) return timed("job", `kill ${id}`, () => killJob(id));
      return timed("job", id, () => readJob(id, options.wait, remainingSeconds?.(), maxJobWaitSeconds));
    },
    ...(agentStatus().active
      ? {
          agent: {
            run: (prompt: string, options: AgentRunOptions = {}) =>
              timed("agent.run", prompt, () =>
                startAgent(prompt, options, remainingSeconds?.(), eventLog),
              ),
            wait: (id: string, options: { wait?: number } = {}) =>
              timed("agent.wait", id, () => waitAgent(id, options.wait, remainingSeconds?.())),
            kill: (id: string) => timed("agent.kill", id, () => killAgent(id)),
            list: () => timed("agent.list", "list", async () => listAgents()),
          },
        }
      : {}),
  };
}

export type SandboxApi = ReturnType<typeof createApi>;

/**
 * Human and model readable description of the sandbox API.
 *
 * This lives next to the implementation so the two cannot drift: the `code`
 * tool's description is built from this string.
 *
 * Kept terse because this text is resent on every request. The worked examples
 * went first: each showed how to replace a rejected shell idiom, and the
 * `BAD_ARGUMENT` error already names that replacement at the moment it is needed,
 * which is cheaper and better timed.
 *
 * It is a TypeScript declaration rather than prose because the prose could not
 * stay true. Two shipped bugs came from a model guessing a shape: `matches[].file`
 * when every other tool said `path`, and a summary reading `.length` off a result
 * that had become an object. The declaration states every shape once, and a wrong
 * guess is now visible before the call rather than as `undefined` after it.
 *
 * Comments are reserved for what a type cannot say: that `run` has no shell, that
 * `grep` is smart-case, that `glob` is top level only, and that a leading `!`
 * excludes. `ToolError` is an interface, not a class, because the sandbox has no
 * `ToolError` binding: a declared class would let `e instanceof ToolError` type
 * check and then throw at runtime.
 */
function agentDoc(defaultWait: number, noPoll: boolean): string {
  const pollRule = noPoll
    ? "\n   *  If run() returns running:true, do NOT call wait() in a loop; report the run id and progress and let the user ask to check."
    : "";
  return `
  /** Local coding agent (runs detached so it outlives one call).
   *  run() and wait() poll up to \`wait\` seconds (default ${defaultWait}, clamped to this call) before returning.${pollRule}
   *  Pass \`session\` or \`fork\` with a prior sessionId to continue or branch; omit model/thinking for host defaults.
   *  mode:"read" restricts the agent to read-only tools. */
  agent: {
    run(prompt: string, o?: {
      cwd?: string; mode?: "edit" | "read"; session?: string; fork?: string;
      model?: string; thinking?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
      wait?: number; timeout?: number; systemPrompt?: string;
    }): Promise<AgentState>;
    wait(id: string, o?: { wait?: number }): Promise<AgentState>;
    kill(id: string): Promise<AgentState>;
    list(): Promise<{ id: string; running: boolean; ok: boolean | null; sessionId: string | null; cwd: string; backend: string; turns: number; prompt: string; ms: number }[]>;
  };`;
}

const AGENT_STATE_DOC = `
interface AgentState {
  id: string; running: boolean; ok: boolean | null; code: number | null; sessionId: string | null;
  cwd: string; backend: string; model?: string; turns: number;
  activeTool: { tool: string; target: string; elapsedMs: number } | null;
  recentTools: { tool: string; target: string; ok: boolean; ms?: number }[];
  filesTouched: string[]; text: string;
  usage?: { input: number; output: number; cacheRead: number; cost: number };
  error?: string; ms: number;
}`;

export function buildApiDoc(includeAgent?: boolean): string {
  const status = agentStatus();
  const withAgent = includeAgent ?? status.active;
  const globalsLine = withAgent
    ? "Paths are relative to `cwd` (default: workspace root). `run`, `job`, `agent`, and `inputs` are also bare globals."
    : "Paths are relative to `cwd` (default: workspace root). `run`, `job`, and `inputs` are also bare globals.";
  const jobWaitCap = maxJobWait();
  const defaultJobWait = Math.min(DEFAULT_WAIT, jobWaitCap);
  const jobCapNote = Number.isFinite(jobWaitCap) ? `, max ${jobWaitCap}s/call` : "";

  return `${globalsLine}

/** Thrown, not constructible in the sandbox. */
interface ToolError extends Error {
  code: "ESCAPES_ROOT" | "NOT_FOUND" | "NOT_A_FILE" | "NOT_A_DIRECTORY" | "IS_BINARY"
      | "AMBIGUOUS_MATCH" | "NO_MATCH" | "BLOCKED" | "TIMEOUT" | "BAD_ARGUMENT";
}${withAgent ? `\n${AGENT_STATE_DOC}` : ""}

declare const tools: {
  /** UTF-8; offset/limit are 1-based lines. Unnumbered by default; set numbered:true for line numbers. */
  readFile(path: string, o?: { offset?: number; limit?: number; numbered?: boolean }):
    { path: string; startLine: number; content: string; totalLines: number };
  listDir(path?: string):
    { path: string; entries: { name: string; type: "dir" | "file"; size?: number }[]; truncated: boolean };
  /** Use \`inputs\` or String.raw for content with backslashes, backticks, or \${. */
  writeFile(path: string, content: string): { path: string; bytes: number };
  /** Single edit, { old, new } object, or atomic multi-edit array (validates all hunks before
   *  writing once). Use \`inputs\` or String.raw for snippets with backslashes, backticks, or \${. */
  editFile(path: string, old: string, new: string, o?: { replaceAll?: boolean }):
    { path: string; replaced: number; startLine: number; endLine: number };
  editFile(path: string, edits: { old: string; new: string; replaceAll?: boolean } | { old: string; new: string; replaceAll?: boolean }[]):
    { path: string; replaced: number; startLine: number; endLine: number };
  /** Standard glob: "*a*" is top level only, "**/*a*" is recursive. hint appears when the
   *  result is empty but a recursive pattern would match. all:true searches ignored files. */
  glob(pattern: string, o?: { path?: string; all?: boolean }):
    { paths: string[]; truncated: boolean; ignored: boolean; hint?: string };
  /** Smart case: all-lowercase matches any case, any uppercase is exact; ignoreCase forces it.
   *  glob follows rg -g (e.g. "*.ts", "!*.lock"). Skips lockfiles by default unless all:true or
   *  an include glob/file path is given. context (0-10) adds before/after arrays; maxPerFile caps
   *  hits per file; maxMatches caps total hits (default/max 500); filesOnly:true returns paths only. */
  grep(pattern: string, o?: { path?: string; glob?: string | string[]; ignoreCase?: boolean; fixed?: boolean; all?: boolean; context?: number; maxPerFile?: number; maxMatches?: number }):
    { matches: { path: string; line: number; text: string; before?: string[]; after?: string[] }[]; truncated: boolean; ignored: boolean };
  grep(pattern: string, o: { filesOnly: true; path?: string; glob?: string | string[]; ignoreCase?: boolean; fixed?: boolean; all?: boolean; maxMatches?: number }):
    { paths: string[]; truncated: boolean; ignored: boolean };
  /** One command, no shell: no pipes, chaining, redirection, or globbing. Pass string[] to
   *  skip quoting. Use cwd (not cd), env for per-command vars, input for stdin.
   *  timeout is seconds, capped by the time left in this call. */
  run(command: string | string[], o?: { cwd?: string; timeout?: number; raw?: boolean; env?: Record<string, string>; input?: string }):
    Promise<{ code: number; output: string; timedOut: boolean; cwd: string; ms: number; argv: string[] }>;
  /** background:true starts it in its own session and returns at once, outliving this call. */
  run(command: string | string[], o: { background: true; cwd?: string; env?: Record<string, string> }):
    { id: string; pid: number; running: true };
  /** Lists workspace background jobs (newest first) when called with no arguments. */
  job(): Promise<{ id: string; running: boolean; code: number | null; cwd: string; argv: string[]; ms: number }[]>;
  /** Waits up to \`wait\` seconds (default ${defaultJobWait}${jobCapNote}, never past this call), or stops the job with kill:true.
   *  While it runs, code is null and output is what it has written so far. */
  job(id: string, o?: { wait?: number; kill?: boolean }):
    Promise<{ id: string; running: boolean; code: number | null; output: string; ms: number }>;${withAgent ? agentDoc(status.defaultWait, status.noPoll) : ""}
};

truncated: partial result. ignored: .gitignore was applied.
Long work: the client caps a call, so a build or server must outlive one.
run(cmd, {background:true}), then job(id, {wait:${defaultJobWait}}); a later call with the same id keeps
waiting. Never ask the user to check a process.`;
}

export const API_DOC = buildApiDoc();
