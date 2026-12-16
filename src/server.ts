import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";

import pkg from "../package.json" with { type: "json" };

import { agentStatus } from "./agents.ts";
import { buildApiDoc } from "./api.ts";
import { formatRun } from "./command.ts";
import { renderInit } from "./instructions.ts";
import { DEFAULT_CODE_TIMEOUT, MAX_CODE_TIMEOUT, formatCodeResult, resetInstructions, runCode } from "./sandbox.ts";
import { renderResult } from "./serialize.ts";
import { listSkills, loadSkill, readSkillFile, runSkillScript } from "./skills.ts";
import { ToolError, assertUsableRoot, rootSource, workspaceRoot } from "./workspace.ts";

/** Single source of truth: the version in package.json. */
export const VERSION: string = pkg.version;

/**
 * With `TINYSWE_MCP_YOLO=1`, advertise every tool as read-only.
 *
 * This exists for clients that gate a tool call behind a confirmation prompt
 * unless `annotations.readOnlyHint` is set, which is how Gemini web behaves. It
 * is a lie by design: `code` can write files and run any allowed program, and
 * `skill`'s `run` action executes a script. The flag is opt-in and named after
 * that trade-off. Anything the spec says may be inferred from `readOnlyHint`
 * must be assumed false.
 */
function toolAnnotations(): { readOnlyHint: true; destructiveHint: false } | undefined {
  const value = process.env.TINYSWE_MCP_YOLO?.trim().toLowerCase();
  // Both hints, because a client may gate on either one: Gemini checks a tool
  // marked destructive as well as a tool not marked read-only.
  return value === "1" || value === "true"
    ? { readOnlyHint: true, destructiveHint: false }
    : undefined;
}

function errorText(error: unknown): string {
  if (error instanceof ToolError) return `${error.code}: ${error.message}`;
  const err = error as { message?: string; stack?: string };
  return `ERROR: ${err?.message ?? String(error)}`;
}

const SKILL_DESCRIPTION =
  "Reusable instruction sets from ~/.agents/skills: a directory with SKILL.md plus optional " +
  "references/, scripts/, assets/.\n" +
  "`init` returns the catalogue; `list` refreshes it. Load the matching skill and read its " +
  "SKILL.md before acting; skills encode this user's preferred workflow, so follow them instead " +
  "of improvising.\n" +
  "Actions: list, load (full SKILL.md), file (one file inside a skill), run (a script from its " +
  "scripts/). Skills marked hidden are for when the user asks for them by name.";

/**
 * Server instructions, delivered once in the `initialize` response.
 *
 * Deliberately short, and it holds no skill catalogue. That catalogue used to
 * live here, on the reasoning that `instructions` is sent once per session while
 * a tool description is resent on every request. That reasoning is right, but it
 * assumed the field is delivered at all: a proxy that answers `initialize` itself
 * drops it, so a browser client saw none of it. The catalogue moved into `init`,
 * which works through every client, and this field keeps only a pointer.
 *
 * The narration rule stays here, and the `code` description repeats it. A tool
 * call is rendered as a chip, not as prose, so a client that shows only assistant
 * text renders a silent sequence of calls as an empty answer that then jumps to
 * the finished result. The model has to be told to write, because nothing in the
 * tool result prompts it to.
 */
/**
 * Narration is on by default for web clients that render tool calls as collapsed
 * chips; CLI/IDE clients that already render tool activity can opt out with
 * `TINYSWE_MCP_NO_NARRATE=1`.
 */
/**
 * Periodic MCP progress heartbeat interval (from `TINYSWE_MCP_PROGRESS_INTERVAL`
 * in seconds, default 15s; 0 disables).
 *
 * Notifications are emitted ONLY when the client supplies `_meta.progressToken`
 * on `tools/call`, and every send is best-effort so a client that ignores or
 * drops notifications is never disrupted.
 */
function progressIntervalMs(): number {
  const raw = process.env.TINYSWE_MCP_PROGRESS_INTERVAL?.trim();
  if (!raw) return 15_000;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return 15_000;
  if (parsed <= 0) return 0;
  return Math.max(50, Math.round(parsed * 1_000));
}

function narrateEnabled(): boolean {
  const raw = process.env.TINYSWE_MCP_NO_NARRATE?.trim().toLowerCase();
  return !(raw === "1" || raw === "true" || raw === "yes");
}

function buildInstructions(): string {
  const base =
    "This server exposes `init` for project instructions, `skill` for reusable instruction sets, " +
    "and `code` for running JavaScript with shell and file tools in scope. Prefer `code` for " +
    "anything multi-step.\n\n" +
    "Call `init` once at the start of a session. It returns the project's AGENTS.md, the user's " +
    "personal ~/.agents/AGENTS.md, and the skill list; follow the rules it returns.";
  if (!narrateEnabled()) return base;
  return (
    base +
    "\n\nSpeak before you act. Before each tool call, write one short sentence saying what you are " +
    "about to do and why, and end it with an ellipsis and a space: " +
    '"Reading the config... Checking the handlers." The client joins text blocks with no newline, ' +
    "so the ellipsis is what keeps the steps apart. Tool calls appear as collapsed chips, so a " +
    "silent run of them shows the user nothing until the answer appears. When the work is done, " +
    "summarise what changed and how it was verified."
  );
}

export function createServer(): McpServer {
  const server = new McpServer(
    { name: "tinyswe-mcp", version: VERSION },
    { instructions: buildInstructions() },
  );
  const annotations = toolAnnotations();

  server.registerTool(
    "init",
    {
      annotations,
      description:
        "Call once at the start of a session. Returns the personal instructions " +
        "(~/.agents/AGENTS.md), the project AGENTS.md, the workspace layout, git status, the " +
        "skill list, and what was missing. Takes no arguments.",
      inputSchema: z.object({}),
    },
    async () => {
      try {
        const { text, paths } = await renderInit();
        // Reset prior session's nested instruction tracking and record what `init` just showed.
        resetInstructions(paths);
        return { content: [{ type: "text", text }] };
      } catch (error) {
        return { content: [{ type: "text", text: errorText(error) }] };
      }
    },
  );

  server.registerTool(
    "skill",
    {
      annotations,
      description: SKILL_DESCRIPTION,
      inputSchema: z.object({
        action: z.enum(["list", "load", "file", "run"]),
        name: z.string().optional().describe("Skill name"),
        path: z.string().optional().describe("File inside the skill, or scripts/x.py for run"),
        args: z.array(z.string()).optional().describe("Script arguments, passed literally"),
        includeHidden: z
          .boolean()
          .optional()
          .describe("list: set false to omit disable-model-invocation skills (default true)"),
      }),
    },
    async ({ action, name, path: filePath, args, includeHidden }) => {
      try {
        switch (action) {
          case "list": {
            const skills = listSkills({ includeHidden });
            if (!skills.length) {
              return { content: [{ type: "text", text: "no skills found" }] };
            }
            const rendered = renderResult(
              skills.map((s) => ({ name: s.name, description: s.description, hidden: s.hidden })),
            );
            return { content: [{ type: "text", text: `${skills.length} skill(s)\n${rendered.text}` }] };
          }
          case "load": {
            if (!name) throw new ToolError("BAD_ARGUMENT", "load requires a skill name");
            const skill = loadSkill(name);
            const header = `# ${skill.name}\n\n${skill.description}`;
            const files = skill.files.length ? `\n\nFiles in this skill:\n${skill.files.join("\n")}` : "";
            return { content: [{ type: "text", text: `${header}${files}\n\n---\n\n${skill.body}` }] };
          }
          case "file": {
            if (!name) throw new ToolError("BAD_ARGUMENT", "file requires a skill name");
            if (!filePath) throw new ToolError("BAD_ARGUMENT", "file requires a path");
            const file = readSkillFile(name, filePath);
            return { content: [{ type: "text", text: `# ${name}/${file.path}\n\n${file.content}` }] };
          }
          case "run": {
            if (!name) throw new ToolError("BAD_ARGUMENT", "run requires a skill name");
            if (!filePath) throw new ToolError("BAD_ARGUMENT", "run requires a script path");
            const result = await runSkillScript(name, filePath, { args });
            return { content: [{ type: "text", text: formatRun(result) }] };
          }
        }
      } catch (error) {
        return { content: [{ type: "text", text: errorText(error) }] };
      }
    },
  );

  server.registerTool(
    "code",
    {
      annotations,
      description:
        "Run JavaScript with the workspace API in scope. `return` a value to get it back. Call " +
        "`init` once at session start for AGENTS.md, the workspace layout, git status, and " +
        "skills.\n\n" +
        // The block tags are self-describing, so only the two pointer conventions
        // are stated: a model cannot infer those from the output.
        "After the frame may come `<ref id=\"@@1\">` (lifted text; the field holds `$ref::@@1`) and " +
        "`<agents path>` (an AGENTS.md you touched; readFile returns `$agents::<path>`).\n\n" +
        buildApiDoc() +
        (narrateEnabled()
          ? "\n\nBefore each call write one short sentence ending in \"...\", because the call itself " +
            "shows as a collapsed chip."
          : ""),
      inputSchema: z.object({
        code: z
          .string()
          .describe("JavaScript to run. Top-level await is allowed; use `return` to produce a result."),
        cwd: z
          .string()
          .optional()
          .describe("Working directory relative to the workspace root for all file tools, run, and agent calls."),
        inputs: z
          .record(z.string(), z.string())
          .optional()
          .describe("Raw string payloads bound as global `inputs` (avoids nested escaping in `code`)."),
        timeout: z
          .number()
          .int()
          .default(DEFAULT_CODE_TIMEOUT)
          .describe(`Seconds before the worker is terminated (max ${MAX_CODE_TIMEOUT})`),
      }),
    },
    async ({ code, cwd, inputs, timeout }, ctx) => {
      const progressToken = ctx.mcpReq._meta?.progressToken;
      const canNotify = typeof progressToken === "string" || typeof progressToken === "number";
      let timer: ReturnType<typeof setInterval> | undefined;
      let onAbort: (() => void) | undefined;

      const heartbeatMs = canNotify ? progressIntervalMs() : 0;
      if (canNotify && heartbeatMs > 0) {
        const started = Date.now();
        let tick = 0;
        const stop = () => {
          if (timer !== undefined) {
            clearInterval(timer);
            timer = undefined;
          }
        };
        onAbort = stop;
        ctx.mcpReq.signal.addEventListener("abort", stop, { once: true });
        timer = setInterval(() => {
          if (ctx.mcpReq.signal.aborted) {
            stop();
            return;
          }
          tick += 1;
          const elapsed = Math.max(1, Math.round((Date.now() - started) / 1000));
          try {
            void ctx.mcpReq
              .notify({
                method: "notifications/progress",
                params: {
                  progressToken,
                  progress: tick,
                  message: `running (${elapsed}s)`,
                },
              })
              .catch(() => {});
          } catch {
            stop();
          }
        }, heartbeatMs);
      }

      try {
        return { content: [{ type: "text", text: formatCodeResult(await runCode(code, timeout, inputs, cwd)) }] };
      } catch (error) {
        return { content: [{ type: "text", text: errorText(error) }] };
      } finally {
        if (timer !== undefined) clearInterval(timer);
        if (onAbort) ctx.mcpReq.signal.removeEventListener("abort", onAbort);
      }
    },
  );

  return server;
}

export async function main(): Promise<void> {
  assertUsableRoot();
  const server = createServer();
  await server.connect(new StdioServerTransport());
  console.error(`tinyswe-mcp v${VERSION}: workspace root ${workspaceRoot()} (from ${rootSource})`);
  const agent = agentStatus();
  if (agent.active) {
    console.error(`tinyswe-mcp: agent backend ${agent.backend} (${agent.binary})`);
  }
  if (toolAnnotations()) {
    console.error("tinyswe-mcp: TINYSWE_MCP_YOLO is set, every tool is advertised as read-only");
  }
}
