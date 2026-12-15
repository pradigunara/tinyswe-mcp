/**
 * Pi coding-agent backend adapter (`pi --mode json`).
 *
 * Uses strict JSONL parsing over stdout. Streaming `message_update` deltas are
 * intentionally ignored: only completed assistant messages, tool executions,
 * session headers, and lifecycle events are materialized into AgentState.
 */
import type { AgentBackend, AgentRequest, AgentUsage, NormalizedEvent } from "./types.ts";

function collapseWhitespace(text: string, max = 90): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length <= max ? single : `${single.slice(0, max - 1)}…`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringField(record: Record<string, unknown> | null, ...keys: string[]): string | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const val = record[key];
    if (typeof val === "string" && val.trim()) return val;
  }
  return undefined;
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function extractToolTarget(tool: string, rawArgs: unknown): { target: string; fileTouched?: string } {
  const args = asRecord(rawArgs);
  if (!args) return { target: "" };

  const filePath = stringField(args, "path", "file_path", "filePath");
  const command = stringField(args, "command", "cmd");
  const pattern = stringField(args, "pattern", "query");

  let target = "";
  if (tool === "bash" || tool === "powershell") {
    target = command ?? "";
  } else if (tool === "grep" || tool === "find") {
    target = pattern && filePath ? `${pattern} (${filePath})` : (pattern ?? filePath ?? "");
  } else if (filePath) {
    target = filePath;
  } else if (command) {
    target = command;
  } else if (pattern) {
    target = pattern;
  } else {
    for (const val of Object.values(args)) {
      if (typeof val === "string" && val.trim()) {
        target = val;
        break;
      }
    }
  }

  const fileTouched =
    (tool === "edit" || tool === "write") && filePath ? filePath : undefined;

  return { target: collapseWhitespace(target), fileTouched };
}

function extractUsage(raw: unknown): AgentUsage | undefined {
  const usage = asRecord(raw);
  if (!usage) return undefined;
  const cost = asRecord(usage.cost);
  const input = num(usage.input);
  const output = num(usage.output);
  const cacheRead = num(usage.cacheRead);
  const totalCost = num(cost?.total);
  if (input === 0 && output === 0 && cacheRead === 0 && totalCost === 0) return undefined;
  return { input, output, cacheRead, cost: totalCost };
}

function extractAssistantText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    const rec = asRecord(block);
    if (rec?.type === "text" && typeof rec.text === "string") {
      parts.push(rec.text);
    }
  }
  return parts.join("\n");
}

export const piBackend: AgentBackend = {
  name: "pi",
  binaryName: "pi",

  buildInvocation(req: AgentRequest): { argv: string[] } {
    const argv: string[] = [
      req.binary,
      "--mode",
      "json",
      "--session-dir",
      req.sessionDir,
      // Prevent headless MCP startup latency and accidental recursion back into tinyswe-mcp.
      "--no-mcp",
    ];

    if (req.mode === "read") {
      argv.push("--tools", "read,grep,find,ls");
    }
    if (req.session) {
      argv.push("--session", req.session);
    } else if (req.fork) {
      argv.push("--fork", req.fork);
    }
    if (req.model) {
      argv.push("--model", req.model);
    }
    if (req.thinking) {
      argv.push("--thinking", req.thinking);
    }
    if (req.systemPrompt) {
      argv.push("--append-system-prompt", req.systemPrompt);
    }

    // `--` guarantees prompts starting with `-` are not parsed as flags.
    argv.push("--", req.prompt);
    return { argv };
  },

  createParser() {
    return {
      feedLine(line: string): NormalizedEvent | null {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith("{")) return null;
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          return null;
        }
        const rec = asRecord(parsed);
        if (!rec || typeof rec.type !== "string") return null;

        switch (rec.type) {
          case "session":
            if (typeof rec.id === "string" && rec.id.trim()) {
              return { kind: "session", sessionId: rec.id };
            }
            return null;

          case "turn_start":
            return { kind: "turn_start" };

          case "turn_end":
            return { kind: "turn_end" };

          case "message_end": {
            const message = asRecord(rec.message);
            if (!message || message.role !== "assistant") return null;
            const provider = typeof message.provider === "string" ? message.provider : "";
            const modelId = typeof message.model === "string" ? message.model : "";
            const model = provider && modelId ? `${provider}/${modelId}` : (modelId || undefined);
            const stopReason =
              typeof message.stopReason === "string" ? message.stopReason : undefined;
            const errorMessage =
              typeof message.errorMessage === "string" && message.errorMessage.trim()
                ? message.errorMessage
                : undefined;
            return {
              kind: "assistant_message",
              text: extractAssistantText(message.content),
              model,
              stopReason,
              errorMessage,
              usage: extractUsage(message.usage),
            };
          }

          case "tool_execution_start": {
            const tool = typeof rec.toolName === "string" ? rec.toolName : "tool";
            const callId = typeof rec.toolCallId === "string" ? rec.toolCallId : "";
            const { target, fileTouched } = extractToolTarget(tool, rec.args);
            return { kind: "tool_start", callId, tool, target, fileTouched };
          }

          case "tool_execution_end": {
            const tool = typeof rec.toolName === "string" ? rec.toolName : "tool";
            const callId = typeof rec.toolCallId === "string" ? rec.toolCallId : "";
            const ok = rec.isError !== true;
            const ms =
              typeof rec.durationMs === "number" && Number.isFinite(rec.durationMs)
                ? Math.max(0, Math.round(rec.durationMs))
                : undefined;
            return { kind: "tool_end", callId, tool, ok, ms };
          }

          case "agent_settled":
            return { kind: "settled", aborted: rec.aborted === true };

          default:
            return null;
        }
      },
    };
  },
};
