import { snapshotAgentEnv } from "./agents/registry.ts";
import { DEFAULT_TIMEOUT, MAX_TIMEOUT } from "./command.ts";
import { maxJobWait } from "./jobs.ts";
import { renderResult } from "./serialize.ts";
import { DEFAULT_CLIP_LIMIT, ToolError, workspaceRoot } from "./workspace.ts";

/**
 * The `code` timeout is the outer envelope for everything the call does, so it
 * shares its default and ceiling with `run`. When the two disagreed, a `run`
 * asking for 300s was still killed by a `code` call capped at 60s.
 */
export const DEFAULT_CODE_TIMEOUT = DEFAULT_TIMEOUT;
export const MAX_CODE_TIMEOUT = MAX_TIMEOUT;

export type CodeResult = {
  ok: boolean;
  result?: unknown;
  logs: string[];
  error?: { code?: string; message: string; stack?: string };
  timedOut: boolean;
  ms: number;
  /** Instruction files discovered during this call, already rendered. */
  agents: string[];
};

/**
 * Instruction files already delivered in this session.
 *
 * Each `code` call gets a fresh worker, so this cannot live in the worker: it
 * would forget everything between calls and paste the same AGENTS.md into every
 * result. Module state in the server process is the right lifetime, which is one
 * session, since the process is one MCP connection.
 */
const deliveredInstructions = new Set<string>();

/** Mark files as delivered without showing them again. */
export function rememberInstructions(paths: string[]): void {
  for (const file of paths) deliveredInstructions.add(file);
}

/**
 * Reset delivered instruction tracking for a new session (called by `init`),
 * keeping only the files `init` just delivered.
 *
 * A long-lived MCP server (e.g. behind a remote gateway) serves multiple chats
 * over one process lifetime; without resetting on `init`, nested AGENTS.md files
 * delivered in an earlier chat would be silently skipped in later sessions.
 */
export function resetInstructions(paths: string[] = []): void {
  deliveredInstructions.clear();
  rememberInstructions(paths);
}

/** What the worker sends back: a CodeResult plus the paths it just discovered. */
type WorkerResult = Omit<CodeResult, "timedOut" | "ms"> & { agentsPaths?: string[] };

function clampTimeout(timeout: number | undefined): number {
  const value = Math.floor(timeout ?? DEFAULT_CODE_TIMEOUT);
  return Math.max(1, Math.min(value, MAX_CODE_TIMEOUT));
}

/**
 * Run caller-supplied JavaScript in a fresh worker and return its result.
 *
 * Each call gets a new worker, so no state leaks between calls. The timeout is
 * enforced by terminating the worker, which interrupts even a tight synchronous
 * loop (verified against Bun 1.4).
 */
export async function runCode(
  code: string,
  timeoutSeconds?: number,
  inputs?: Record<string, string>,
  cwd?: string,
): Promise<CodeResult> {
  if (!code.trim()) throw new ToolError("BAD_ARGUMENT", "code is empty");

  const timeoutMs = clampTimeout(timeoutSeconds) * 1000;
  const started = Date.now();
  const worker = new Worker(new URL("./sandbox-worker.ts", import.meta.url).href);

  return await new Promise<CodeResult>((resolve) => {
    let settled = false;

    const finish = (result: CodeResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({
        ok: false,
        logs: [],
        agents: [],
        error: {
          code: "TIMEOUT",
          message:
            `code timed out after ${timeoutMs / 1000}s. Raise it with the code tool's timeout ` +
            "argument, or set TINYSWE_MCP_TIMEOUT (and TINYSWE_MCP_MAX_TIMEOUT if it exceeds the " +
            "cap). Work that needs longer than one call must be started with " +
            "run(cmd, {background: true}) and then polled with job(id)",
        },
        timedOut: true,
        ms: Date.now() - started,
      });
    }, timeoutMs);

    worker.onmessage = (event: MessageEvent<WorkerResult>) => {
      // Merge what this call found so the next call does not repeat it.
      for (const file of event.data.agentsPaths ?? []) deliveredInstructions.add(file);
      finish({
        ...event.data,
        agents: event.data.agents ?? [],
        timedOut: false,
        ms: Date.now() - started,
      });
    };

    worker.onerror = (event: ErrorEvent) => {
      finish({
        ok: false,
        logs: [],
        agents: [],
        error: { message: event.message || "worker crashed" },
        timedOut: false,
        ms: Date.now() - started,
      });
    };

    // The budget lets `run` clamp to the time actually left, so an inner timeout
    // can never be larger than the outer one. The event log is passed the same
    // way, since a worker does not observe the parent's environment. The
    // already-delivered instruction files go the same route, for the same reason.
    worker.postMessage({
      code,
      root: workspaceRoot(),
      cwd,
      budgetMs: timeoutMs,
      eventLog: process.env.TINYSWE_MCP_EVENT_LOG?.trim() || process.env.TINYSWE_EVENT_LOG?.trim() || undefined,
      agentEnv: snapshotAgentEnv(),
      maxJobWait: maxJobWait(),
      inputs,
      knownInstructions: [...deliveredInstructions],
    });
  });
}

/**
 * Extract the 1-based line number inside the caller's `code` snippet from a
 * Bun `AsyncFunction` stack frame (which adds 2 wrapper header lines).
 */
function extractCodeLine(stack: string | undefined): number | null {
  if (!stack) return null;
  const match = stack.match(/at (?:async )?\S+ \(file:\/\/[^\n)]*sandbox-worker\.ts:(\d+):\d+\)/);
  if (!match) return null;
  const line = Number.parseInt(match[1]!, 10) - 2;
  return Number.isInteger(line) && line >= 1 ? line : null;
}

export function formatCodeResult(result: CodeResult): string {
  const parts: string[] = [];

  if (result.logs.length) {
    // XML like every other block in the result. A `--- logs ---` header was a
    // Markdown-ism in an otherwise tag-delimited format, and it could also be
    // forged by logged text; a closing tag cannot.
    parts.push(`<logs>\n${result.logs.join("\n")}\n</logs>`);
  }
  // `ok` and `ms` ride on the frame's opening tag, so the result needs no header
  // line of its own.
  const meta = { ok: result.ok, ms: result.ms, timedOut: result.timedOut };

  if (result.ok) {
    parts.push(renderResult(result.result, meta, { maxChars: DEFAULT_CLIP_LIMIT }).text);
  } else if (result.error) {
    const codeLine = extractCodeLine(result.error.stack);
    const loc = codeLine !== null ? ` (code:${codeLine})` : "";
    const code = result.error.code ? `${result.error.code}${loc}: ` : "";
    const stack = result.error.stack && !result.error.code
      ? `\n${result.error.stack.split("\n").slice(1, 4).join("\n")}`
      : "";
    parts.push(renderResult(`${code}${result.error.message}${stack}`, meta, { maxChars: DEFAULT_CLIP_LIMIT }).text);
  }

  // Instruction files come last, after the frame and its `<ref>` blocks. The
  // frame and refs are one unit the reader decodes together, so nothing is
  // inserted between them. The blocks describe what applies to the *next* call,
  // so reading them after this call's result is the right order.
  //
  // No prose header above them. A line saying what these blocks are is one the
  // model can repeat back, and it did: the sentence appeared in tool-call text
  // and in answers. The blocks are self-describing, since each carries its path.
  if (result.agents.length) {
    parts.push(...result.agents);
  }

  return parts.join("\n");
}
