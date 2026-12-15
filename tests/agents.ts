/**
 * Tests for the coding-agent delegation layer (agent.run, wait, kill, list).
 *
 * Uses a fake pi executable emitting real pi --mode json JSONL streams so the
 * full detached runner, parser, env isolation, timeout, kill, and event-log
 * pipeline are exercised end-to-end without making real LLM API calls.
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const ROOT = mkdtempSync(path.join(tmpdir(), "tinyswe-agents-test-"));
const FAKE_BIN = path.join(ROOT, "_fake_bin");
const WORKSPACE = path.join(ROOT, "ws");
mkdirSync(FAKE_BIN, { recursive: true });
mkdirSync(path.join(WORKSPACE, "sub"), { recursive: true });

const fakePiScript = "#!/usr/bin/env bun\nimport { writeFileSync } from \"node:fs\";\n\nconst argv = process.argv.slice(2);\nconst sep = argv.indexOf(\"--\");\nconst prompt = sep >= 0 ? argv.slice(sep + 1).join(\" \") : argv[argv.length - 1] ?? \"\";\nconst flags = sep >= 0 ? argv.slice(0, sep) : argv.slice(0, -1);\n\nfunction emit(obj: Record<string, unknown>) {\n  process.stdout.write(JSON.stringify(obj) + \"\\n\");\n}\n\nconst dumpIdx = prompt.indexOf(\"DUMP:\");\nif (dumpIdx >= 0) {\n  const dumpPath = prompt.slice(dumpIdx + 5).split(/\\s+/)[0]!;\n  writeFileSync(\n    dumpPath,\n    JSON.stringify({\n      argv,\n      flags,\n      prompt,\n      cwd: process.cwd(),\n      depth: process.env.TINYSWE_AGENT_DEPTH ?? null,\n      hasMcpEnv: Object.keys(process.env).filter((k) => k.startsWith(\"TINYSWE_MCP_\")),\n      hasEventLog: process.env.TINYSWE_EVENT_LOG ?? null,\n    }),\n  );\n}\n\nconst sessionFlagIdx = flags.indexOf(\"--session\");\nconst sessionId =\n  sessionFlagIdx >= 0 && flags[sessionFlagIdx + 1]\n    ? flags[sessionFlagIdx + 1]!\n    : \"sess-test-1234\";\n\nemit({ type: \"session\", version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd: process.cwd() });\nemit({ type: \"agent_start\" });\n\nif (prompt.includes(\"MODE:FAIL_EXIT\")) {\n  process.stderr.write(\"provider auth failed: missing key\\n\");\n  process.exit(2);\n}\n\nif (prompt.includes(\"MODE:ASSISTANT_ERROR\")) {\n  emit({ type: \"turn_start\" });\n  emit({\n    type: \"message_end\",\n    message: {\n      role: \"assistant\",\n      provider: \"anthropic\",\n      model: \"claude-sonnet-4-5\",\n      content: [],\n      stopReason: \"error\",\n      errorMessage: \"rate limit exceeded\",\n      usage: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },\n    },\n  });\n  emit({ type: \"turn_end\", message: {}, toolResults: [] });\n  emit({ type: \"agent_settled\", aborted: false });\n  process.exit(0);\n}\n\nif (prompt.includes(\"MODE:HANG\")) {\n  emit({ type: \"turn_start\" });\n  emit({\n    type: \"tool_execution_start\",\n    toolCallId: \"call_hang\",\n    toolName: \"bash\",\n    args: { command: \"sleep 60\" },\n  });\n  await Bun.sleep(60_000);\n  process.exit(0);\n}\n\nif (prompt.includes(\"MODE:SLOW\")) {\n  emit({ type: \"turn_start\" });\n  emit({\n    type: \"tool_execution_start\",\n    toolCallId: \"call_slow\",\n    toolName: \"bash\",\n    args: { command: \"bun test\" },\n  });\n  await Bun.sleep(1_400);\n  emit({\n    type: \"tool_execution_end\",\n    toolCallId: \"call_slow\",\n    toolName: \"bash\",\n    isError: false,\n    durationMs: 1400,\n    result: { content: [{ type: \"text\", text: \"ok\" }] },\n  });\n  emit({\n    type: \"message_end\",\n    message: {\n      role: \"assistant\",\n      provider: \"openai\",\n      model: \"gpt-5\",\n      content: [{ type: \"text\", text: \"slow task done\" }],\n      stopReason: \"stop\",\n      usage: { input: 50, output: 20, cacheRead: 10, cacheWrite: 0, totalTokens: 80, cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 } },\n    },\n  });\n  emit({ type: \"turn_end\", message: {}, toolResults: [] });\n  emit({ type: \"agent_settled\", aborted: false });\n  process.exit(0);\n}\n\nemit({ type: \"turn_start\" });\nemit({\n  type: \"message_update\",\n  usage: { input: 100, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 105, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },\n  assistantMessageEvent: { type: \"text_delta\", contentIndex: 0, delta: \"streaming noise...\" },\n});\nemit({\n  type: \"tool_execution_start\",\n  toolCallId: \"call_1\",\n  toolName: \"read\",\n  args: { path: \"app.ts\" },\n});\nemit({\n  type: \"tool_execution_end\",\n  toolCallId: \"call_1\",\n  toolName: \"read\",\n  isError: false,\n  durationMs: 12,\n  result: { content: [{ type: \"text\", text: \"ok\" }] },\n});\nemit({\n  type: \"tool_execution_start\",\n  toolCallId: \"call_2\",\n  toolName: \"edit\",\n  args: { path: \"app.ts\" },\n});\nemit({\n  type: \"tool_execution_end\",\n  toolCallId: \"call_2\",\n  toolName: \"edit\",\n  isError: false,\n  durationMs: 18,\n  result: { content: [{ type: \"text\", text: \"edited\" }] },\n});\nemit({\n  type: \"message_end\",\n  message: {\n    role: \"assistant\",\n    provider: \"anthropic\",\n    model: \"claude-sonnet-4-5\",\n    content: [{ type: \"text\", text: \"intermediate step\" }],\n    stopReason: \"toolUse\",\n    usage: { input: 100, output: 30, cacheRead: 20, cacheWrite: 0, totalTokens: 150, cost: { input: 0.001, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.002 } },\n  },\n});\nemit({ type: \"turn_end\", message: {}, toolResults: [] });\n\nemit({ type: \"turn_start\" });\nemit({\n  type: \"message_end\",\n  message: {\n    role: \"assistant\",\n    provider: \"anthropic\",\n    model: \"claude-sonnet-4-5\",\n    content: [{ type: \"text\", text: \"Final answer for: \" + prompt }],\n    stopReason: \"stop\",\n    usage: { input: 120, output: 40, cacheRead: 80, cacheWrite: 0, totalTokens: 240, cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 } },\n  },\n});\nemit({ type: \"turn_end\", message: {}, toolResults: [] });\nemit({ type: \"agent_settled\", aborted: false });\n";
const fakePiPath = path.join(FAKE_BIN, "pi");
writeFileSync(fakePiPath, fakePiScript);
chmodSync(fakePiPath, 0o755);

const ORIGINAL_PATH = process.env.PATH ?? "";
process.env.TINYSWE_MCP_ROOT = WORKSPACE;
process.env.PATH = `${FAKE_BIN}:${ORIGINAL_PATH}`;
delete process.env.TINYSWE_MCP_AGENT;
delete process.env.TINYSWE_MCP_AGENT_MODEL;
delete process.env.TINYSWE_MCP_AGENT_THINKING;
delete process.env.TINYSWE_MCP_AGENT_MODE;
delete process.env.TINYSWE_MCP_AGENT_TIMEOUT;
delete process.env.TINYSWE_AGENT_DEPTH;
delete process.env.TINYSWE_MCP_EVENT_LOG;
delete process.env.TINYSWE_EVENT_LOG;

const { agentsRoot, agentStatus, killAgent, listAgents, startAgent, waitAgent } = await import("../src/agents.ts");
const { buildApiDoc } = await import("../src/api.ts");
const { renderInit } = await import("../src/instructions.ts");
const { runCode } = await import("../src/sandbox.ts");
const { ToolError, configureRoot } = await import("../src/workspace.ts");

configureRoot(WORKSPACE);

let failures = 0;
function check(label: string, condition: boolean, detail = ""): void {
  if (condition) {
    console.log(`  ok   ${label}`);
  } else {
    failures += 1;
    console.log(`  FAIL ${label}${detail ? ` :: ${detail}` : ""}`);
  }
}

async function expectThrow(label: string, fn: () => unknown | Promise<unknown>, code: string): Promise<void> {
  try {
    await fn();
    check(label, false, "did not throw");
  } catch (error) {
    const actual = error instanceof ToolError ? error.code : `non-ToolError: ${String(error)}`;
    check(label, actual === code, `expected ${code}, got ${actual}`);
  }
}

console.log("\n== agent discovery & API_DOC ==");
check("auto-enables pi by default when on PATH", agentStatus().active && agentStatus().backend === "pi");
check("API_DOC exposes agent when active", buildApiDoc().includes("agent: {") && buildApiDoc().includes("`agent`, and `inputs` are also bare globals"));
check("API_DOC documents default 120s wait", buildApiDoc().includes("default 120") && agentStatus().defaultWait === 120);
process.env.TINYSWE_MCP_AGENT_WAIT = "25";
check("TINYSWE_MCP_AGENT_WAIT overrides default wait in status and API_DOC", agentStatus().defaultWait === 25 && buildApiDoc().includes("default 25"));
delete process.env.TINYSWE_MCP_AGENT_WAIT;
check("API_DOC has no delegation heuristic rule", !buildApiDoc().includes("Use `agent.run` for"));
check("agentsRoot has private 0o700 permissions", (statSync(agentsRoot().runs).mode & 0o777) === 0o700);

const initOn = await renderInit();
check("init announces active agent backend", initOn.text.includes("# Agent") && initOn.text.includes("backend: pi"));
check("noPoll is off by default", !agentStatus().noPoll && !buildApiDoc().includes("do NOT call wait() in a loop"));
process.env.TINYSWE_MCP_AGENT_NO_POLL = "1";
const initNoPoll = await renderInit();
check("TINYSWE_MCP_AGENT_NO_POLL=1 adds manual-poll instruction to API_DOC and init", agentStatus().noPoll && buildApiDoc().includes("do NOT call wait() in a loop") && initNoPoll.text.includes("manual polling"));
delete process.env.TINYSWE_MCP_AGENT_NO_POLL;

process.env.TINYSWE_MCP_AGENT = "off";
check("TINYSWE_MCP_AGENT=off disables agent", !agentStatus().active);
check("API_DOC omits agent when disabled", !buildApiDoc().includes("agent: {") && !buildApiDoc().includes("interface AgentState"));
const initOff = await renderInit();
check("init stays silent when disabled", !initOff.text.includes("# Agent"));
const disabledCode = await runCode("return typeof agent === 'undefined' && tools.agent === undefined;");
check("sandbox omits agent global when disabled", disabledCode.ok && disabledCode.result === true, JSON.stringify(disabledCode));
delete process.env.TINYSWE_MCP_AGENT;

process.env.TINYSWE_AGENT_DEPTH = "1";
check("recursion guard disables agent when depth >= 1", !agentStatus().active);
await expectThrow("startAgent blocks nested delegation", () => startAgent("hello"), "BLOCKED");
delete process.env.TINYSWE_AGENT_DEPTH;

console.log("\n== fast run, flags, env isolation & event telemetry ==");
const dump1 = path.join(ROOT, "dump1.json");
const eventLog = path.join(ROOT, "events.jsonl");
process.env.TINYSWE_EVENT_LOG = eventLog;

const fastCode = await runCode(`return await agent.run("- fix bug DUMP:${dump1}");`, undefined, undefined, "sub");
check("code sandbox agent.run succeeds", fastCode.ok, JSON.stringify(fastCode.error ?? {}));
const fast = fastCode.result as Record<string, unknown>;
check("completes in one call", fast.running === false && fast.ok === true && fast.code === 0, JSON.stringify(fast));
check("captures sessionId", fast.sessionId === "sess-test-1234", String(fast.sessionId));
check("counts turns across multi-turn run", fast.turns === 2, String(fast.turns));
check("surfaces concrete provider/model", fast.model === "anthropic/claude-sonnet-4-5", String(fast.model));
check("returns final assistant text (not deltas)", typeof fast.text === "string" && fast.text.includes("Final answer for: - fix bug"), String(fast.text));
check("tracks filesTouched relative to workspace root", JSON.stringify(fast.filesTouched) === JSON.stringify(["sub/app.ts"]), JSON.stringify(fast.filesTouched));
check("records recentTools with durations", Array.isArray(fast.recentTools) && fast.recentTools.length === 2, JSON.stringify(fast.recentTools));
const usage = fast.usage as { input: number; output: number; cacheRead: number; cost: number };
check("accumulates usage across turns", usage.input === 220 && usage.output === 70 && usage.cacheRead === 100 && usage.cost === 0.005, JSON.stringify(usage));

const inv1 = JSON.parse(readFileSync(dump1, "utf8")) as {
  flags: string[];
  prompt: string;
  cwd: string;
  depth: string | null;
  hasMcpEnv: string[];
  hasEventLog: string | null;
};
check("passes --no-mcp and --mode json", inv1.flags.includes("--no-mcp") && inv1.flags.includes("--mode") && inv1.flags.includes("json"), JSON.stringify(inv1.flags));
check("passes isolated --session-dir", inv1.flags.includes("--session-dir"), JSON.stringify(inv1.flags));
check("omits --model and --thinking when unspecified (host defaults)", !inv1.flags.includes("--model") && !inv1.flags.includes("--thinking"), JSON.stringify(inv1.flags));
check("handles leading-dash prompt safely via --", inv1.prompt.startsWith("- fix bug"), inv1.prompt);
check("runs in confined cwd", inv1.cwd.endsWith("/sub"), inv1.cwd);
check("sets TINYSWE_AGENT_DEPTH=1 in child", inv1.depth === "1", String(inv1.depth));
check("strips TINYSWE_MCP_* from child env", inv1.hasMcpEnv.length === 0, JSON.stringify(inv1.hasMcpEnv));
check("strips TINYSWE_EVENT_LOG from child env", inv1.hasEventLog === null, String(inv1.hasEventLog));

const events = readFileSync(eventLog, "utf8")
  .split("\n")
  .filter((l) => l.trim())
  .map((l) => JSON.parse(l) as Record<string, unknown>);
const agentOps = events.filter((e) => e.t === "agent_op");
const outerOp = events.find((e) => e.t === "op" && e.tool === "agent.run");
check("emits live agent_op events to event log", agentOps.length === 2 && agentOps[0]?.backend === "pi", JSON.stringify(agentOps));
check("emits outer agent.run op summary", outerOp?.detail === "done (2t)", JSON.stringify(outerOp));
check("no event detail contains undefined", events.every((e) => !String(e.detail ?? "").includes("undefined")));
delete process.env.TINYSWE_EVENT_LOG;

console.log("\n== overrides, read-only mode & session validation ==");
const dump2 = path.join(ROOT, "dump2.json");
process.env.TINYSWE_MCP_AGENT_MODEL = "env/default-model";
process.env.TINYSWE_MCP_AGENT_MODE = "read";
const overridden = await startAgent(`check DUMP:${dump2}`, {
  mode: "edit",
  model: "anthropic/opus:high",
  thinking: "high",
  session: "sess-prev-99",
  systemPrompt: "Be terse.",
});
const inv2 = JSON.parse(readFileSync(dump2, "utf8")) as { flags: string[] };
check("per-call model overrides env default", inv2.flags.includes("--model") && inv2.flags.includes("anthropic/opus:high"), JSON.stringify(inv2.flags));
check("passes --thinking and --append-system-prompt", inv2.flags.includes("--thinking") && inv2.flags.includes("high") && inv2.flags.includes("--append-system-prompt"), JSON.stringify(inv2.flags));
check("TINYSWE_MCP_AGENT_MODE=read enforces read-only even when caller asks edit", inv2.flags.includes("--tools") && inv2.flags.includes("read,grep,find,ls"), JSON.stringify(inv2.flags));
check("passes --session when resuming", inv2.flags.includes("--session") && inv2.flags.includes("sess-prev-99"), JSON.stringify(inv2.flags));
check("returns resumed sessionId", overridden.sessionId === "sess-prev-99", String(overridden.sessionId));
delete process.env.TINYSWE_MCP_AGENT_MODEL;
delete process.env.TINYSWE_MCP_AGENT_MODE;

await expectThrow("rejects path traversal in session", () => startAgent("hi", { session: "../secret" }), "BAD_ARGUMENT");
await expectThrow("rejects slash in fork", () => startAgent("hi", { fork: "/tmp/s.jsonl" }), "BAD_ARGUMENT");
await expectThrow("rejects both session and fork", () => startAgent("hi", { session: "a", fork: "b" }), "BAD_ARGUMENT");
await expectThrow("rejects cwd outside root", () => startAgent("hi", { cwd: "../../etc" }), "ESCAPES_ROOT");
await expectThrow("rejects invalid thinking level", () => startAgent("hi", { thinking: "turbo" as never }), "BAD_ARGUMENT");

console.log("\n== detached wait/poll, list, kill & timeout ==");
const startedSlow = await startAgent("MODE:SLOW", { wait: 0 });
check("wait:0 returns immediately while running", startedSlow.running === true && startedSlow.ok === null, JSON.stringify(startedSlow));
const finishedSlow = await waitAgent(startedSlow.id, 10);
check("waitAgent finishes detached run", finishedSlow.running === false && finishedSlow.ok === true && finishedSlow.text === "slow task done", JSON.stringify(finishedSlow));

const listed = listAgents();
check("listAgents includes workspace runs newest first", listed.length >= 3 && listed[0]?.id === startedSlow.id, JSON.stringify(listed.map((r) => r.id)));

const hanging = await startAgent("MODE:HANG", { wait: 0 });
await Bun.sleep(250);
const mid = await waitAgent(hanging.id, 0);
check("reports activeTool while running", mid.running === true && mid.activeTool?.tool === "bash", JSON.stringify(mid.activeTool));
const killed = await killAgent(hanging.id);
check("killAgent stops running agent", killed.running === false && killed.ok === false, JSON.stringify(killed));

const timedOut = await startAgent("MODE:HANG", { wait: 10, timeout: 1 });
check("wall-clock timeout stops agent with code 124", timedOut.running === false && timedOut.ok === false && timedOut.code === 124 && String(timedOut.error).includes("timed out"), JSON.stringify(timedOut));

console.log("\n== error propagation ==");
const failExit = await startAgent("MODE:FAIL_EXIT");
check("non-zero exit captures stderr into error", failExit.ok === false && failExit.code === 2 && String(failExit.error).includes("provider auth failed"), JSON.stringify(failExit));

const assistantErr = await startAgent("MODE:ASSISTANT_ERROR");
check("assistant stopReason=error surfaces errorMessage", assistantErr.ok === false && assistantErr.error === "rate limit exceeded", JSON.stringify(assistantErr));

rmSync(ROOT, { recursive: true, force: true });
rmSync(agentsRoot().runs, { recursive: true, force: true });
rmSync(agentsRoot().sessions, { recursive: true, force: true });

if (failures > 0) {
  console.error(`\n${failures} AGENT TEST(S) FAILED`);
  process.exit(1);
}
console.log("\nAGENT TESTS PASSED");
