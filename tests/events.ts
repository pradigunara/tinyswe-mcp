/**
 * The event sink is a side channel for a viewer, so these tests check that it
 * reports every tool, stays silent when unconfigured, and never breaks a call.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The workspace root is resolved once, at module load. Setting it after a static
// import would leave the tests writing into this repository, which is exactly
// what happened the first time: a stray a.txt appeared at the repo root. So the
// environment is set first and the module is imported dynamically afterwards.
const ROOT = mkdtempSync(join(tmpdir(), "tinyswe-events-"));
process.env.TINYSWE_MCP_ROOT = ROOT;
delete process.env.TINYSWE_MCP_EVENT_LOG;
delete process.env.TINYSWE_EVENT_LOG;

const { runCode } = await import("../src/sandbox.ts");

let failures = 0;

function check(label: string, condition: boolean, detail = ""): void {
  if (condition) {
    console.log(`  ok   ${label}`);
  } else {
    failures++;
    console.log(`  FAIL ${label}${detail ? `  ${detail}` : ""}`);
  }
}

function readEvents(path: string): Array<Record<string, unknown>> {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

// --- 1. Every tool reports itself, with a duration and an outcome ---
{
  const log = join(ROOT, "events-1.jsonl");
  process.env.TINYSWE_EVENT_LOG = log;

  const result = await runCode(`
    tools.writeFile("a.txt", "alpha\\nbeta\\n");
    tools.readFile("a.txt");
    tools.glob("*.txt");
    tools.grep("alpha", { path: "." });
    tools.listDir(".");
    await run("true");
    const handle = await run("true", { background: true });
    await job(handle.id, { wait: 10 });
  `);
  check("the code call itself succeeded", result.ok, JSON.stringify(result.error ?? {}));

  // Guard the mistake this test made once: writing into the checkout instead of
  // the temporary root would pass every other check here while polluting the repo.
  const written = readFileSync(join(ROOT, "a.txt"), "utf8");
  check("tools wrote inside the temporary root", written.includes("alpha"));

  const events = readEvents(log);
  const tools = events.map((event) => event.tool as string);
  for (const expected of ["writeFile", "readFile", "glob", "grep", "listDir", "run"]) {
    check(`reports ${expected}`, tools.includes(expected), JSON.stringify(tools));
  }
  check(
    "every event carries ms and ok",
    events.every((event) => typeof event.ms === "number" && typeof event.ok === "boolean"),
    JSON.stringify(events[0] ?? {}),
  );
  check(
    "every event carries a short target",
    events.every((event) => typeof event.target === "string" && (event.target as string).length <= 90),
  );

  const read = events.find((event) => event.tool === "readFile");
  check("readFile reports a character count", typeof read?.detail === "string" && read.detail.includes("ch"), String(read?.detail));

  const command = events.find((event) => event.tool === "run");
  check("run reports an exit code", command?.detail === "exit 0", String(command?.detail));

  // `glob` and `grep` return objects, not the bare arrays they returned when the
  // summary was written. Reading `.length` off the object gave `undefined`, and
  // every activity line in the viewer read "undefined paths" for two releases.
  const globDetail = events.find((event) => event.tool === "glob");
  check("glob reports a path count", globDetail?.detail === "1 paths", String(globDetail?.detail));
  const grepDetail = events.find((event) => event.tool === "grep");
  check("grep reports a hit count", grepDetail?.detail === "1 hits", String(grepDetail?.detail));

  // A background start has no exit code, so the summary must say `started` rather
  // than read a field that is not there.
  const startEvent = events.find((event) => event.tool === "run" && event.detail === "started");
  check("a background start reports started", startEvent !== undefined, JSON.stringify(events.map((e) => `${e.tool}=${e.detail}`)));
  const jobEvent = events.find((event) => event.tool === "job");
  check("job reports its outcome", jobEvent?.detail === "exit 0", String(jobEvent?.detail));

  // The guard for the whole class: a summary is for a human reading one line, so
  // it must never contain the word `undefined`. That is what a shape change looks
  // like when it is not caught here.
  const withDetail = events.filter((event) => typeof event.detail === "string" && event.detail !== "");
  check(
    "no summary says undefined",
    withDetail.every((event) => !(event.detail as string).includes("undefined")),
    JSON.stringify(withDetail.map((event) => `${event.tool}=${event.detail}`)),
  );
}

// --- 2. A failing tool is reported as a failure, and still throws to the caller ---
{
  const log = join(ROOT, "events-2.jsonl");
  process.env.TINYSWE_EVENT_LOG = log;

  const result = await runCode(`
    try { tools.readFile("missing.txt"); } catch (e) { return e.code; }
  `);
  check("the sandbox caught the error", result.ok && result.result === "NOT_FOUND", String(result.result));

  const failed = readEvents(log).find((event) => event.tool === "readFile");
  check("the failure is reported", failed?.ok === false, JSON.stringify(failed));
  check("the failure names its code", failed?.detail === "NOT_FOUND", String(failed?.detail));
}

// --- 2b. Primary TINYSWE_MCP_EVENT_LOG env var works (alongside legacy TINYSWE_EVENT_LOG) ---
{
  const log = join(ROOT, "events-mcp-prefixed.jsonl");
  delete process.env.TINYSWE_EVENT_LOG;
  process.env.TINYSWE_MCP_EVENT_LOG = log;

  const result = await runCode(`return tools.grep("alpha", { glob: "*.txt", filesOnly: true });`);
  check("TINYSWE_MCP_EVENT_LOG records events", result.ok && readEvents(log).some((e) => e.tool === "grep" && e.detail === "1 files"), JSON.stringify(result));
  delete process.env.TINYSWE_MCP_EVENT_LOG;
}

// --- 3. Unconfigured means silent, not broken ---
{
  delete process.env.TINYSWE_EVENT_LOG;
  const result = await runCode(`return tools.listDir(".").entries.length;`);
  check("tools still work with no sink", result.ok, JSON.stringify(result.error ?? {}));
}

// --- 4. An unwritable path disables the sink instead of failing the call ---
{
  process.env.TINYSWE_EVENT_LOG = join(ROOT, "no-such-directory", "events.jsonl");
  const result = await runCode(`return tools.listDir(".").entries.length;`);
  check("an unwritable sink does not break the tool", result.ok, JSON.stringify(result.error ?? {}));
}

rmSync(ROOT, { recursive: true, force: true });

if (failures) {
  console.log(`\n${failures} EVENT CHECK(S) FAILED`);
  process.exit(1);
}
console.log("\nEVENT TESTS PASSED");
