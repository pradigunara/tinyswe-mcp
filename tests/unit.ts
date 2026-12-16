/**
 * Direct behavioral test of the tool layer, without MCP transport.
 *
 * ROOT is read when workspace.ts loads, so the env var is set before any import
 * of the tool modules.
 */
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";

const ROOT = "/tmp/mcpws-ts";
process.env.TINYSWE_MCP_ROOT = ROOT;

rmSync(ROOT, { recursive: true, force: true });
mkdirSync(`${ROOT}/sub`, { recursive: true });
writeFileSync(`${ROOT}/notes.txt`, "alpha\nbeta\ngamma\nbeta\n");
writeFileSync(`${ROOT}/sub/app.ts`, "const x = 1;\nconsole.log(x);\n");
symlinkSync("/etc/passwd", `${ROOT}/escape_link`);

const { runCommand, runTempBase, clampTimeout, DEFAULT_TIMEOUT, MAX_TIMEOUT } = await import("../src/command.ts");
const { editFile, glob, grep, listDir, readFile, writeFile } = await import("../src/tools.ts");
const { runCode, formatCodeResult } = await import("../src/sandbox.ts");
const { ToolError, configureRoot } = await import("../src/workspace.ts");

configureRoot(ROOT);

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

console.log("\n== run: no shell ==");
{
  const prevXdg = process.env.XDG_RUNTIME_DIR;
  const fakeXdg = `${ROOT}/xdg-runtime`;
  mkdirSync(fakeXdg, { recursive: true, mode: 0o700 });
  try {
    process.env.XDG_RUNTIME_DIR = fakeXdg;
    check("runTempBase prefers owned XDG_RUNTIME_DIR", runTempBase() === fakeXdg, runTempBase());
    process.env.XDG_RUNTIME_DIR = `${ROOT}/does-not-exist`;
    check("runTempBase falls back when XDG_RUNTIME_DIR is missing", runTempBase() !== `${ROOT}/does-not-exist`, runTempBase());
    delete process.env.XDG_RUNTIME_DIR;
    check("runTempBase falls back to tmpdir when XDG_RUNTIME_DIR is unset", runTempBase().length > 0);
  } finally {
    if (prevXdg === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = prevXdg;
  }
}
const echo = await runCommand("echo hello");
check("runs a single command", echo.code === 0 && echo.output.includes("hello"), echo.output);
check("reports argv", echo.argv.join(" ") === "echo hello", JSON.stringify(echo.argv));

// Colour codes are noise to a model, so they are removed before the result is
// encoded. A tool honouring a forced --color=always is the usual source.
const colored = await runCommand("rg --color=always beta notes.txt");
check("strips ANSI colour from output", !colored.output.includes("\u001b"), JSON.stringify(colored.output.slice(0, 80)));
check("keeps the text around the colour", colored.output.includes("beta"), JSON.stringify(colored.output));

const quoted = await runCommand('printf %s "a b"');
check("tokenizes quoted arguments", quoted.output.trim() === "a b", JSON.stringify(quoted.output));
const escapedQuote = await runCommand('printf %s "Fix \\"bug\\" and \\\\"');
check("unescapes \\\" and \\\\ inside double quotes", escapedQuote.output === 'Fix "bug" and \\', JSON.stringify(escapedQuote.output));
const regexEscape = await runCommand('printf %s "\\d+"');
check("keeps non-quote backslashes literal in double quotes", regexEscape.output === "\\d+", JSON.stringify(regexEscape.output));
const singleLiteral = await runCommand(`printf %s 'a\\"b'`);
check("keeps single quotes strictly literal", singleLiteral.output === 'a\\"b', JSON.stringify(singleLiteral.output));

// Pre-split argv skips tokenization completely, so shell metacharacters and
// mixed quotes pass through verbatim without manual escaping.
const arrayArgv = await runCommand(["printf", "%s", 'line1\n"quoted" & $HOME | *.ts']);
check(
  "accepts pre-split string[] argv without quoting",
  arrayArgv.code === 0 && arrayArgv.output === 'line1\n"quoted" & $HOME | *.ts',
  JSON.stringify(arrayArgv),
);
await expectThrow("rejects empty argv array", () => runCommand([]), "BAD_ARGUMENT");
await expectThrow("blocks forbidden program in argv array", () => runCommand(["sudo", "id"]), "BLOCKED");

// Per-command environment variables without mutating the parent process.
const withEnv = await runCommand(["bun", "-e", "process.stdout.write(process.env.TINYSWE_TEST_VAR ?? '')"], {
  env: { TINYSWE_TEST_VAR: "hello-env" },
});
check("passes per-command env vars", withEnv.code === 0 && withEnv.output === "hello-env", JSON.stringify(withEnv));
check("does not leak per-command env into parent", process.env.TINYSWE_TEST_VAR === undefined);
await expectThrow(
  "rejects malformed env var key",
  () => runCommand(["echo", "ok"], { env: { "BAD=KEY": "1" } }),
  "BAD_ARGUMENT",
);

// Stdin input passed directly without temp files.
const withInput = await runCommand(["cat"], { input: "alpha\nbeta\n" });
check("feeds stdin via input option", withInput.code === 0 && withInput.output === "alpha\nbeta\n", JSON.stringify(withInput));

// Background jobs also accept string[] argv and env.
const bgEnv = await runCode(
  `const j = run(["bun", "-e", "process.stdout.write(process.env.BG_TOKEN ?? '')"], { background: true, env: { BG_TOKEN: "bg-ok" } }); return await job(j.id, { wait: 10 });`,
);
check(
  "background run supports string[] argv and env",
  bgEnv.ok && (bgEnv.result as { code?: number; output?: string })?.code === 0 && (bgEnv.result as { output?: string })?.output === "bg-ok",
  JSON.stringify(bgEnv),
);

// The whole point of dropping the shell: these are rejected as argv, not parsed.
await expectThrow("rejects semicolon chaining", () => runCommand("echo hi; sudo id"), "BAD_ARGUMENT");
await expectThrow("rejects && chaining", () => runCommand("echo hi && id"), "BAD_ARGUMENT");
await expectThrow("rejects pipes", () => runCommand("ls | head"), "BAD_ARGUMENT");
await expectThrow("rejects redirects", () => runCommand("echo x > out.txt"), "BAD_ARGUMENT");
await expectThrow("rejects command substitution", () => runCommand("echo $(id -un)"), "BAD_ARGUMENT");
await expectThrow("rejects backticks", () => runCommand("echo `id -un`"), "BAD_ARGUMENT");
await expectThrow("rejects glob expansion", () => runCommand("ls *.txt"), "BAD_ARGUMENT");

// Quoted shell metacharacters are literal data, because no shell ever sees them.
// The check used to run on the raw string, so a quoted alternation or regex was
// rejected and `run` could not express `rg 'a|b'`, `find -name '*.ts'`, or a
// lookbehind. Nothing is expanded here, so a quoted `|` is just a character.
const quotedPipe = await runCommand("echo 'a|b'");
check("allows a quoted pipe", quotedPipe.output.trim() === "a|b", quotedPipe.output.trim());
const quotedGlob = await runCommand("echo '*.ts'");
check("allows a quoted glob", quotedGlob.output.trim() === "*.ts", quotedGlob.output.trim());
const quotedParen = await runCommand("echo '(?<=x)y'");
check("allows a quoted lookbehind", quotedParen.output.trim() === "(?<=x)y", quotedParen.output.trim());
// Unquoted operators are still refused: that is the confusing case the guard exists for.
await expectThrow("still rejects an unquoted pipe", () => runCommand("ls | head"), "BAD_ARGUMENT");
await expectThrow("still rejects an unquoted redirect", () => runCommand("echo x > f"), "BAD_ARGUMENT");
await expectThrow("still rejects an unquoted glob", () => runCommand("ls *.txt"), "BAD_ARGUMENT");

await expectThrow("blocks sudo as argv[0]", () => runCommand("sudo id"), "BLOCKED");
await expectThrow("blocks shell re-entry", () => runCommand("sh -c id"), "BLOCKED");
await expectThrow("blocks env wrapper", () => runCommand("env FOO=1 id"), "BLOCKED");
await expectThrow("blocks find -exec", () => runCommand("find . -name x -exec id +"), "BLOCKED");
await expectThrow("blocks dd to raw disk", () => runCommand("dd if=/dev/zero of=/dev/sda"), "BLOCKED");
await expectThrow("rejects cwd escape", () => runCommand("ls", { cwd: "/etc" }), "ESCAPES_ROOT");

const allowed = await runCommand("rm -rf sub");
check("allows ordinary rm -rf", allowed.code === 0, allowed.output);
mkdirSync(`${ROOT}/sub`, { recursive: true });
writeFileSync(`${ROOT}/sub/app.ts`, "const x = 1;\nconsole.log(x);\n");

const timed = await runCommand("sleep 100", { timeout: 1 });
check("kills on timeout", timed.timedOut && timed.ms < 4000, `ms=${timed.ms}`);

// The sandbox budget caps a `run` that asks for more time than the call has.
const capped = await runCommand("sleep 100", { timeout: 600, cap: 1 });
check("clamps a run to the sandbox budget", capped.timedOut && capped.ms < 4000, `ms=${capped.ms}`);
check("clampTimeout honours the cap", clampTimeout(600, 2) === 2, String(clampTimeout(600, 2)));
check("clampTimeout ignores a zero cap", clampTimeout(5, 0) === 5, String(clampTimeout(5, 0)));
check(
  "clampTimeout defaults to the configured default",
  clampTimeout(undefined) === DEFAULT_TIMEOUT,
  `${clampTimeout(undefined)} vs ${DEFAULT_TIMEOUT}`,
);
check("clampTimeout respects the ceiling", clampTimeout(MAX_TIMEOUT + 1000) === MAX_TIMEOUT, String(clampTimeout(MAX_TIMEOUT + 1000)));

const missing = await runCommand("definitely-not-a-real-binary-xyz");
check("reports a missing binary", missing.code === 127, `${missing.code} ${missing.output}`);

console.log("\n== file tools ==");
const read = readFile("notes.txt", { offset: 2, limit: 2 });
check("reads a line range unnumbered by default", read.content === "beta\ngamma" && read.startLine === 2, JSON.stringify(read.content));
const numberedRead = readFile("notes.txt", { offset: 2, limit: 2, numbered: true });
check(
  "numbers lines without width padding when numbered:true",
  numberedRead.content.startsWith("2\t") && numberedRead.content.includes("3\tgamma"),
  JSON.stringify(numberedRead.content),
);

await expectThrow("rejects ../ escape", () => readFile("../../etc/passwd"), "ESCAPES_ROOT");
await expectThrow("rejects symlink escape (read)", () => readFile("escape_link"), "ESCAPES_ROOT");
await expectThrow("rejects symlink escape (write)", () => writeFile("escape_link", "pwned"), "ESCAPES_ROOT");
await expectThrow("rejects missing file", () => readFile("nope.txt"), "NOT_FOUND");

const written = writeFile("deep/new/thing.txt", "created");
check("creates parent dirs", written.bytes === 7, JSON.stringify(written));

await expectThrow("edit rejects missing match", () => editFile("notes.txt", "zzz", "yyy"), "NO_MATCH");
await expectThrow("edit rejects ambiguous match", () => editFile("notes.txt", "beta", "BETA"), "AMBIGUOUS_MATCH");

const edited = editFile("notes.txt", "alpha", "ALPHA");
check("edit replaces unique match and reports line span", edited.replaced === 1 && edited.startLine === 1 && edited.endLine === 1, JSON.stringify(edited));
const all = editFile("notes.txt", "beta", "BETA", { replaceAll: true });
check("edit replaces all and reports bounding line span", all.replaced === 2 && all.startLine === 2 && all.endLine === 4, JSON.stringify(all));

writeFileSync(`${ROOT}/crlf.txt`, "first\r\nsecond\r\n");
try {
  editFile("crlf.txt", "first\nsecond", "FIRST\nSECOND");
  check("edit NO_MATCH hints on CRLF mismatch", false, "did not throw");
} catch (error) {
  const err = error as { code?: string; message?: string };
  check("edit NO_MATCH hints on CRLF mismatch", err.code === "NO_MATCH" && Boolean(err.message?.includes("CRLF")), String(err.message));
}

writeFileSync(`${ROOT}/indent.txt`, "function f() {\n    return 1;\n}\n");
try {
  editFile("indent.txt", "function f() {\n  return 1;\n}", "function f() {\n  return 2;\n}");
  check("edit NO_MATCH hints on whitespace/indentation drift", false, "did not throw");
} catch (error) {
  const err = error as { code?: string; message?: string };
  check(
    "edit NO_MATCH hints on whitespace/indentation drift",
    err.code === "NO_MATCH" && Boolean(err.message?.includes("line 1")),
    String(err.message),
  );
}

const listed = listDir(".");
check("lists dirs first", listed.entries[0]?.type === "dir", JSON.stringify(listed.entries[0]));
const matched = glob("**/*.txt");
check("globs recursively", matched.paths.some((p) => p.includes("deep/new/thing.txt")), JSON.stringify(matched));
check("a complete glob is not truncated", matched.truncated === false, JSON.stringify(matched));

const hits = grep("console\\.log", {});
check("greps across subdirs", hits.matches.some((h) => h.path.includes("sub/app.ts")), JSON.stringify(hits));
check("a complete grep is not truncated", hits.truncated === false, JSON.stringify(hits));
const fixedHits = grep("console.log(x)", { fixed: true });
check("greps literally when fixed", fixedHits.matches.length === 1, JSON.stringify(fixedHits));

// Smart case, the way `rg -S` works. The default used to be case-sensitive, which
// reads as a silent miss: a lowercase pattern matched only lowercase occurrences,
// and nothing distinguished that from "no matches". Uppercase in the pattern still
// means exact, which matters where `cardpack` and `CardPack` are different names.
writeFileSync(`${ROOT}/case.txt`, "CardPack\ncardpack\nCARDPACK\n");
const smartLower = grep("cardpack", { path: `${ROOT}/case.txt` });
check("a lowercase pattern ignores case", smartLower.matches.length === 3, JSON.stringify(smartLower.matches));
const smartUpper = grep("CardPack", { path: `${ROOT}/case.txt` });
check("an uppercase pattern is exact", smartUpper.matches.length === 1, JSON.stringify(smartUpper.matches));
const forcedSensitive = grep("cardpack", { path: `${ROOT}/case.txt`, ignoreCase: false });
check("ignoreCase:false forces exact", forcedSensitive.matches.length === 1, JSON.stringify(forcedSensitive.matches));
const forcedInsensitive = grep("CARDPACK", { path: `${ROOT}/case.txt`, ignoreCase: true });
check("ignoreCase:true forces any case", forcedInsensitive.matches.length === 3, JSON.stringify(forcedInsensitive.matches));
// A regex containing an uppercase class counts as having uppercase, so it stays
// exact: `[A-Z]ARDPACK` matches only `CARDPACK`, not `CardPack`.
const upperClass = grep("[A-Z]ARDPACK", { path: `${ROOT}/case.txt` });
check("a pattern with uppercase stays exact", upperClass.matches.length === 1, JSON.stringify(upperClass.matches));

// A glob with no slash filters by file name at any depth, the way `rg -g '*.ts'`
// does. Matching it against the whole relative path meant `*.ts` only matched
// files directly in the base directory, so a nested tree returned nothing:
// reported as `grep('pack', {path: 'lucia', glob: '*.ts'})` -> 0 hits while the
// same search found 22 files. Silently empty is the worst failure mode here,
// because the model reports "no matches" and moves on.
const nested = grep("console\\.log", { glob: "*.ts" });
check("a bare glob matches at any depth", nested.matches.length >= 1, JSON.stringify(nested));
const anchored = grep("console\\.log", { glob: "**/*.ts" });
check("a slashed glob still matches on the path", anchored.matches.length >= 1, JSON.stringify(anchored));
const wrongType = grep("console\\.log", { glob: "*.md" });
check("a non-matching glob still filters", wrongType.matches.length === 0, JSON.stringify(wrongType));

// `glob` takes several patterns and a leading `!` negates, the way `rg -g` does.
// The last pattern that matches decides, so a later include can rescue a file an
// earlier negation removed, and the reverse. Every case below was checked against
// ripgrep 13 on the same tree.
const filters = `${ROOT}/filters`;
mkdirSync(`${filters}/lib`, { recursive: true });
mkdirSync(`${filters}/src/deep`, { recursive: true });
for (const file of ["top.ts", "lib/x.ts", "src/deep/low.ts", "!bang.ts", "readme.md"]) {
  writeFileSync(`${filters}/${file}`, "needle\n");
}
const filtered = (pattern: string | string[]) =>
  JSON.stringify(
    [...new Set(grep("needle", { path: filters, glob: pattern }).matches.map((m) => m.path))].sort(),
  );
// Paths come back relative to the workspace root, not to `path`, so the fixture
// directory is part of every expectation.
const TS = '["filters/!bang.ts","filters/lib/x.ts","filters/src/deep/low.ts","filters/top.ts"]';
check("a bare glob matches at any depth in the fixture", filtered("*.ts") === TS, filtered("*.ts"));
check("a lone negation excludes, not restricts", filtered("!*.ts") === '["filters/readme.md"]', filtered("!*.ts"));
check(
  "an include followed by a negation removes",
  filtered(["*.ts", "!lib/*"]) === '["filters/!bang.ts","filters/src/deep/low.ts","filters/top.ts"]',
  filtered(["*.ts", "!lib/*"]),
);
// Order matters: swapping the two puts the include last, so it wins and the
// excluded directory comes back. A model that reverses its patterns silently gets
// a different result, so the behaviour has to be the documented one.
check("reversing the order puts the include last", filtered(["!lib/*", "*.ts"]) === TS, filtered(["!lib/*", "*.ts"]));
check("a later negation wins", filtered(["*.ts", "!*.ts"]) === "[]", filtered(["*.ts", "!*.ts"]));
check("a later include wins", filtered(["!*.ts", "*.ts"]) === TS, filtered(["!*.ts", "*.ts"]));
// A slashed negation is anchored at the search root, so `!deep/*` excludes
// nothing here while the recursive form reaches the nested directory.
check("a slashed negation is root-anchored", filtered(["!deep/*"]).includes("src/deep/low.ts"), filtered(["!deep/*"]));
check(
  "a recursive negation reaches any depth",
  !filtered(["!**/deep/*"]).includes("src/deep/low.ts"),
  filtered(["!**/deep/*"]),
);
// `\!` keeps a file whose name really starts with `!` reachable. Bun.Glob reads
// a leading `!` as its own negation, so the escape has to survive into it.
check("an escaped bang is a literal", filtered("\\!bang.ts") === '["filters/!bang.ts"]', filtered("\\!bang.ts"));

// A capped result must say it is partial. Before this, 600 files reported exactly
// 500 paths and 500 hits with nothing to distinguish that from a real total, and
// an agent that counted results would have worked from a silent lie.
const many = `${ROOT}/many`;
mkdirSync(many, { recursive: true });
for (let i = 0; i < 600; i += 1) writeFileSync(`${many}/f${i}.txt`, "needle\n");
const cappedGlob = glob("*.txt", { path: many });
check("caps a large glob", cappedGlob.paths.length === 500, `paths=${cappedGlob.paths.length}`);
check("reports the glob as truncated", cappedGlob.truncated === true, JSON.stringify({ truncated: cappedGlob.truncated }));
const cappedGrep = grep("needle", { path: many });
check("caps a large grep", cappedGrep.matches.length === 500, `matches=${cappedGrep.matches.length}`);
check("reports the grep as truncated", cappedGrep.truncated === true, JSON.stringify({ truncated: cappedGrep.truncated }));

// A search respects .gitignore by default, the way `rg` does, so a build
// directory or agent scratch space does not spend the hit budget. `all: true` is
// the escape and must find what the default hides, or the default is a trap: an
// empty result would read as "not present" when the file is merely ignored.
const repo = `${ROOT}/repo`;
mkdirSync(`${repo}/src`, { recursive: true });
mkdirSync(`${repo}/.scratch`, { recursive: true });
writeFileSync(`${repo}/.gitignore`, ".scratch/\n");
writeFileSync(`${repo}/src/keep.ts`, "export const needleInSrc = 1;\n");
writeFileSync(`${repo}/.scratch/hidden.ts`, "export const needleInScratch = 1;\n");
writeFileSync(`${repo}/untracked.ts`, "export const needleUntracked = 1;\n");
const gitInit = Bun.spawnSync({ cmd: ["git", "init", "-q"], cwd: repo, stdout: "ignore", stderr: "ignore" });
check("test repo initialised", gitInit.exitCode === 0, `exit=${gitInit.exitCode}`);

const defaultSearch = grep("needle", { path: repo });
check("skips an ignored directory", !defaultSearch.matches.some((h) => h.path.includes(".scratch")), JSON.stringify(defaultSearch.matches));
check("keeps tracked files", defaultSearch.matches.some((h) => h.path.includes("src/keep.ts")), JSON.stringify(defaultSearch.matches));
// An untracked but not ignored file is still searchable, which is the difference
// between "respects gitignore" and "only searches committed files".
check("keeps untracked files", defaultSearch.matches.some((h) => h.path.includes("untracked.ts")), JSON.stringify(defaultSearch.matches));

const allSearch = grep("needle", { path: repo, all: true });
check("all:true finds ignored files", allSearch.matches.some((h) => h.path.includes(".scratch/hidden.ts")), JSON.stringify(allSearch.matches));
check("all:true still finds the rest", allSearch.matches.some((h) => h.path.includes("src/keep.ts")), JSON.stringify(allSearch.matches));

// `glob` must agree with `grep`, or the two tools in one API disagree about which
// files exist. Bun's glob does not read .gitignore, so this needed the same
// filter: a glob used to list a build directory that grep then refused to search.
mkdirSync(`${repo}/build`, { recursive: true });
writeFileSync(`${repo}/build/gen.ts`, "export const needleInBuild = 1;\n");
writeFileSync(`${repo}/.gitignore`, ".scratch/\nbuild/\n");
const globDefault = glob("**/*.ts", { path: repo });
check("glob skips ignored paths", !globDefault.paths.some((p) => p.includes("build/")), JSON.stringify(globDefault.paths));
check("glob keeps the rest", globDefault.paths.some((p) => p.includes("src/keep.ts")), JSON.stringify(globDefault.paths));
const globAll = glob("**/*.ts", { path: repo, all: true });
check("glob all:true lists ignored paths", globAll.paths.some((p) => p.includes("build/gen.ts")), JSON.stringify(globAll.paths));

// A slashless pattern is top-level only, which is standard glob: `*` does not
// cross `/`, and bash, Node, and Bun.Glob all agree. The trap is that an empty
// result then reads as "this file does not exist". Reported as
// `glob("*cardpack*")` returning `[]` while four files matched recursively.
writeFileSync(`${repo}/src/cards-admin.ts`, "export const cardsAdmin = 1;\n");
const shallow = glob("*cards*", { path: `${ROOT}/repo` });
check("a slashless glob stays top level", shallow.paths.length === 0, JSON.stringify(shallow));
check("and says a recursive pattern would match", shallow.hint?.includes("finds") === true, JSON.stringify(shallow));
const genuinelyAbsent = glob("*nothinghere*", { path: `${ROOT}/repo` });
check("no hint when nothing matches at any depth", genuinelyAbsent.hint === undefined, JSON.stringify(genuinelyAbsent));
const nonEmpty = glob("*.ts", { path: `${ROOT}/repo` });
check("no hint when the result is not empty", nonEmpty.hint === undefined, JSON.stringify(nonEmpty));
// The hinted pattern really does find them, or the hint would be a lie.
const hinted = glob("**/*cards*", { path: `${ROOT}/repo` });
check("the hinted pattern finds the files", hinted.paths.length > 0, JSON.stringify(hinted));
check(
  "glob and grep agree on the file set",
  JSON.stringify(globDefault.paths.sort()) ===
    JSON.stringify([...new Set(grep("needle", { path: repo }).matches.map((m) => m.path))].sort()),
  `glob=${JSON.stringify(globDefault.paths)} grep=${JSON.stringify([...new Set(grep("needle", { path: repo }).matches.map((m) => m.path))])}`,
);

// The result says when ignore rules were applied, so a model that suspects a
// missing file knows to retry with all:true instead of concluding it is absent.
check("reports that ignore rules applied", defaultSearch.ignored === true, JSON.stringify({ ignored: defaultSearch.ignored }));
check("all:true reports no filtering", allSearch.ignored === false, JSON.stringify({ ignored: allSearch.ignored }));

// An explicit path into an ignored directory wins. Returning nothing because
// `build/` is in .gitignore would read as "no matches" when the caller pointed at
// that directory on purpose.
const insideIgnored = grep("needle", { path: `${repo}/build` });
check("an explicit path inside an ignored dir is searched", insideIgnored.matches.length === 1, JSON.stringify(insideIgnored));
check("and is not reported as filtered", insideIgnored.ignored === false, JSON.stringify({ ignored: insideIgnored.ignored }));

// Outside a work tree there is no ignore file to consult, so the heuristic skip
// list is the fallback. It must not silently return nothing, and glob must agree.
const loose = grep("needle", { path: many });
check("searches outside a repository", loose.matches.length === 500, `matches=${loose.matches.length}`);
const nonRepo = `${ROOT}/non-repo`;
mkdirSync(`${nonRepo}/node_modules/pkg`, { recursive: true });
writeFileSync(`${nonRepo}/app.ts`, "export const ok = 1;\n");
writeFileSync(`${nonRepo}/node_modules/pkg/index.ts`, "export const ok = 2;\n");
const nonRepoGlob = glob("**/*.ts", { path: nonRepo });
check(
  "glob skips node_modules outside a repository just like grep",
  nonRepoGlob.paths.some((p) => p.endsWith("app.ts")) &&
    !nonRepoGlob.paths.some((p) => p.includes("node_modules")),
  JSON.stringify(nonRepoGlob.paths),
);

// Multi-repo root: searching from a non-git parent delegates nested git repos to git ls-files.
const multiParent = `${ROOT}/multi-parent`;
const nestedRepo = `${multiParent}/subrepo`;
mkdirSync(`${nestedRepo}/.next`, { recursive: true });
writeFileSync(`${nestedRepo}/.gitignore`, ".next/\n");
writeFileSync(`${nestedRepo}/src.ts`, "export const multiNeedle = 1;\n");
writeFileSync(`${nestedRepo}/.next/gen.ts`, "export const multiNeedle = 2;\n");
await runCommand("git init -q", { cwd: nestedRepo });
const multiGrep = grep("multiNeedle", { path: multiParent });
const multiGlob = glob("**/*.ts", { path: multiParent });
check(
  "multi-repo root respects nested repo .gitignore in grep",
  multiGrep.ignored === true &&
    multiGrep.matches.length === 1 &&
    multiGrep.matches[0]!.path.endsWith("subrepo/src.ts"),
  JSON.stringify(multiGrep),
);
check(
  "multi-repo root respects nested repo .gitignore in glob",
  multiGlob.ignored === true &&
    multiGlob.paths.some((p) => p.endsWith("subrepo/src.ts")) &&
    !multiGlob.paths.some((p) => p.includes(".next")),
  JSON.stringify(multiGlob),
);

console.log("\n== code sandbox ==");
const composed = await runCode(`
  const files = tools.glob("**/*.txt").paths;
  const results = [];
  for (const f of files) {
    try {
      const { content } = tools.readFile(f, { limit: 1 });
      results.push({ f, first: content.trim() });
    } catch (e) {
      results.push({ f, error: e.code });
    }
  }
  return results;
`);
check("composes tool calls", composed.ok && Array.isArray(composed.result) && (composed.result as unknown[]).length >= 2, formatCodeResult(composed));

const caught = await runCode(`
  try { tools.readFile("../../etc/passwd"); return "not blocked"; }
  catch (e) { return e.code; }
`);
check("surfaces typed error codes", caught.ok && caught.result === "ESCAPES_ROOT", JSON.stringify(caught.result));

const logged = await runCode(`console.log("visible", 42); return "done";`);
check("captures console output", logged.ok && logged.logs.some((l) => l.includes("visible 42")), JSON.stringify(logged.logs));

const loop = await runCode("while (true) {}", 1);
check("terminates runaway loop", loop.timedOut && loop.ms < 4000, `ms=${loop.ms}`);

const bareRun = await runCode(`const r = await run("echo bare-global"); return r.output.trim();`);
check("exposes run as a bare global", bareRun.ok && bareRun.result === "bare-global", JSON.stringify(bareRun.result));

const composedRun = await runCode(`
  const out = [];
  for (const f of tools.glob("**/*.ts").paths) {
    const r = await tools.run("wc -l " + f);
    out.push({ f, lines: r.output.trim() });
  }
  return out;
`);
check("composes run inside a loop", composedRun.ok && Array.isArray(composedRun.result), formatCodeResult(composedRun));

const thrown = await runCode(`throw new Error("boom");`);
check("reports thrown errors", !thrown.ok && thrown.error?.message === "boom", JSON.stringify(thrown.error));

const unawaitedObj = await runCode(`return { status: run("echo hi") };`);
check(
  "rejects unawaited Promise in returned object instead of silently returning {}",
  !unawaitedObj.ok &&
    unawaitedObj.error?.code === "BAD_ARGUMENT" &&
    unawaitedObj.error.message.includes("result.status"),
  JSON.stringify(unawaitedObj),
);
const unawaitedArr = await runCode(`return [run("echo hi")];`);
check(
  "rejects unawaited Promise in returned array",
  !unawaitedArr.ok &&
    unawaitedArr.error?.code === "BAD_ARGUMENT" &&
    unawaitedArr.error.message.includes("result[0]"),
  JSON.stringify(unawaitedArr),
);

const escaped = await runCode(`
  const { execSync } = await import("node:child_process");
  return execSync("id -un").toString().trim();
`);
check("documents that sandbox is not a boundary", escaped.ok, "worker has host access by design");

console.log("\n== agent ergonomics ==");
// 1. inputs payload avoids nested escaping
{
  const tricky = "const s = `hello \"world\" ${1 + 1}`;\n";
  const r = await runCode(
    `tools.writeFile("from-input.ts", inputs.src); return tools.readFile("from-input.ts").content;`,
    undefined,
    { src: tricky },
  );
  check("code binds inputs as raw strings without escaping", r.ok && r.result === tricky, JSON.stringify(r));
}

// 1b. `cwd` tool argument scopes file tools, run, background jobs, and AGENTS.md discovery
{
  mkdirSync(`${ROOT}/cwd-demo`, { recursive: true });
  writeFileSync(`${ROOT}/cwd-demo/AGENTS.md`, "# Cwd Demo\nScoped rule.\n");
  writeFileSync(`${ROOT}/cwd-demo/app.ts`, "export const answer = 42;\n");

  const scoped = await runCode(
    `
    const found = tools.glob("*.ts").paths;
    const read = tools.readFile(found[0]);
    const grepHit = tools.grep("answer").matches[0];
    const written = tools.writeFile("new.txt", "hi");
    const edited = tools.editFile("new.txt", "hi", "hello");
    const parentRead = tools.readFile("../notes.txt", { limit: 1 });
    const fg = await run("pwd");
    const bg = run("pwd", { background: true });
    let escaped = "OK";
    try { tools.readFile("../../etc/passwd"); } catch (e) { escaped = e.code; }
    return {
      cwd: tools.cwd,
      found,
      readPath: read.path,
      grepPath: grepHit?.path,
      writePath: written.path,
      editPath: edited.path,
      parentPath: parentRead.path,
      parentFirst: parentRead.content.trim(),
      fg: fg.output.trim(),
      bgId: bg.id,
      escaped,
    };
    `,
    undefined,
    undefined,
    "cwd-demo",
  );
  const s = scoped.result as Record<string, unknown>;
  check("code({ cwd }) succeeds and reports tools.cwd", scoped.ok && s?.cwd === "cwd-demo", JSON.stringify(scoped));
  check("code({ cwd }) round-trips glob/read/grep/write/edit paths relative to cwd",
    JSON.stringify(s?.found) === JSON.stringify(["app.ts"]) &&
    s?.readPath === "app.ts" &&
    s?.grepPath === "app.ts" &&
    s?.writePath === "new.txt" &&
    s?.editPath === "new.txt",
    JSON.stringify(s),
  );
  check("code({ cwd }) allows ../ inside workspace root while blocking escapes outside root",
    s?.parentPath === "../notes.txt" && String(s?.parentFirst).toLowerCase() === "alpha" && s?.escaped === "ESCAPES_ROOT",
    JSON.stringify(s),
  );
  check("code({ cwd }) runs commands in cwd", s?.fg === `${ROOT}/cwd-demo`, String(s?.fg));
  check("code({ cwd }) discovers nested AGENTS.md upfront", scoped.agents.some((b) => b.includes('path="cwd-demo/AGENTS.md"')), JSON.stringify(scoped.agents));

  // Background job started under cwd is pollable & listed from a later root-level code call with root-relative cwd.
  const polled = await runCode(
    `const done = await job(${JSON.stringify(s?.bgId)}, { wait: 10 }); const listed = await job(); return { out: done.output.trim(), entry: listed.find((j) => j.id === ${JSON.stringify(s?.bgId)}) };`,
  );
  const p = polled.result as { out?: string; entry?: { cwd?: string } };
  check("background job started under code({ cwd }) is pollable from root with root-relative cwd",
    polled.ok && p?.out === `${ROOT}/cwd-demo` && p?.entry?.cwd === "cwd-demo",
    JSON.stringify(polled),
  );

  // Invalid cwd values fail with typed ToolError codes.
  for (const [label, badCwd, expected] of [
    ["missing cwd", "no-such-dir", "NOT_FOUND"],
    ["file cwd", "notes.txt", "NOT_A_DIRECTORY"],
    ["escaping cwd", "../../etc", "ESCAPES_ROOT"],
    ["empty cwd", "", "BAD_ARGUMENT"],
  ] as const) {
    const res = await runCode("return 1;", undefined, undefined, badCwd);
    check(`code({ cwd }) rejects ${label} with ${expected}`, !res.ok && res.error?.code === expected, JSON.stringify(res.error));
  }
}

// 2. Atomic batch editFile, AMBIGUOUS_MATCH line numbers, NO_MATCH anchor hint, ToolError code:line
{
  writeFileSync(`${ROOT}/multi.ts`, "const a = 1;\nconst dup = 0;\nconst b = 2;\nconst dup = 0;\nconst c = 3;\n");
  const okBatch = editFile("multi.ts", [
    { old: "const a = 1;", new: "const a = 10;" },
    { old: "const c = 3;", new: "const c = 30;" },
  ]);
  check("atomic batch editFile applies all hunks", okBatch.replaced === 2 && okBatch.startLine === 1 && okBatch.endLine === 5, JSON.stringify(okBatch));

  const okObj = editFile("multi.ts", { old: "const b = 2;", new: "const b = 22;" });
  check("editFile accepts a single { old, new } object", okObj.replaced === 1 && readFile("multi.ts").content.includes("const b = 22;"), JSON.stringify(okObj));
  const okObjAll = editFile("multi.ts", { old: "const dup = 0;", new: "const dup = 7;", replaceAll: true });
  check("single-object editFile honors replaceAll", okObjAll.replaced === 2, JSON.stringify(okObjAll));
  editFile("multi.ts", { old: "const dup = 7;", new: "const dup = 0;", replaceAll: true });
  editFile("multi.ts", { old: "const b = 22;", new: "const b = 2;" });
  await expectThrow(
    "single-object editFile rejects malformed object",
    () => editFile("multi.ts", { old: "x" } as unknown as { old: string; new: string }),
    "BAD_ARGUMENT",
  );

  const beforeFail = readFile("multi.ts").content;
  let batchErr = "";
  try {
    editFile("multi.ts", [
      { old: "const a = 10;", new: "const a = 999;" },
      { old: "const b = 2;\nconst MISSING = 9;", new: "const b = 20;" },
    ]);
  } catch (e) {
    batchErr = e instanceof ToolError ? `${e.code}: ${e.message}` : String(e);
  }
  const afterFail = readFile("multi.ts").content;
  check("failed batch editFile leaves file untouched on disk", beforeFail === afterFail);
  check("failed batch editFile names failing hunk index and anchor line", batchErr.includes("edit[1]:") && batchErr.includes("first line matches at line 3"), batchErr);

  let ambigErr = "";
  try {
    editFile("multi.ts", "const dup = 0;", "const dup = 1;");
  } catch (e) {
    ambigErr = e instanceof ToolError ? e.message : String(e);
  }
  check("AMBIGUOUS_MATCH lists matching line numbers", ambigErr.includes("lines 2, 4"), ambigErr);

  const lineErr = await runCode(`const x = 1;\nconst y = 2;\ntools.editFile("multi.ts", "NO_SUCH_TEXT", "z");`);
  const renderedErr = formatCodeResult(lineErr);
  check("ToolError includes caller code line number", !lineErr.ok && renderedErr.includes("NO_MATCH (code:3):"), renderedErr);
}

// 3. Enhanced grep: context, maxPerFile, filesOnly, lockfile skip
{
  const gdir = `${ROOT}/grep-ergo`;
  mkdirSync(gdir, { recursive: true });
  writeFileSync(`${gdir}/src.ts`, "line1\nneedle alpha\nline3\nneedle beta\nline5\nneedle gamma\n");
  writeFileSync(`${gdir}/other.ts`, "top\nneedle delta\nbottom\n");
  writeFileSync(`${gdir}/uv.lock`, "needle lock1\nneedle lock2\n");

  const def = grep("needle", { path: gdir });
  check("grep skips lockfiles by default", def.ignored === true && !def.matches.some((m) => m.path.endsWith("uv.lock")), JSON.stringify(def.matches));

  const withAll = grep("needle", { path: gdir, all: true });
  check("grep all:true includes lockfiles", withAll.matches.some((m) => m.path.endsWith("uv.lock")), JSON.stringify(withAll.matches));

  const withGlob = grep("needle", { path: gdir, glob: "*.lock" });
  check("grep explicit include glob searches lockfiles", withGlob.matches.length === 2, JSON.stringify(withGlob.matches));

  const ctx = grep("delta", { path: gdir, context: 1 });
  check("grep context attaches before/after lines", ctx.matches[0]?.before?.[0] === "top" && ctx.matches[0]?.after?.[0] === "bottom", JSON.stringify(ctx.matches[0]));

  const capped = grep("needle", { path: gdir, maxPerFile: 1 });
  check("grep maxPerFile caps hits per file", capped.matches.length === 2, JSON.stringify(capped.matches));

  const maxTotal = grep("needle", { path: gdir, maxMatches: 2 });
  check(
    "grep maxMatches caps total hits and marks truncated",
    maxTotal.matches.length === 2 && maxTotal.truncated === true,
    JSON.stringify(maxTotal),
  );
  const exactTotal = grep("needle", { path: gdir, maxMatches: 4 });
  check(
    "grep maxMatches does not mark truncated when all matches fit",
    exactTotal.matches.length === 4 && exactTotal.truncated === false,
    JSON.stringify(exactTotal),
  );
  const filesOnlyCapped = grep("needle", { path: gdir, filesOnly: true, maxMatches: 1 });
  check(
    "grep maxMatches caps filesOnly paths and marks truncated",
    filesOnlyCapped.paths.length === 1 && filesOnlyCapped.truncated === true,
    JSON.stringify(filesOnlyCapped),
  );

  const filesOnly = grep("needle", { path: gdir, filesOnly: true });
  check("grep filesOnly returns matching paths only", filesOnly.paths.length === 2 && filesOnly.paths.every((p) => p.endsWith(".ts")), JSON.stringify(filesOnly));
}

// 4. Line-aware clip() with readFile offset
{
  const bigLines = Array.from({ length: 800 }, (_, i) => `line ${i + 1}: ${"x".repeat(60)}`).join("\n");
  writeFileSync(`${ROOT}/big-clip.txt`, bigLines);
  const clippedRead = readFile("big-clip.txt", { offset: 100, limit: 700 });
  check("clipped multi-line readFile reports omitted line range", /chars elided, lines \d+-\d+ of \d+/.test(clippedRead.content), clippedRead.content.slice(14900, 15200));
}

// 5. Auto-populated read-only node_modules cache symlink exception
{
  const fakeCache = `${ROOT}-fake-bun-cache`;
  rmSync(fakeCache, { recursive: true, force: true });
  mkdirSync(`${fakeCache}/pkg-a`, { recursive: true });
  writeFileSync(`${fakeCache}/pkg-a/index.d.ts`, "export declare const cachedType: string;\n");
  mkdirSync(`${ROOT}/node_modules`, { recursive: true });
  symlinkSync(`${fakeCache}/pkg-a`, `${ROOT}/node_modules/pkg-a`);
  symlinkSync("/etc/passwd", `${ROOT}/node_modules/evil`);

  const prevCacheEnv = process.env.BUN_INSTALL_CACHE_DIR;
  process.env.BUN_INSTALL_CACHE_DIR = fakeCache;
  try {
    const r = readFile("node_modules/pkg-a/index.d.ts");
    check("readFile follows node_modules symlink into package cache", r.path === "node_modules/pkg-a/index.d.ts" && r.content.includes("cachedType"), JSON.stringify(r));
    const ls = listDir("node_modules/pkg-a");
    check("listDir follows node_modules symlink into package cache", ls.path === "node_modules/pkg-a" && ls.entries.some((e) => e.name === "index.d.ts"), JSON.stringify(ls));
    const gr = grep("cachedType", { path: "node_modules/pkg-a" });
    check("grep follows node_modules symlink into package cache", gr.matches.length === 1 && gr.matches[0]!.path === "node_modules/pkg-a/index.d.ts", JSON.stringify(gr));
    const gl = glob("*.d.ts", { path: "node_modules/pkg-a" });
    check("glob follows node_modules symlink into package cache", gl.paths.includes("node_modules/pkg-a/index.d.ts"), JSON.stringify(gl));

    await expectThrow("writeFile still blocks node_modules cache symlink", () => writeFile("node_modules/pkg-a/out.txt", "no"), "ESCAPES_ROOT");
    await expectThrow("editFile still blocks node_modules cache symlink", () => editFile("node_modules/pkg-a/index.d.ts", "string", "number"), "ESCAPES_ROOT");
    await expectThrow("readFile still blocks node_modules symlink outside caches", () => readFile("node_modules/evil"), "ESCAPES_ROOT");
  } finally {
    if (prevCacheEnv === undefined) delete process.env.BUN_INSTALL_CACHE_DIR;
    else process.env.BUN_INSTALL_CACHE_DIR = prevCacheEnv;
    rmSync(fakeCache, { recursive: true, force: true });
  }
}

// --- Background jobs ---
// A remote client caps a call below what a build needs (the browser extension
// bridge stops at 30s), so a long command has to outlive the call and be polled.
// Each `runCode` below is a fresh worker, which is the property under test: the
// job's state is a directory, so a different process can read it.
console.log("\n== background jobs ==");
{
  const started = await runCode(`return await run("sleep 2", { background: true });`);
  const handle = started.result as { id?: string; pid?: number; running?: boolean };
  check(
    "starts a background job",
    started.ok && typeof handle?.id === "string" && handle?.running === true,
    JSON.stringify(started.result),
  );
  check("reports a pid", typeof handle?.pid === "number", String(handle?.pid));
  const id = handle.id!;

  const running = await runCode(`return await job(${JSON.stringify(id)}, { wait: 0 });`);
  const runningValue = running.result as { running?: boolean; code?: number | null };
  check(
    "reports a running job with no exit code yet",
    runningValue?.running === true && runningValue?.code === null,
    JSON.stringify(runningValue),
  );

  const finished = await runCode(`return await job(${JSON.stringify(id)}, { wait: 15 });`);
  const finishedValue = finished.result as { running?: boolean; code?: number | null };
  check(
    "waits in a later call and reports the exit code",
    finishedValue?.running === false && finishedValue?.code === 0,
    JSON.stringify(finishedValue),
  );

  // The default has to be long enough to be useful on its own: a caller that
  // omits `wait` should get a short job's result, not an immediate "running".
  const defaulted = await runCode(
    `const j = await run("sleep 2", { background: true }); return await job(j.id);`,
  );
  check(
    "waits by default",
    (defaulted.result as { running?: boolean; code?: number })?.running === false &&
      (defaulted.result as { code?: number })?.code === 0,
    JSON.stringify(defaulted.result),
  );

  // The property the whole design rests on: a `code` call that is killed must not
  // kill the job. A worker is terminated at the end of its call, so a job started
  // inside it is only safe because it is in its own session.
  const survivor = await runCode(`return await run("sleep 3", { background: true });`);
  const survivorId = (survivor.result as { id: string }).id;
  const killed = await runCode(`await job(${JSON.stringify(survivorId)}, { wait: 0 }); while (true) {}`, 1);
  check("a runaway call is still killed", killed.timedOut === true, JSON.stringify(killed.error ?? {}));
  const afterKill = await runCode(`return await job(${JSON.stringify(survivorId)}, { wait: 20 });`);
  check(
    "the job survives the killed call",
    (afterKill.result as { running?: boolean; code?: number })?.running === false &&
      (afterKill.result as { code?: number })?.code === 0,
    JSON.stringify(afterKill.result),
  );

  // A poll must never be the thing that gets killed: the wait is clamped to the
  // call budget, so a caller with 2s left gets an immediate "running" instead of
  // a TIMEOUT that loses an answer the job already had.
  const short = await runCode(`return await job(${JSON.stringify(survivorId)}, { wait: 30 });`, 2);
  check(
    "a poll is clamped to the call instead of being killed",
    short.ok && short.timedOut === false,
    JSON.stringify(short.error ?? short.result),
  );

  // Per-poll cap (TINYSWE_MCP_MAX_JOB_WAIT) returns { running: true } cleanly even
  // when the outer code call has a long timeout and the caller asks for a longer wait.
  const prevMaxWait = process.env.TINYSWE_MCP_MAX_JOB_WAIT;
  process.env.TINYSWE_MCP_MAX_JOB_WAIT = "1";
  try {
    const capStart = Date.now();
    const cappedPoll = await runCode(
      `const j = run("sleep 5", { background: true }); const state = await job(j.id, { wait: 30 }); await job(j.id, { kill: true }); return state;`,
      30,
    );
    const elapsed = Date.now() - capStart;
    const cappedState = cappedPoll.result as { running?: boolean; code?: number | null } | undefined;
    check(
      "TINYSWE_MCP_MAX_JOB_WAIT caps a single job poll before the call budget",
      cappedPoll.ok && cappedState?.running === true && cappedState?.code === null && elapsed < 3500,
      `elapsed=${elapsed}ms result=${JSON.stringify(cappedPoll.result ?? cappedPoll.error)}`,
    );
  } finally {
    if (prevMaxWait === undefined) delete process.env.TINYSWE_MCP_MAX_JOB_WAIT;
    else process.env.TINYSWE_MCP_MAX_JOB_WAIT = prevMaxWait;
  }

  const output = await runCode(
    `const j = await run("echo job-hello", { background: true }); return await job(j.id, { wait: 10 });`,
  );
  check(
    "captures output",
    String((output.result as { output?: string })?.output).includes("job-hello"),
    JSON.stringify(output.result),
  );

  // Large job logs (> 40 KB) are read via tail-seek without allocating the whole file.
  const bigOut = await runCode(
    `const j = run("bun -e \\"process.stdout.write('x'.repeat(60000) + 'TAIL_MARKER')\\"", { background: true }); return await job(j.id, { wait: 10 });`,
  );
  check(
    "tail-seeks large job output and keeps the end",
    (bigOut.result as { code?: number; output?: string })?.code === 0 &&
      String((bigOut.result as { output?: string })?.output).includes("TAIL_MARKER"),
    JSON.stringify(bigOut.result).slice(0, 200),
  );

  // job() lists workspace background jobs and job(id, { kill: true }) stops one.
  const sleeper = await runCode(`return run("sleep 60", { background: true });`);
  const sleeperId = (sleeper.result as { id: string }).id;
  const listedJobs = await runCode(`return await job();`);
  const entries = (listedJobs.result as Array<{ id: string; running: boolean; argv: string[] }>) ?? [];
  check(
    "job() lists background jobs including the running sleeper",
    Array.isArray(entries) && entries.some((e) => e.id === sleeperId && e.running === true),
    JSON.stringify(entries.slice(0, 3)),
  );
  const stopped = await runCode(`return await job(${JSON.stringify(sleeperId)}, { kill: true });`);
  const stoppedState = stopped.result as { running?: boolean; code?: number | null };
  check(
    "job(id, { kill: true }) stops a running job",
    stopped.ok && stoppedState?.running === false && stoppedState?.code !== null,
    JSON.stringify(stopped.result),
  );

  // Private 0o700 workspace-scoped jobsRoot.
  const { jobsRoot } = await import("../src/jobs.ts");
  const { statSync } = await import("node:fs");
  const jRoot = jobsRoot();
  check("jobsRoot has private 0o700 permissions", (statSync(jRoot).mode & 0o777) === 0o700, jRoot);

  const failed = await runCode(
    `const j = await run("git rev-parse --verify nope", { background: true }); return await job(j.id, { wait: 10 });`,
  );
  check("captures a non-zero exit code", (failed.result as { code?: number })?.code === 128, JSON.stringify(failed.result));

  // A missing program must finish the job rather than leaving it "running" for
  // ever, which is what an unhandled spawn error would do.
  const missing = await runCode(
    `const j = await run("definitely-not-a-program", { background: true }); return await job(j.id, { wait: 10 });`,
  );
  check("reports a missing program as 127", (missing.result as { code?: number })?.code === 127, JSON.stringify(missing.result));

  const cwd = await runCode(
    `const j = await run("pwd", { background: true, cwd: "." }); return await job(j.id, { wait: 10 });`,
  );
  check(
    "runs in the requested cwd",
    String((cwd.result as { output?: string })?.output).trim() === ROOT,
    JSON.stringify(cwd.result),
  );

  const unknown = await runCode(`try { await job("../../etc/passwd"); } catch (e) { return e.code; }`);
  check("rejects an unknown job id", unknown.result === "NOT_FOUND", JSON.stringify(unknown.result));

  const blocked = await runCode(`try { await run("sudo id", { background: true }); } catch (e) { return e.code; }`);
  check("validates before starting", blocked.result === "BLOCKED", JSON.stringify(blocked.result));

  const escaped = await runCode(`try { await run("pwd", { background: true, cwd: "/etc" }); } catch (e) { return e.code; }`);
  check("confines the job cwd", escaped.result === "ESCAPES_ROOT", JSON.stringify(escaped.result));
}

// --- The description is a type declaration, so it must stay true ---
// Two shipped bugs came from a model guessing a shape: `matches[].file` when every
// other tool said `path`, and an activity summary reading `.length` off a result
// that had become an object. The description now states every shape once, so this
// compares it against what the tools actually return. A shape that changes without
// the text changing fails here instead of in a caller's `undefined`.
{
  const { API_DOC } = await import("../src/api.ts");
  writeFileSync(`${ROOT}/probe.txt`, "probe line\n");
  const shapes = {
    readFile: readFile("probe.txt"),
    listDir: listDir("."),
    glob: glob("*.ts"),
    grep: grep("probe"),
  } as Record<string, object>;
  for (const [tool, result] of Object.entries(shapes)) {
    for (const key of Object.keys(result)) {
      check(`${tool} documents its "${key}" field`, API_DOC.includes(key), `missing from description`);
    }
  }
  // The nested shapes are the ones a caller gets wrong, because a top-level field
  // name looks right while the inner one does not.
  const entry = listDir(".").entries[0];
  if (entry) {
    for (const key of Object.keys(entry)) {
      check(`listDir documents an entry's "${key}"`, API_DOC.includes(key), "missing from description");
    }
  }
  const hit = grep("probe").matches[0];
  if (hit) {
    for (const key of Object.keys(hit)) {
      check(`grep documents a match's "${key}"`, API_DOC.includes(key), "missing from description");
    }
  }
  // Every code a caller can branch on has to be named, or the branch is a guess.
  for (const code of ["ESCAPES_ROOT", "NOT_FOUND", "NOT_A_FILE", "NOT_A_DIRECTORY", "IS_BINARY",
    "AMBIGUOUS_MATCH", "NO_MATCH", "BLOCKED", "TIMEOUT", "BAD_ARGUMENT"]) {
    check(`documents the ${code} code`, API_DOC.includes(code));
  }
  // A declared class would let `e instanceof ToolError` type check and then throw,
  // because the sandbox binds only `tools` and `run`.
  check("ToolError is an interface, not a class", API_DOC.includes("interface ToolError") && !API_DOC.includes("class ToolError"));

  // The background pair is new API, so it gets the same treatment: every field a
  // caller reads has to be named, and the rule that makes it usable has to be
  // stated where the model reads it.
  for (const key of ["id", "pid", "running", "code", "output", "ms"]) {
    check(`job documents its "${key}" field`, API_DOC.includes(key), "missing from description");
  }
  check("documents the background option", API_DOC.includes("background: true"));
  check("documents foreground run and job as async Promises", API_DOC.includes("Promise<{ code: number") && API_DOC.includes("Promise<{ id: string"));
  check("tells the model never to ask the user to check", API_DOC.includes("Never ask the user to check"));
  check("documents grep maxMatches", API_DOC.includes("maxMatches"));
  check("documents escaping hint on writeFile/editFile", API_DOC.includes("String.raw"));
  check("documents job per-call wait cap", API_DOC.includes("max 45s/call"));
}

console.log(`\n${failures === 0 ? "ALL PASSED" : `${failures} FAILURE(S)`}`);
process.exit(failures === 0 ? 0 : 1);
