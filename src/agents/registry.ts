/**
 * Backend registry and environment configuration for coding-agent delegation.
 *
 * Default-on: when `TINYSWE_MCP_AGENT` is unset and a supported backend (`pi`)
 * is available on `PATH`, the `agent` API is exposed inside `code`. Setting
 * `TINYSWE_MCP_AGENT=off` (or `none` / `0` / `false`) disables it explicitly.
 */
import { piBackend } from "./pi.ts";
import {
  AGENT_THINKING_LEVELS,
  type AgentBackend,
  type AgentMode,
  type AgentThinking,
} from "./types.ts";

const BACKENDS = new Map<string, AgentBackend>([[piBackend.name, piBackend]]);
const DEFAULT_BACKEND_NAME = "pi";

export const DEFAULT_AGENT_WAIT = 120;
export const DEFAULT_AGENT_TIMEOUT = 600;
export const MAX_AGENT_TIMEOUT = 3600;

export type AgentEnvSnapshot = {
  TINYSWE_MCP_AGENT?: string;
  TINYSWE_MCP_AGENT_MODEL?: string;
  TINYSWE_MCP_AGENT_THINKING?: string;
  TINYSWE_MCP_AGENT_MODE?: string;
  TINYSWE_MCP_AGENT_WAIT?: string;
  TINYSWE_MCP_AGENT_TIMEOUT?: string;
  TINYSWE_MCP_AGENT_NO_POLL?: string;
  TINYSWE_AGENT_DEPTH?: string;
  PATH?: string;
};

export function snapshotAgentEnv(env: NodeJS.ProcessEnv = process.env): AgentEnvSnapshot {
  return {
    TINYSWE_MCP_AGENT: env.TINYSWE_MCP_AGENT,
    TINYSWE_MCP_AGENT_MODEL: env.TINYSWE_MCP_AGENT_MODEL,
    TINYSWE_MCP_AGENT_THINKING: env.TINYSWE_MCP_AGENT_THINKING,
    TINYSWE_MCP_AGENT_MODE: env.TINYSWE_MCP_AGENT_MODE,
    TINYSWE_MCP_AGENT_WAIT: env.TINYSWE_MCP_AGENT_WAIT,
    TINYSWE_MCP_AGENT_TIMEOUT: env.TINYSWE_MCP_AGENT_TIMEOUT,
    TINYSWE_MCP_AGENT_NO_POLL: env.TINYSWE_MCP_AGENT_NO_POLL,
    TINYSWE_AGENT_DEPTH: env.TINYSWE_AGENT_DEPTH,
    PATH: env.PATH,
  };
}

let configuredEnv: AgentEnvSnapshot | null = null;

/** Used by sandbox-worker.ts so worker sees parent env overrides and test mutations. */
export function configureAgentEnv(env: AgentEnvSnapshot | undefined): void {
  configuredEnv = env ?? null;
}

export function currentAgentEnv(): AgentEnvSnapshot {
  return configuredEnv ?? snapshotAgentEnv(process.env);
}

export function getBackend(name: string): AgentBackend | null {
  return BACKENDS.get(name.trim().toLowerCase()) ?? null;
}

export function listBackendNames(): string[] {
  return [...BACKENDS.keys()];
}

function parseTimeout(raw: string | undefined): number {
  if (!raw?.trim()) return DEFAULT_AGENT_TIMEOUT;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_AGENT_TIMEOUT;
  return Math.max(1, Math.min(Math.floor(parsed), MAX_AGENT_TIMEOUT));
}

function parseWait(raw: string | undefined): number {
  if (!raw?.trim()) return DEFAULT_AGENT_WAIT;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_AGENT_WAIT;
  return Math.min(Math.floor(parsed), MAX_AGENT_TIMEOUT);
}

function parseThinking(raw: string | undefined): AgentThinking | undefined {
  const cleaned = raw?.trim().toLowerCase();
  if (!cleaned) return undefined;
  return (AGENT_THINKING_LEVELS as readonly string[]).includes(cleaned)
    ? (cleaned as AgentThinking)
    : undefined;
}

function parseForcedMode(raw: string | undefined): AgentMode | undefined {
  const cleaned = raw?.trim().toLowerCase();
  if (cleaned === "read") return "read";
  return undefined;
}

function parseFlag(raw: string | undefined): boolean {
  const cleaned = raw?.trim().toLowerCase();
  return cleaned === "1" || cleaned === "true" || cleaned === "yes";
}

function parseDepth(raw: string | undefined): number {
  if (!raw?.trim()) return 0;
  const parsed = Number(raw.trim());
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
}

function findBinary(binaryName: string, pathEnv: string | undefined): string | null {
  try {
    return Bun.which(binaryName, pathEnv !== undefined ? { PATH: pathEnv } : undefined);
  } catch {
    return null;
  }
}

export type AgentStatus = {
  active: boolean;
  backend?: string;
  binary?: string;
  defaultModel?: string;
  defaultThinking?: AgentThinking;
  forcedMode?: AgentMode;
  defaultWait: number;
  defaultTimeout: number;
  noPoll: boolean;
  depth: number;
  reason?: string;
};

export function resolveAgentStatus(env: AgentEnvSnapshot = currentAgentEnv()): AgentStatus {
  const depth = parseDepth(env.TINYSWE_AGENT_DEPTH);
  const defaultWait = parseWait(env.TINYSWE_MCP_AGENT_WAIT);
  const defaultTimeout = parseTimeout(env.TINYSWE_MCP_AGENT_TIMEOUT);
  const defaultModel = env.TINYSWE_MCP_AGENT_MODEL?.trim() || undefined;
  const defaultThinking = parseThinking(env.TINYSWE_MCP_AGENT_THINKING);
  const forcedMode = parseForcedMode(env.TINYSWE_MCP_AGENT_MODE);
  const noPoll = parseFlag(env.TINYSWE_MCP_AGENT_NO_POLL);

  // Recursion guard: a sub-agent must never spawn another sub-agent through tinyswe-mcp.
  if (depth >= 1) {
    return { active: false, defaultWait, defaultTimeout, noPoll, depth, reason: "nested agent session" };
  }

  const raw = env.TINYSWE_MCP_AGENT?.trim().toLowerCase();
  if (raw === "off" || raw === "none" || raw === "0" || raw === "false") {
    return { active: false, defaultWait, defaultTimeout, noPoll, depth, reason: "disabled via TINYSWE_MCP_AGENT" };
  }

  const backendName = raw && raw !== "1" && raw !== "true" && raw !== "auto"
    ? raw
    : DEFAULT_BACKEND_NAME;
  const backend = getBackend(backendName);
  if (!backend) {
    return {
      active: false,
      defaultWait,
      defaultTimeout,
      noPoll,
      depth,
      reason: `unknown agent backend: ${backendName}`,
    };
  }

  const binary = findBinary(backend.binaryName, env.PATH);
  if (!binary) {
    return {
      active: false,
      defaultWait,
      defaultTimeout,
      noPoll,
      depth,
      reason: `${backend.binaryName} not found on PATH`,
    };
  }

  return {
    active: true,
    backend: backend.name,
    binary,
    defaultModel,
    defaultThinking,
    forcedMode,
    defaultWait,
    defaultTimeout,
    noPoll,
    depth,
  };
}
