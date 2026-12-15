/**
 * Detached launcher for a delegated coding-agent run.
 *
 *   bun agent-runner.ts <runDir>
 *
 * Started through `setsid` so the coding agent outlives the ephemeral `code`
 * sandbox worker (and any client-imposed per-call timeout). Continuously drains
 * the backend's JSONL stdout stream, maintains an atomic `state.json` snapshot
 * for polling callers, and forwards per-tool progress events to the supervising
 * UI's event log.
 */
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { getBackend } from "./agents/registry.ts";
import type { AgentRequest, StoredAgentState } from "./agents/types.ts";
import { stripAnsi } from "./command.ts";
import { configureEvents, emit } from "./events.ts";
import { clip } from "./workspace.ts";

const MAX_RECENT_TOOLS = 15;
const MAX_FILES_TOUCHED = 50;
const MAX_ERROR_CHARS = 1_200;

const [dir] = process.argv.slice(2);
if (!dir) {
  process.exit(2);
}

const requestFile = path.join(dir, "request.json");
const stateFile = path.join(dir, "state.json");
const tmpStateFile = path.join(dir, "state.json.tmp");
const stderrFile = path.join(dir, "stderr.log");
const pidFile = path.join(dir, "pid");

writeFileSync(pidFile, String(process.pid), { mode: 0o600 });

const req = JSON.parse(readFileSync(requestFile, "utf8")) as AgentRequest;
configureEvents(req.eventLog);

const state: StoredAgentState = {
  id: req.id,
  running: true,
  ok: null,
  code: null,
  sessionId: req.session ?? null,
  cwd: req.relCwd,
  backend: req.backend,
  model: req.model,
  turns: 0,
  activeTool: null,
  recentTools: [],
  filesTouched: [],
  text: "",
  started: req.started,
  ms: 0,
};

const filesSet = new Set<string>();
const inFlight = new Map<string, { tool: string; target: string; startedAt: number }>();

function flushState(): void {
  state.ms = Math.max(0, Date.now() - req.started);
  try {
    writeFileSync(tmpStateFile, JSON.stringify(state), { mode: 0o600 });
    renameSync(tmpStateFile, stateFile);
  } catch {
    // Best-effort snapshot; next update or final flush will retry.
  }
}

function normalizeTouchedFile(rawPath: string): string {
  const abs = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(req.cwd, rawPath);
  const root = req.workspaceRoot;
  if (abs === root) return ".";
  if (abs.startsWith(root + path.sep)) return path.relative(root, abs);
  return rawPath;
}

function readStderrTail(): string {
  if (!existsSync(stderrFile)) return "";
  try {
    const raw = stripAnsi(readFileSync(stderrFile, "utf8")).trim();
    if (!raw) return "";
    return raw.length <= MAX_ERROR_CHARS ? raw : raw.slice(-MAX_ERROR_CHARS);
  } catch {
    return "";
  }
}

function buildChildEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("TINYSWE_MCP_") || key === "TINYSWE_EVENT_LOG") {
      delete env[key];
    }
  }
  env.TINYSWE_AGENT_DEPTH = String(req.depth + 1);
  return env;
}

flushState();

const backend = getBackend(req.backend);
if (!backend) {
  state.running = false;
  state.ok = false;
  state.code = 127;
  state.error = `unknown agent backend: ${req.backend}`;
  flushState();
  process.exit(1);
}

const invocation = backend.buildInvocation(req);
const parser = backend.createParser();
const stderrFd = openSync(stderrFile, "w", 0o600);

let child: ReturnType<typeof Bun.spawn> | null = null;
let killed = false;
let timedOut = false;
let lastAssistantError: string | undefined;
let settledAborted = false;

function terminateChild(): void {
  try {
    child?.kill("SIGTERM");
  } catch {
    // Child may already have exited.
  }
  const escalate = setTimeout(() => {
    try {
      child?.kill("SIGKILL");
    } catch {
      // Child already exited.
    }
  }, 1_500);
  escalate.unref?.();
}

process.on("SIGTERM", () => {
  killed = true;
  terminateChild();
});

process.on("SIGINT", () => {
  killed = true;
  terminateChild();
});

const timeoutTimer = setTimeout(() => {
  timedOut = true;
  terminateChild();
}, req.timeoutSeconds * 1_000);

function handleLine(line: string): void {
  const ev = parser.feedLine(line);
  if (!ev) return;

  switch (ev.kind) {
    case "session":
      state.sessionId = ev.sessionId;
      flushState();
      break;

    case "turn_start":
      state.turns += 1;
      flushState();
      break;

    case "turn_end":
      flushState();
      break;

    case "tool_start": {
      const startedAt = Date.now();
      const key = ev.callId || `${ev.tool}-${startedAt}`;
      inFlight.set(key, { tool: ev.tool, target: ev.target, startedAt });
      state.activeTool = { tool: ev.tool, target: ev.target, startedAt };
      if (ev.fileTouched && filesSet.size < MAX_FILES_TOUCHED) {
        const normalized = normalizeTouchedFile(ev.fileTouched);
        if (!filesSet.has(normalized)) {
          filesSet.add(normalized);
          state.filesTouched.push(normalized);
        }
      }
      flushState();
      break;
    }

    case "tool_end": {
      let entry = ev.callId ? inFlight.get(ev.callId) : undefined;
      if (entry && ev.callId) {
        inFlight.delete(ev.callId);
      } else {
        for (const [k, v] of inFlight) {
          if (v.tool === ev.tool) {
            entry = v;
            inFlight.delete(k);
            break;
          }
        }
      }
      const target = entry?.target ?? "";
      const ms = ev.ms ?? (entry ? Math.max(0, Date.now() - entry.startedAt) : undefined);

      state.recentTools.push({
        tool: ev.tool,
        target,
        ok: ev.ok,
        ...(ms !== undefined ? { ms } : {}),
      });
      if (state.recentTools.length > MAX_RECENT_TOOLS) {
        state.recentTools.splice(0, state.recentTools.length - MAX_RECENT_TOOLS);
      }

      // Surface any still-running tool, or clear activeTool when idle.
      let latest: { tool: string; target: string; startedAt: number } | null = null;
      for (const v of inFlight.values()) latest = v;
      state.activeTool = latest;

      emit({
        t: "agent_op",
        backend: req.backend,
        runId: req.id,
        tool: ev.tool,
        target,
        ms: ms ?? 0,
        ok: ev.ok,
        detail: ev.ok ? "ok" : "error",
      });
      flushState();
      break;
    }

    case "assistant_message": {
      if (ev.model) state.model = ev.model;
      if (ev.text) {
        state.text = clip(stripAnsi(ev.text));
      }
      if (ev.usage) {
        const prev = state.usage ?? { input: 0, output: 0, cacheRead: 0, cost: 0 };
        state.usage = {
          input: prev.input + ev.usage.input,
          output: prev.output + ev.usage.output,
          cacheRead: prev.cacheRead + ev.usage.cacheRead,
          cost: Number((prev.cost + ev.usage.cost).toFixed(6)),
        };
      }
      if (ev.errorMessage) {
        lastAssistantError = ev.errorMessage;
      } else if (ev.stopReason === "error") {
        lastAssistantError = "assistant turn ended with error";
      }
      flushState();
      break;
    }

    case "settled":
      settledAborted = ev.aborted;
      flushState();
      break;
  }
}

try {
  child = Bun.spawn({
    cmd: invocation.argv,
    cwd: req.cwd,
    env: buildChildEnv(),
    stdin: invocation.stdin !== undefined ? new Response(invocation.stdin) : "ignore",
    stdout: "pipe",
    stderr: stderrFd,
  });

  // Drain stdout continuously using LF-only splitting (per pi's JSONL framing spec).
  const stdout = child.stdout;
  if (stdout && typeof stdout !== "number") {
    const reader = stdout.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl = buffer.indexOf("\n");
      while (nl !== -1) {
        let line = buffer.slice(0, nl);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        handleLine(line);
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf("\n");
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      const line = buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
      handleLine(line);
    }
  }

  const exitCode = await child.exited;
  clearTimeout(timeoutTimer);

  let code = exitCode;
  if (timedOut) {
    code = 124;
  } else if (killed && exitCode === 0) {
    code = 143;
  }

  state.running = false;
  state.activeTool = null;
  state.code = code;

  if (timedOut) {
    state.ok = false;
    state.error = `agent timed out after ${req.timeoutSeconds}s`;
  } else if (killed) {
    state.ok = false;
    state.error = "killed by caller";
  } else if (settledAborted) {
    state.ok = false;
    state.error = lastAssistantError ?? "agent run was aborted";
  } else if (code !== 0 || lastAssistantError) {
    state.ok = false;
    state.error = lastAssistantError ?? (readStderrTail() || `agent exited with code ${code}`);
  } else {
    state.ok = true;
  }

  flushState();
} catch (error) {
  clearTimeout(timeoutTimer);
  const message = (error as { message?: string }).message ?? String(error);
  state.running = false;
  state.activeTool = null;
  state.code = 127;
  state.ok = false;
  state.error = `failed to execute ${req.binary}: ${message}`;
  flushState();
} finally {
  closeSync(stderrFd);
}
