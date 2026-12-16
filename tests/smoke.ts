/**
 * End-to-end smoke test: spawn the server over stdio as a real MCP client.
 *
 *   bun run tests/smoke.ts
 *   SMOKE_COMMAND=tinyswe-mcp bun run tests/smoke.ts   # test an installed binary
 */
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const ROOT = "/tmp/mcpws-smoke";
rmSync(ROOT, { recursive: true, force: true });
mkdirSync(ROOT, { recursive: true });
writeFileSync(`${ROOT}/notes.txt`, "alpha\nbeta\n");
symlinkSync("/etc/passwd", `${ROOT}/escape_link`);

const [command, ...args] = (process.env.SMOKE_COMMAND ?? "bun run src/cli.ts").split(" ");

const client = new Client({ name: "smoke", version: "0.0.0" });
await client.connect(
  new StdioClientTransport({
    command: command!,
    args,
    // Explicit, so a YOLO exported in the developer's shell cannot make the
    // default-annotations check below pass vacuously.
    env: { ...process.env, TINYSWE_MCP_ROOT: ROOT, TINYSWE_MCP_YOLO: "0" } as Record<string, string>,
    stderr: "inherit",
  }),
);

const { tools } = await client.listTools();
console.log("TOOLS:", tools.map((t) => t.name).join(", "));
const names = tools.map((t) => t.name).sort();
if (JSON.stringify(names) !== JSON.stringify(["code", "init", "skill"])) {
  throw new Error(`expected exactly code, init, skill, got ${names.join(", ")}`);
}
// A client that gates calls on `readOnlyHint` must keep prompting by default:
// `code` writes files and runs commands, so claiming it is read-only would be a
// lie. The opt-in escape hatch is TINYSWE_MCP_YOLO, checked below.
for (const tool of tools) {
  if (tool.annotations?.readOnlyHint !== undefined) {
    throw new Error(`tool ${tool.name} advertises readOnlyHint without TINYSWE_MCP_YOLO`);
  }
}
console.log("[tools are not read-only by default] yes");

// The opt-in form. A client such as Gemini web prompts before every call unless
// the tool says `readOnlyHint`, so this flag asks the server to make that claim.
// It is false for `code` and for `skill`'s `run` action; `TINYSWE_MCP_YOLO` is
// the user accepting that trade-off, not a fact about the tools.
const yolo = new Client({ name: "smoke-yolo", version: "0.0.0" });
await yolo.connect(
  new StdioClientTransport({
    command: command!,
    args,
    env: { ...process.env, TINYSWE_MCP_ROOT: ROOT, TINYSWE_MCP_YOLO: "1" } as Record<string, string>,
    stderr: "inherit",
  }),
);
const { tools: yoloTools } = await yolo.listTools();
for (const tool of yoloTools) {
  if (tool.annotations?.readOnlyHint !== true || tool.annotations?.destructiveHint !== false) {
    throw new Error(`TINYSWE_MCP_YOLO did not mark ${tool.name} read-only and non-destructive`);
  }
}
console.log(`[TINYSWE_MCP_YOLO marks all ${yoloTools.length} tools read-only] yes`);
await yolo.close();

// `instructions` is a pointer only. The skill catalogue moved into `init`,
// because a proxy that answers `initialize` itself drops `instructions` entirely
// (verified against mcp-superassistant-proxy 0.1.9). Keeping the catalogue here
// would make it unreachable through such a proxy.
const instructions = client.getInstructions() ?? "";
console.log(`INSTRUCTIONS: ${instructions.length} chars`);
if (!instructions.includes("Call `init` once")) {
  throw new Error("instructions do not point at init");
}
// A catalogue here would be dead weight for clients that never receive it, and
// duplicated context for clients that do.
if (instructions.includes("Available skills")) {
  throw new Error("instructions still carry the skill catalogue; it belongs in init");
}
// The narration rule is behavioural, so a silent removal would only show up as a
// blank UI on a remote client. Assert it stays.
if (!instructions.includes("Speak before you act")) {
  throw new Error("instructions lost the narration rule");
}
// The client joins text blocks with no separator, so the break has to be a
// character that survives the join. Two earlier attempts failed: a blank line
// was deleted, and a bullet marker survived as "...codebase.- Read the shop...".
// The rule is now a trailing ellipsis, which reads as progress and has no
// lookalike a model might substitute.
if (!instructions.includes("end it with an ellipsis")) {
  throw new Error("instructions lost the ellipsis separator rule");
}

// Opting out of narration omits the ellipsis rule from both instructions and `code`.
const quiet = new Client({ name: "smoke-quiet", version: "0.0.0" });
await quiet.connect(
  new StdioClientTransport({
    command: command!,
    args,
    env: { ...process.env, TINYSWE_MCP_ROOT: ROOT, TINYSWE_MCP_NO_NARRATE: "1" } as Record<string, string>,
    stderr: "inherit",
  }),
);
const quietInstructions = quiet.getInstructions() ?? "";
const { tools: quietTools } = await quiet.listTools();
const quietCodeDesc = quietTools.find((t) => t.name === "code")?.description ?? "";
if (quietInstructions.includes("Speak before you act") || quietCodeDesc.includes('ending in "..."')) {
  throw new Error("TINYSWE_MCP_NO_NARRATE=1 did not suppress narration rules");
}
console.log("[TINYSWE_MCP_NO_NARRATE suppresses narration] yes");
await quiet.close();

// When TINYSWE_MCP_AGENT=off, the code schema and init omit agent completely.
const noAgent = new Client({ name: "smoke-no-agent", version: "0.0.0" });
await noAgent.connect(
  new StdioClientTransport({
    command: command!,
    args,
    env: { ...process.env, TINYSWE_MCP_ROOT: ROOT, TINYSWE_MCP_AGENT: "off" } as Record<string, string>,
    stderr: "inherit",
  }),
);
const { tools: noAgentTools } = await noAgent.listTools();
const noAgentCodeDesc = noAgentTools.find((t) => t.name === "code")?.description ?? "";
if (noAgentCodeDesc.includes("interface AgentState") || noAgentCodeDesc.includes("agent: {")) {
  throw new Error("TINYSWE_MCP_AGENT=off did not omit agent from code tool description");
}
const noAgentInit = (
  (await noAgent.callTool({ name: "init", arguments: {} })).content as Array<{ text?: string }>
)
  .map((part) => part.text ?? "")
  .join("\n");
if (noAgentInit.includes("# Agent")) {
  throw new Error("TINYSWE_MCP_AGENT=off did not omit # Agent from init");
}
console.log("[TINYSWE_MCP_AGENT=off omits agent from schema and init] yes");
await noAgent.close();

// Long code calls emit notifications/progress heartbeats when the client passes a progressToken.
const prog = new Client({ name: "smoke-progress", version: "0.0.0" });
await prog.connect(
  new StdioClientTransport({
    command: command!,
    args,
    env: {
      ...process.env,
      TINYSWE_MCP_ROOT: ROOT,
      TINYSWE_MCP_PROGRESS_INTERVAL: "0.08",
    } as Record<string, string>,
    stderr: "inherit",
  }),
);
const ticks: Array<{ progress: number; message?: string }> = [];
await prog.callTool(
  { name: "code", arguments: { code: 'await Bun.sleep(260); return "ok";' } },
  {
    onprogress: (p) => {
      ticks.push({ progress: p.progress, message: p.message });
    },
  },
);
if (ticks.length < 2 || ticks[0]!.progress !== 1 || !String(ticks[0]!.message).includes("running")) {
  throw new Error(`expected >=2 progress heartbeats, got ${JSON.stringify(ticks)}`);
}
console.log(`[notifications/progress heartbeats arrive (${ticks.length} ticks)] yes`);
await prog.close();

// The catalogue must arrive through the tool, which works through every client.
const initText = await call("init", {});
console.log(`\n[init] ${initText.length} chars`);
if (!initText.startsWith("<init ")) {
  throw new Error("init result is not framed in <init>");
}
if (!initText.includes("# Skills") || !initText.includes("small-prs")) {
  throw new Error("init is missing the skill catalogue");
}
console.log(`[instructions point at init] yes`);
console.log(`[init carries the catalogue] yes`);
// rtk is off here, so the model must not be told about it at all. The hint lives
// in `init` rather than the tool description precisely so it costs nothing when
// the feature is unused.
if (initText.includes("Command output")) {
  throw new Error("init mentions rtk filtering while rtk is disabled");
}
console.log(`[init stays silent about rtk] yes`);

// Instructions have one channel: the `<agents>` block. An agent that reads
// AGENTS.md itself used to get the file twice, because a `listDir` in the same
// call had already queued the block. Measured on a 19 KB file: a 33.5 KB result,
// 99% of it that one file repeated. The read now returns `$agents::<path>` and
// the block carries the text.
mkdirSync(`${ROOT}/nested`, { recursive: true });
writeFileSync(`${ROOT}/nested/AGENTS.md`, "# Nested\nNested rules here.\n");
const dup = await call("code", {
  code: `const entries = tools.listDir("nested");
  const agents = tools.readFile("nested/AGENTS.md");
  return { entries: entries.entries.length, agents };`,
});
const nestedCopies = (dup.match(/Nested rules here\./g) ?? []).length;
console.log(`[agents body appears once] ${nestedCopies === 1 ? "yes" : "NO"} (${nestedCopies} copies)`);
if (nestedCopies !== 1) {
  throw new Error(`AGENTS.md delivered ${nestedCopies} times in one result`);
}
console.log(`[read returns a pointer] ${dup.includes("$agents::nested/AGENTS.md") ? "yes" : "NO"}`);
if (!dup.includes("$agents::nested/AGENTS.md")) {
  throw new Error("readFile of an AGENTS.md did not return the $agents pointer");
}
// A read is a request for the current content, so it re-delivers even though
// `init` already sent the root file. Otherwise an agent that just edited its own
// instructions would read back a stale block.
const afterEdit = await call("code", {
  code: `tools.editFile("nested/AGENTS.md", "Nested rules here.", "Edited rules here.");
  return tools.readFile("nested/AGENTS.md");`,
});
console.log(`[read after edit is current] ${afterEdit.includes("Edited rules here.") ? "yes" : "NO"}`);
if (!afterEdit.includes("Edited rules here.")) {
  throw new Error("readFile after editFile returned stale instruction content");
}
// A normal file is untouched by any of this.
const plainFile = await call("code", { code: `return tools.readFile("notes.txt");` });
console.log(`[ordinary reads are unchanged] ${plainFile.includes("alpha") ? "yes" : "NO"}`);
if (!plainFile.includes("alpha")) {
  throw new Error("readFile of a normal file changed");
}
// The header line that used to precede the blocks was repeated back by the model.
console.log(`[no prose header on agents blocks] ${dup.includes("delivered once per session") ? "NO" : "yes"}`);
if (dup.includes("delivered once per session")) {
  throw new Error("the agents prose header came back");
}
// Discovery still fires for a call that does not read the file itself. A separate
// directory is needed because the call above already marked `nested` delivered
// for this session, which is the behaviour under test elsewhere.
mkdirSync(`${ROOT}/other`, { recursive: true });
writeFileSync(`${ROOT}/other/AGENTS.md`, "# Other\nOther rules here.\n");
const discovered = await call("code", { code: `const e = tools.listDir("other"); return e.entries.length;` });
console.log(`[discovery still delivers on listDir] ${discovered.includes('path="other/AGENTS.md"') ? "yes" : "NO"}`);
if (!discovered.includes('path="other/AGENTS.md"')) {
  throw new Error("discovery stopped delivering the file");
}
// Calling `init` again starts a fresh logical session on a long-lived server,
// so previously delivered nested AGENTS.md files are re-delivered on next touch.
await call("init", {});
const rediscovered = await call("code", {
  cwd: "other",
  code: `return tools.listDir().entries.length;`,
});
console.log(`[init resets nested discovery across sessions] ${rediscovered.includes('path="other/AGENTS.md"') ? "yes" : "NO"}`);
if (!rediscovered.includes('path="other/AGENTS.md"')) {
  throw new Error("re-running init did not reset nested AGENTS.md discovery");
}

async function call(name: string, toolArgs: Record<string, unknown>): Promise<string> {
  const result = await client.callTool({ name, arguments: toolArgs });
  const text = (result.content as Array<{ type: string; text?: string }>)
    .filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .join("\n");
  console.log(`\n[${name}] ${JSON.stringify(toolArgs)}\n${text}`);
  return text;
}

// A trivial command still needs only one line, through the bare global.
await call("code", { code: `return (await run("echo over-stdio")).output.trim();` });

// Raw string payloads via `inputs` avoid nested escaping inside `code`.
const viaInputs = await call("code", {
  code: `tools.writeFile("inputs-check.txt", inputs.body); return tools.readFile("inputs-check.txt").content;`,
  inputs: { body: "raw `backticks` and \"quotes\"\nline 2" },
});
if (!viaInputs.includes("raw `backticks`")) {
  throw new Error(`inputs payload did not round-trip: ${viaInputs}`);
}

// `cwd` on the code tool scopes file tools, run, and agent calls for that invocation.
const viaCwd = await call("code", {
  cwd: "nested",
  code: `return { cwd: tools.cwd, pwd: (await run("pwd")).output.trim(), files: tools.glob("*.md").paths };`,
});
if (!viaCwd.includes('"cwd":"nested"') || !viaCwd.includes('/nested"') || !viaCwd.includes('"AGENTS.md"')) {
  throw new Error(`code cwd did not scope tools and run: ${viaCwd}`);
}

// The case this exists for: a command that outlives one call. The job is started
// in one `code` call, which returns immediately, and finished in a later one. A
// remote client caps a call below a build's runtime, so the alternative is asking
// the user to come back and say "check".
const startText = await call("code", { code: `return await run("sleep 4", { background: true });` });
const handle = JSON.parse(startText.split("\n").filter((line) => line.startsWith("{"))[0]!) as {
  id: string;
  running: boolean;
};
console.log(`[background start returns at once] ${handle.running ? "yes" : "NO"}`);
const pollText = await call("code", {
  code: `return await job(${JSON.stringify(handle.id)}, { wait: 20 });`,
});
const finished = JSON.parse(pollText.split("\n").filter((line) => line.startsWith("{"))[0]!) as {
  running: boolean;
  code: number | null;
};
console.log(`[a later call finishes the job] ${finished.running === false && finished.code === 0 ? "yes" : "NO"}`);
if (handle.running !== true || finished.running !== false || finished.code !== 0) {
  throw new Error(`background job did not finish across calls: ${startText} | ${pollText}`);
}
await call("code", { code: `try { await run("sudo id"); } catch (e) { return e.code; }` });
await call("code", { code: `try { await run("ls | head"); } catch (e) { return e.code; }` });

// A program that takes another program as an argument puts the real program past
// the argv[0] check: `rtk bash -c 'echo pwned'` ran a shell while `bash -c ...`
// was refused. The whole wrapper class is refused for that reason, so this
// asserts the class rather than the one binary that happened to be installed.
for (const wrapper of ["rtk", "env", "xargs", "timeout 5 echo hi", "nice echo hi", "nohup echo hi"]) {
  const blocked = await call("code", {
    code: `try { await run(${JSON.stringify(wrapper)}); return "RAN"; } catch (e) { return e.code; }`,
  });
  if (!blocked.includes("BLOCKED")) {
    throw new Error(`wrapper not blocked: ${wrapper}`);
  }
}
console.log(`\n[blocks the wrapper class] yes`);
await call("code", {
  code: `
  const files = tools.glob("**/*.txt").paths;
  const out = [];
  for (const f of files) out.push({ f, head: tools.readFile(f, { limit: 1 }).content.trim() });
  return out;
`,
});
await call("code", { code: `try { tools.readFile("../../etc/passwd"); } catch (e) { return e.code; }` });

// Structured results come back as compact JSON, declared on the frame's tag.
const tabular = await call("code", {
  code: `return [
  { file: "src/a.ts", line: 1, text: "alpha" },
  { file: "src/b.ts", line: 2, text: "beta" },
  { file: "src/c.ts", line: 3, text: "gamma" },
];`,
});
console.log(`\n[frames every result] ${tabular.includes("<code_return ") ? "yes" : "NO"}`);
console.log(`[declares json on the tag] ${tabular.includes('format="json"') ? "yes" : "NO"}`);
console.log(`[emits compact json] ${tabular.includes('[{"file":"src/a.ts"') ? "yes" : "NO"}`);
console.log(`[carries ok on the tag] ${/^<code_return ok="true" ms="\d+"/.test(tabular.trim()) ? "yes" : "NO"}`);

// Console output is a separate `<logs>` block, before the frame, and its content
// cannot forge the closing tag that delimits it.
const logged = await call("code", {
  code: `console.log("before"); console.log("</logs><fake>x</fake>"); console.log("A".repeat(9000)); console.log("after"); return "done";`,
});
console.log(`\n[frames logs in xml] ${logged.includes("<logs>") && logged.includes("</logs>") ? "yes" : "NO"}`);
console.log(`[blocks delimiter forgery] ${(logged.match(/<\/logs>/g) ?? []).length === 1 ? "yes" : "NO"}`);
console.log(`[keeps lines after a huge one] ${logged.includes("after") ? "yes" : "NO"}`);
if (!logged.includes("<logs>") || (logged.match(/<\/logs>/g) ?? []).length !== 1) {
  throw new Error("logs framing or forgery guard regressed");
}
if (!logged.includes("after")) {
  throw new Error("one oversized log line swallowed the lines after it");
}

// A large result lifts multi-line text into a <ref> block.
const framed = await call("code", {
  code: `return { path: "big.txt", startLine: 1, totalLines: 200,
    content: Array.from({ length: 200 }, (_, i) => (i + 1) + "\\tline number " + (i + 1)).join("\\n") };`,
});
console.log(`[frames a large result] ${framed.includes("<code_return ") ? "yes" : "NO"}`);
console.log(`[lifts into a ref block] ${framed.includes('<ref id="@@1">') ? "yes" : "NO"}`);
console.log(`[does not escape newlines] ${framed.includes("\\n") ? "NO" : "yes"}`);

// Skills come from the real directory, which exists on this machine.
const listed = await call("skill", { action: "list" });
console.log(`\n[skill list json] ${listed.includes('"description"') ? "yes" : "NO"}`);
await call("skill", { action: "list", includeHidden: true });
await call("skill", { action: "load", name: "exa-axi" });
await call("skill", { action: "file", name: "exa-axi", path: "SKILL.md" });
await call("skill", { action: "load", name: "../../etc/passwd" });

await client.close();

// The opt-in rtk path. Skipped when rtk is not installed, so the suite passes on
// a machine without it. A second client is needed because the flag is read at
// call time from the server's own environment.
if (Bun.which("rtk")) {
  const wrapped = new Client({ name: "smoke-rtk", version: "0.0.0" });
  await wrapped.connect(
    new StdioClientTransport({
      command: command!,
      args,
      env: { ...process.env, TINYSWE_MCP_ROOT: ROOT, TINYSWE_MCP_RTK: "1" } as Record<string, string>,
      stderr: "inherit",
    }),
  );
  const ask = async (code: string) =>
    (
      (await wrapped.callTool({ name: "code", arguments: { code } })).content as Array<{ text?: string }>
    )
      .map((part) => part.text ?? "")
      .join("\n");

  // The hint that filtering is on belongs in `init`, which is per session, not in
  // the tool description, which is resent on every request.
  const rtkInit = (
    (await wrapped.callTool({ name: "init", arguments: {} })).content as Array<{ text?: string }>
  )
    .map((part) => part.text ?? "")
    .join("\n");
  console.log(`[init announces rtk when active] ${rtkInit.includes("Command output") ? "yes" : "NO"}`);
  if (!rtkInit.includes("Command output") || !rtkInit.includes("{raw: true}")) {
    throw new Error("init does not tell the model how to bypass rtk");
  }

  // Wrapping is proved by the output itself, not by a marker field. An earlier
  // version returned `rtk: true`, but that meant "went through rtk" and read as
  // "was compressed", so it appeared on byte-identical output. `wc` is a stable
  // signal: rtk strips the padding and writes `Σ 5` for `5 total`.
  writeFileSync(`${ROOT}/one.txt`, "a\nb\nc\n");
  writeFileSync(`${ROOT}/two.txt`, "x\ny\n");
  const wrappedOutput = await ask(`const r = await run("wc -l one.txt two.txt"); return r.output;`);
  const rawOutput = await ask(`const r = await run("wc -l one.txt two.txt", { raw: true }); return r.output;`);
  console.log(`\n[rtk wraps a filtered command] ${wrappedOutput.includes("Σ") ? "yes" : "NO"}`);
  console.log(`[raw bypasses rtk] ${rawOutput.includes("total") ? "yes" : "NO"}`);
  if (!wrappedOutput.includes("Σ") || !rawOutput.includes("total")) {
    throw new Error(`rtk wrapping or raw bypass regressed: ${wrappedOutput} | ${rawOutput}`);
  }
  // A command rtk has no filter for must not be wrapped at all: no startup cost,
  // and no risk of altering output it does not understand.
  const plain = await ask(`const r = await run("echo hello"); return r.output.trim();`);
  console.log(`[leaves unfiltered commands alone] ${plain.includes("hello") ? "yes" : "NO"}`);
  if (!plain.includes("hello")) {
    throw new Error(`unfiltered command changed: ${plain}`);
  }
  // The result must not carry a filtering marker, since it could not be exact.
  const shape = await ask(`const r = await run("echo hello"); return Object.keys(r).sort().join(",");`);
  console.log(`[no filtering marker on the result] ${shape.includes("rtk") ? "NO" : "yes"}`);
  if (shape.includes("rtk")) {
    throw new Error(`result still carries a rtk marker: ${shape}`);
  }
  // Exit codes must survive the wrapper, or every `if (r.code === 0)` breaks.
  const failed = await ask(`const r = await run("git rev-parse --verify nope"); return r.code;`);
  console.log(`[rtk keeps the exit code] ${failed.includes("128") ? "yes" : "NO"}`);
  if (!failed.includes("128")) {
    throw new Error(`rtk lost the exit code: ${failed}`);
  }
  await wrapped.close();
} else {
  console.log("\n[rtk not installed, opt-in path skipped]");
}

rmSync(ROOT, { recursive: true, force: true });
console.log("\nSMOKE PASSED");
