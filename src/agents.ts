/**
 * Workspace-scoped coding-agent delegation manager.
 *
 * Mirrors `jobs.ts`: every delegated agent run executes inside a detached
 * `setsid` supervisor (`agent-runner.ts`) so it outlives the ephemeral `code`
 * sandbox worker and any per-call client timeout. Fast tasks finish inside
 * `agent.run()`'s initial wait window; longer tasks return `running: true`
 * cleanly and are polled with `agent.wait(id)` or stopped with `agent.kill(id)`.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  MAX_AGENT_TIMEOUT,
  currentAgentEnv,
  resolveAgentStatus,
  type AgentStatus,
} from "./agents/registry.ts";
import {
  AGENT_THINKING_LEVELS,
  type AgentMode,
  type AgentRequest,
  type AgentRunOptions,
  type AgentState,
  type AgentSummary,
  type AgentThinking,
  type StoredAgentState,
} from "./agents/types.ts";
import { groupLeaderPrefix } from "./command.ts";
import { ToolError, confine, relativeToRoot, workspaceRoot } from "./workspace.ts";

const MAX_AGE_MS = 12 * 60 * 60 * 1000;
const SESSION_ID_RE = /^[A-Za-z0-9._-]+$/;
const RUN_ID_RE = /^[0-9a-f]{16}$/;

function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory()) {
    throw new ToolError("NOT_A_DIRECTORY", `agent directory is not a real directory: ${dir}`);
  }
  const uid = process.getuid?.();
  if (uid !== undefined && stat.uid !== uid) {
    throw new ToolError("BLOCKED", `agent directory is not owned by current user: ${dir}`);
  }
  chmodSync(dir, 0o700);
}

/** Private, per-user, per-workspace store for delegated agent runs and sessions. */
export function agentsRoot(): { runs: string; sessions: string } {
  const uid = process.getuid?.() ?? 0;
  const xdg = process.env.XDG_RUNTIME_DIR?.trim();
  let parent: string;
  if (xdg && existsSync(xdg)) {
    try {
      const st = lstatSync(xdg);
      parent =
        st.isDirectory() && st.uid === uid
          ? path.join(xdg, "tinyswe-mcp-agents")
          : path.join(tmpdir(), `tinyswe-mcp-agents-${uid}`);
    } catch {
      parent = path.join(tmpdir(), `tinyswe-mcp-agents-${uid}`);
    }
  } else {
    parent = path.join(tmpdir(), `tinyswe-mcp-agents-${uid}`);
  }
  ensurePrivateDir(parent);
  const scope = createHash("sha256").update(workspaceRoot()).digest("hex").slice(0, 12);
  const scoped = path.join(parent, scope);
  ensurePrivateDir(scoped);
  const runs = path.join(scoped, "runs");
  const sessions = path.join(scoped, "sessions");
  ensurePrivateDir(runs);
  ensurePrivateDir(sessions);
  return { runs, sessions };
}

export function agentStatus(): AgentStatus {
  return resolveAgentStatus(currentAgentEnv());
}

function runDir(id: string): string {
  if (!RUN_ID_RE.test(id)) {
    throw new ToolError("NOT_FOUND", `no such agent run: ${id}`);
  }
  return path.join(agentsRoot().runs, id);
}

function readIfPresent(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

function readStoredState(dir: string): StoredAgentState | null {
  const raw = readIfPresent(path.join(dir, "state.json"));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as StoredAgentState;
  } catch {
    return null;
  }
}

function readRequest(dir: string): AgentRequest | null {
  const raw = readIfPresent(path.join(dir, "request.json"));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as AgentRequest;
  } catch {
    return null;
  }
}

function readPgid(dir: string): number | null {
  const raw = readIfPresent(path.join(dir, "pid")).trim();
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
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

function pruneRuns(runsDir: string): void {
  let entries: string[];
  try {
    entries = readdirSync(runsDir);
  } catch {
    return;
  }
  const cutoff = Date.now() - MAX_AGE_MS;
  for (const entry of entries) {
    const dir = path.join(runsDir, entry);
    try {
      const st = readStoredState(dir);
      // Only remove completed runs so a long-running agent is never evicted.
      if (!st || st.running) continue;
      if (statSync(dir).mtimeMs < cutoff) rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore vanished entries.
    }
  }
}

function toPublicState(stored: StoredAgentState): AgentState {
  const now = Date.now();
  const { started, activeTool, ...rest } = stored;
  return {
    ...rest,
    activeTool: activeTool
      ? {
          tool: activeTool.tool,
          target: activeTool.target,
          elapsedMs: Math.max(0, now - activeTool.startedAt),
        }
      : null,
    ms: stored.running ? Math.max(0, now - started) : stored.ms,
  };
}

function validateSessionRef(label: string, value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new ToolError("BAD_ARGUMENT", `${label} must be a non-empty session ID string`);
  }
  const cleaned = value.trim();
  if (cleaned.includes("..") || !SESSION_ID_RE.test(cleaned)) {
    throw new ToolError(
      "BAD_ARGUMENT",
      `${label} must be a session ID (letters, digits, '.', '_', '-'), not a path: ${cleaned}`,
    );
  }
  return cleaned;
}

function validateMode(raw: unknown): AgentMode {
  if (raw === undefined) return "edit";
  if (raw === "edit" || raw === "read") return raw;
  throw new ToolError("BAD_ARGUMENT", `mode must be "edit" or "read", got ${JSON.stringify(raw)}`);
}

function validateThinking(raw: unknown): AgentThinking | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === "string" && (AGENT_THINKING_LEVELS as readonly string[]).includes(raw)) {
    return raw as AgentThinking;
  }
  throw new ToolError(
    "BAD_ARGUMENT",
    `thinking must be one of ${AGENT_THINKING_LEVELS.join(", ")}, got ${JSON.stringify(raw)}`,
  );
}

function shortPrompt(prompt: string, max = 90): string {
  const single = prompt.replace(/\s+/g, " ").trim();
  return single.length <= max ? single : `${single.slice(0, max - 1)}…`;
}

/**
 * Start a delegated coding-agent run, wait up to `wait` seconds (default 30,
 * clamped to the remaining `code` budget), and return its current or final state.
 */
export async function startAgent(
  prompt: string,
  options: AgentRunOptions = {},
  capSeconds?: number,
  eventLog?: string,
): Promise<AgentState> {
  if (typeof prompt !== "string" || !prompt.trim()) {
    throw new ToolError("BAD_ARGUMENT", "prompt must be a non-empty string");
  }
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new ToolError("BAD_ARGUMENT", "options must be an object");
  }

  const status = agentStatus();
  if (status.depth >= 1) {
    throw new ToolError("BLOCKED", "nested agent delegation is blocked (TINYSWE_AGENT_DEPTH >= 1)");
  }
  if (!status.active || !status.backend || !status.binary) {
    throw new ToolError("BLOCKED", `coding agent is unavailable: ${status.reason ?? "disabled"}`);
  }

  const cwd = confine(options.cwd ?? ".");
  if (!statSync(cwd).isDirectory()) {
    throw new ToolError("NOT_A_DIRECTORY", `cwd is not a directory: ${options.cwd ?? "."}`);
  }

  const requestedMode = validateMode(options.mode);
  // Operator-enforced read-only ceiling always wins over caller's mode request.
  const mode: AgentMode = status.forcedMode === "read" ? "read" : requestedMode;

  if (options.session !== undefined && options.fork !== undefined) {
    throw new ToolError("BAD_ARGUMENT", "pass either session or fork, not both");
  }
  const session =
    options.session !== undefined ? validateSessionRef("session", options.session) : undefined;
  const fork = options.fork !== undefined ? validateSessionRef("fork", options.fork) : undefined;

  if (options.model !== undefined && (typeof options.model !== "string" || !options.model.trim())) {
    throw new ToolError("BAD_ARGUMENT", "model must be a non-empty string");
  }
  const model = options.model?.trim() || status.defaultModel;

  const thinking = validateThinking(options.thinking) ?? status.defaultThinking;

  if (options.systemPrompt !== undefined && typeof options.systemPrompt !== "string") {
    throw new ToolError("BAD_ARGUMENT", "systemPrompt must be a string");
  }

  if (options.wait !== undefined && (typeof options.wait !== "number" || !Number.isFinite(options.wait) || options.wait < 0)) {
    throw new ToolError("BAD_ARGUMENT", "wait must be a non-negative number of seconds");
  }
  const waitSeconds = options.wait ?? status.defaultWait;

  if (options.timeout !== undefined && (typeof options.timeout !== "number" || !Number.isFinite(options.timeout) || options.timeout <= 0)) {
    throw new ToolError("BAD_ARGUMENT", "timeout must be a positive number of seconds");
  }
  const timeoutSeconds = Math.max(
    1,
    Math.min(Math.floor(options.timeout ?? status.defaultTimeout), MAX_AGENT_TIMEOUT),
  );

  const roots = agentsRoot();
  pruneRuns(roots.runs);

  const id = randomBytes(8).toString("hex");
  const dir = path.join(roots.runs, id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  const started = Date.now();
  const relCwd = relativeToRoot(cwd);

  const request: AgentRequest = {
    id,
    backend: status.backend,
    binary: status.binary,
    prompt,
    cwd,
    relCwd,
    workspaceRoot: workspaceRoot(),
    sessionDir: roots.sessions,
    mode,
    ...(session ? { session } : {}),
    ...(fork ? { fork } : {}),
    ...(model ? { model } : {}),
    ...(thinking ? { thinking } : {}),
    ...(options.systemPrompt ? { systemPrompt: options.systemPrompt } : {}),
    timeoutSeconds,
    started,
    ...(eventLog ? { eventLog } : {}),
    depth: status.depth,
  };

  const initialState: StoredAgentState = {
    id,
    running: true,
    ok: null,
    code: null,
    sessionId: session ?? null,
    cwd: relCwd,
    backend: status.backend,
    ...(model ? { model } : {}),
    turns: 0,
    activeTool: null,
    recentTools: [],
    filesTouched: [],
    text: "",
    started,
    ms: 0,
  };

  writeFileSync(path.join(dir, "request.json"), JSON.stringify(request), { mode: 0o600 });
  writeFileSync(path.join(dir, "state.json"), JSON.stringify(initialState), { mode: 0o600 });

  const runner = path.join(import.meta.dir, "agent-runner.ts");
  const env: Record<string, string | undefined> = { ...process.env };
  const snapshotEnv = currentAgentEnv();
  if (snapshotEnv.PATH !== undefined) env.PATH = snapshotEnv.PATH;

  const proc = Bun.spawn({
    cmd: [...groupLeaderPrefix(), process.execPath, runner, dir],
    cwd,
    env,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  writeFileSync(path.join(dir, "pid"), String(proc.pid), { mode: 0o600 });

  return await waitAgent(id, waitSeconds, capSeconds);
}

/**
 * Poll a delegated agent run until it finishes or `wait` seconds elapse
 * (clamped below the outer `code` call deadline).
 */
export async function waitAgent(
  id: string,
  waitSeconds?: number,
  capSeconds?: number,
): Promise<AgentState> {
  const dir = runDir(id);
  if (!existsSync(dir)) {
    throw new ToolError("NOT_FOUND", `no such agent run: ${id}`);
  }

  if (waitSeconds !== undefined && (typeof waitSeconds !== "number" || !Number.isFinite(waitSeconds) || waitSeconds < 0)) {
    throw new ToolError("BAD_ARGUMENT", "wait must be a non-negative number of seconds");
  }
  const requested = Math.max(0, waitSeconds ?? agentStatus().defaultWait);
  const ceiling = capSeconds === undefined ? requested : Math.max(0, capSeconds - 2);
  const deadline = Date.now() + Math.min(requested, ceiling) * 1_000;

  for (;;) {
    const stored = readStoredState(dir);
    if (stored) {
      if (!stored.running) return toPublicState(stored);

      // Guard against an unexpectedly dead runner so polling cannot hang forever.
      if (Date.now() - stored.started > 1_000) {
        const pgid = readPgid(dir);
        if (pgid !== null && !groupAlive(pgid)) {
          // Re-read once in case the final state.json landed just before exit.
          const latest = readStoredState(dir);
          if (latest && !latest.running) return toPublicState(latest);
          const crashed: StoredAgentState = {
            ...(latest ?? stored),
            running: false,
            activeTool: null,
            ok: false,
            code: 1,
            error: "agent runner exited unexpectedly",
            ms: Math.max(0, Date.now() - stored.started),
          };
          writeFileSync(path.join(dir, "state.json"), JSON.stringify(crashed), { mode: 0o600 });
          return toPublicState(crashed);
        }
      }

      const left = deadline - Date.now();
      if (left <= 0) return toPublicState(stored);
    } else if (Date.now() >= deadline) {
      throw new ToolError("NOT_FOUND", `agent run state unavailable: ${id}`);
    }

    await Bun.sleep(Math.min(200, Math.max(10, deadline - Date.now())));
  }
}

/**
 * Stop a running delegated agent (SIGTERM its process group, escalating to
 * SIGKILL after a brief grace period) and return its final state.
 */
export async function killAgent(id: string): Promise<AgentState> {
  const dir = runDir(id);
  if (!existsSync(dir)) {
    throw new ToolError("NOT_FOUND", `no such agent run: ${id}`);
  }

  const initial = readStoredState(dir);
  if (initial && !initial.running) return toPublicState(initial);

  const pgid = readPgid(dir);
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
    const current = readStoredState(dir);
    if (current && !current.running) return toPublicState(current);
    if (pgid !== null && !groupAlive(pgid)) break;
    await Bun.sleep(50);
  }

  const afterGrace = readStoredState(dir);
  if (afterGrace && !afterGrace.running) return toPublicState(afterGrace);

  signalGroup("SIGKILL");
  const killDeadline = Date.now() + 400;
  while (Date.now() < killDeadline) {
    const current = readStoredState(dir);
    if (current && !current.running) return toPublicState(current);
    if (pgid !== null && !groupAlive(pgid)) break;
    await Bun.sleep(40);
  }

  const latest = readStoredState(dir) ?? initial;
  const started = latest?.started ?? Date.now();
  const finalized: StoredAgentState = {
    id,
    running: false,
    ok: false,
    code: 137,
    sessionId: latest?.sessionId ?? null,
    cwd: latest?.cwd ?? ".",
    backend: latest?.backend ?? "pi",
    ...(latest?.model ? { model: latest.model } : {}),
    turns: latest?.turns ?? 0,
    activeTool: null,
    recentTools: latest?.recentTools ?? [],
    filesTouched: latest?.filesTouched ?? [],
    text: latest?.text ?? "",
    ...(latest?.usage ? { usage: latest.usage } : {}),
    error: "killed by caller",
    started,
    ms: Math.max(0, Date.now() - started),
  };
  writeFileSync(path.join(dir, "state.json"), JSON.stringify(finalized), { mode: 0o600 });
  return toPublicState(finalized);
}

/** List delegated agent runs in this workspace, newest first. */
export function listAgents(): AgentSummary[] {
  const { runs } = agentsRoot();
  let entries: string[];
  try {
    entries = readdirSync(runs);
  } catch {
    return [];
  }

  const items: Array<AgentSummary & { started: number }> = [];
  for (const id of entries) {
    if (!RUN_ID_RE.test(id)) continue;
    const dir = path.join(runs, id);
    const stored = readStoredState(dir);
    const req = readRequest(dir);
    if (!stored && !req) continue;
    const started = stored?.started ?? req?.started ?? 0;
    items.push({
      id,
      running: stored?.running ?? false,
      ok: stored?.ok ?? null,
      sessionId: stored?.sessionId ?? req?.session ?? null,
      cwd: stored?.cwd ?? req?.relCwd ?? ".",
      backend: stored?.backend ?? req?.backend ?? "pi",
      turns: stored?.turns ?? 0,
      prompt: req ? shortPrompt(req.prompt) : "",
      ms: stored ? (stored.running ? Math.max(0, Date.now() - started) : stored.ms) : 0,
      started,
    });
  }

  items.sort((a, b) => b.started - a.started);
  return items.map(({ started: _s, ...summary }) => summary);
}
