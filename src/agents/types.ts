/**
 * Shared types for the coding-agent delegation layer.
 *
 * Kept separate from the backend adapters so new backends (e.g. claude, codex)
 * can plug into the same detached runner, state store, and sandbox API.
 */

export type AgentMode = "edit" | "read";

export type AgentThinking =
  | "off"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

export const AGENT_THINKING_LEVELS: readonly AgentThinking[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export type AgentRunOptions = {
  cwd?: string;
  mode?: AgentMode;
  session?: string;
  fork?: string;
  model?: string;
  thinking?: AgentThinking;
  wait?: number;
  timeout?: number;
  systemPrompt?: string;
};

export type AgentToolTrace = {
  tool: string;
  target: string;
  ok: boolean;
  ms?: number;
};

export type AgentUsage = {
  input: number;
  output: number;
  cacheRead: number;
  cost: number;
};

export type AgentState = {
  id: string;
  running: boolean;
  ok: boolean | null;
  code: number | null;
  sessionId: string | null;
  cwd: string;
  backend: string;
  model?: string;
  turns: number;
  activeTool: { tool: string; target: string; elapsedMs: number } | null;
  recentTools: AgentToolTrace[];
  filesTouched: string[];
  text: string;
  usage?: AgentUsage;
  error?: string;
  ms: number;
};

export type AgentSummary = {
  id: string;
  running: boolean;
  ok: boolean | null;
  sessionId: string | null;
  cwd: string;
  backend: string;
  turns: number;
  prompt: string;
  ms: number;
};

/** Stored on disk by agent-runner.ts; activeTool carries startedAt instead of elapsedMs. */
export type StoredAgentState = Omit<AgentState, "activeTool"> & {
  started: number;
  activeTool: { tool: string; target: string; startedAt: number } | null;
};

/** Written to request.json before spawning the detached runner. */
export type AgentRequest = {
  id: string;
  backend: string;
  binary: string;
  prompt: string;
  cwd: string;
  relCwd: string;
  workspaceRoot: string;
  sessionDir: string;
  mode: AgentMode;
  session?: string;
  fork?: string;
  model?: string;
  thinking?: AgentThinking;
  systemPrompt?: string;
  timeoutSeconds: number;
  started: number;
  eventLog?: string;
  depth: number;
};

export type NormalizedEvent =
  | { kind: "session"; sessionId: string }
  | { kind: "turn_start" }
  | { kind: "turn_end" }
  | {
      kind: "assistant_message";
      text: string;
      model?: string;
      stopReason?: string;
      errorMessage?: string;
      usage?: AgentUsage;
    }
  | {
      kind: "tool_start";
      callId: string;
      tool: string;
      target: string;
      fileTouched?: string;
    }
  | {
      kind: "tool_end";
      callId: string;
      tool: string;
      ok: boolean;
      ms?: number;
    }
  | { kind: "settled"; aborted: boolean };

export interface AgentBackend {
  readonly name: string;
  readonly binaryName: string;
  buildInvocation(req: AgentRequest): { argv: string[]; stdin?: string };
  createParser(): { feedLine(line: string): NormalizedEvent | null };
}
