/**
 * Sandbox worker. Runs caller-supplied JavaScript with the tool API in scope.
 *
 * This is a separate worker rather than the server's main thread for one reason:
 * a runaway loop can be terminated from the parent. It is NOT a security
 * boundary. Code here has the same filesystem and process access as `run`.
 */
import { configureAgentEnv, type AgentEnvSnapshot } from "./agents/registry.ts";
import { createApi } from "./api.ts";
import { configureEvents } from "./events.ts";
import { discoverInstructions } from "./instructions.ts";
import { ToolError, configureCwd, configureRoot } from "./workspace.ts";

const MAX_LOG_CHARS = 20_000;
/**
 * A single line is capped before the total is charged.
 *
 * Without this, one `console.log(hugeObject)` spends the whole budget on one
 * line and silently drops everything logged after it, which is exactly when the
 * later lines matter. Truncating the line keeps the rest visible.
 */
const MAX_LOG_LINE = 2_000;

type Outbound =
  | { ok: true; result: unknown; logs: string[]; agents: string[]; agentsPaths: string[] }
  | {
      ok: false;
      error: { code?: string; message: string; stack?: string };
      logs: string[];
      agents: string[];
      agentsPaths: string[];
    };

const logs: string[] = [];
let logChars = 0;

function record(args: unknown[]): void {
  if (logChars >= MAX_LOG_CHARS) return;
  const joined = args
    .map((arg) => {
      if (typeof arg === "string") return arg;
      try {
        return JSON.stringify(arg);
      } catch {
        return String(arg);
      }
    })
    .join(" ");
  const elided = joined.length - MAX_LOG_LINE;
  const line =
    elided > 0 ? `${joined.slice(0, MAX_LOG_LINE)}… [${elided} chars elided]` : joined;
  // The block is delimited by `</logs>`, so logged text containing that would
  // close it early and forge a second block. This is the same forgery class as
  // `<ref>`; the escape keeps the content readable and the delimiter unique.
  logChars += line.length;
  logs.push(line.replaceAll("</logs>", "<\\/logs>"));
}

// Capture console output so the caller sees it in the tool result instead of
// losing it to the worker's stderr.
for (const level of ["log", "info", "warn", "error", "debug"] as const) {
  console[level] = (...args: unknown[]) => {
    record(level === "log" ? args : [`[${level}]`, ...args]);
  };
}

/**
 * Find an unawaited Promise/thenable inside a return value.
 *
 * `AsyncFunction` awaits a top-level returned Promise, but a Promise nested
 * inside an object or array slips past and `JSON.stringify` turns it into `{}`
 * with `ok="true"`. Detecting it here turns a silent empty result into a clear
 * error naming the exact field.
 */
function findUnawaitedPromise(
  value: unknown,
  trail = "result",
  seen = new WeakSet<object>(),
): string | null {
  if (typeof value !== "object" || value === null) return null;
  if (value instanceof Promise || typeof (value as { then?: unknown }).then === "function") {
    // Avoid an unhandled rejection in the worker if the caller forgot to await a failing call.
    if (typeof (value as { then?: unknown }).then === "function") {
      Promise.resolve(value).catch(() => {});
    }
    return trail;
  }
  if (seen.has(value)) return null;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const found = findUnawaitedPromise(value[i], `${trail}[${i}]`, seen);
      if (found) return found;
    }
    return null;
  }
  for (const [key, item] of Object.entries(value)) {
    const found = findUnawaitedPromise(item, `${trail}.${key}`, seen);
    if (found) return found;
  }
  return null;
}

/** Make a return value safe to structured-clone; fall back to a string form. */
function safeValue(value: unknown): unknown {
  if (value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return String(value);
  }
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (...values: unknown[]) => Promise<unknown>;

type Inbound = {
  code: string;
  root: string;
  cwd?: string;
  budgetMs?: number;
  eventLog?: string;
  agentEnv?: AgentEnvSnapshot;
  maxJobWait?: number;
  inputs?: Record<string, string>;
  /** Instruction files already delivered this session, so none repeat. */
  knownInstructions?: string[];
};

/** Worker scope, typed locally so we do not need the DOM lib. */
const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<Inbound>) => void) | null;
  postMessage: (message: Outbound) => void;
};

scope.onmessage = async (event: MessageEvent<Inbound>) => {
  const code = event.data?.code ?? "";
  // A worker does not see env mutations from the parent, so the root arrives here.
  if (event.data?.root) configureRoot(event.data.root);
  // Same reason for the event log: it is passed explicitly rather than read from
  // the environment, so the worker cannot disagree with the parent about it.
  configureEvents(event.data?.eventLog);
  configureAgentEnv(event.data?.agentEnv);
  // Seconds left in the outer `code` budget, so `run` cannot outlive it.
  // One second is held back so the command is killed and reported as a run
  // timeout, rather than racing the worker kill and losing to a generic error.
  const deadline = Date.now() + (event.data?.budgetMs ?? 0);
  const remainingSeconds = () => Math.max(1, Math.ceil((deadline - Date.now()) / 1000) - 1);
  // Discovery state for this call. The parent owns what was already delivered,
  // so it arrives here and only the new files go back.
  const discovery = {
    known: new Set(event.data?.knownInstructions ?? []),
    blocks: new Map<string, string>(),
    paths: [] as string[],
  };
  try {
    if (event.data?.cwd !== undefined) {
      const resolvedCwd = configureCwd(event.data.cwd);
      try {
        const found = discoverInstructions(resolvedCwd, discovery.known);
        for (const file of found.paths) discovery.known.add(file);
        found.paths.forEach((file, index) => discovery.blocks.set(file, found.blocks[index]!));
        discovery.paths.push(...found.paths);
      } catch {
        // Discovery never fails the call.
      }
    }
    const api = createApi(remainingSeconds, discovery, event.data?.eventLog, event.data?.maxJobWait);
    // `run`, `job`, (when active) `agent`, and `inputs` are bound as bare globals.
    const inputs: Record<string, string> = event.data?.inputs ? { ...event.data.inputs } : {};
    const fn = new AsyncFunction("tools", "run", "job", "agent", "inputs", code);
    const result = await fn(api, api.run, api.job, api.agent, inputs);
    const unawaited = findUnawaitedPromise(result);
    if (unawaited) {
      throw new ToolError(
        "BAD_ARGUMENT",
        `unawaited Promise in return value at ${unawaited}. ` +
          "Foreground run(), job(), and agent.*() are async; use await or Promise.all(...).",
      );
    }
    scope.postMessage({
      ok: true,
      result: safeValue(result),
      logs,
      agents: [...discovery.blocks.values()],
      agentsPaths: discovery.paths,
    });
  } catch (error) {
    const err = error as { code?: string; message?: string; stack?: string };
    scope.postMessage({
      ok: false,
      error: { code: err?.code, message: err?.message ?? String(error), stack: err?.stack },
      logs,
      agents: [...discovery.blocks.values()],
      agentsPaths: discovery.paths,
    });
  }
};
