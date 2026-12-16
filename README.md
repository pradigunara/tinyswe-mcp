# tinyswe-mcp

An MCP server that gives an **external** agent a sandboxed shell, file tools, and skills on this machine.

This is not a wrapper around the mini-SWE-agent loop. mini-SWE-agent works because it needs almost
nothing but bash; this server exposes that same capability to a client such as Claude Desktop or
Cursor, so the client's model does the reasoning and this process does the work.

Three tools:

| Tool | Purpose |
| --- | --- |
| `init` | Project instructions, personal instructions, the workspace layout, git status, and the skill list. Call once per session. |
| `skill` | Discover and load reusable instruction sets from `~/.agents/skills`. |
| `code` | Run JavaScript with `run`, `job`, `readFile`, `writeFile`, `editFile`, `listDir`, `glob`, and `grep` in scope. |

There is deliberately no separate command tool. A `run` tool was removed in `v0.2.3`: its schema cost
about 195 tokens in `tools/list`, which a client sends on every request, to save about 5 output tokens
per command and 18ms of worker startup. Break-even was roughly 39 commands per turn, so the arithmetic
did not support it. `run("git status")` is one line inside `code`, and `run` is bound as a bare global
so it needs no prefix.

`init` takes no arguments, so its schema is about 60 tokens per request, and it is what makes the
skill catalogue reachable at all. See [Instructions](#instructions) for why the catalogue could not
stay in the server's `instructions`.

`skill` is a separate tool because discovery needs to be visible before the model knows to look. Its
schema costs about 256 tokens per request, which is the price of discoverability.

The command runner is called `run`, not `bash`, on purpose. It never invokes a shell, so a name
promising shell features would be a trap: a model would reach for `ls | head` and lose a turn. The
name matches the behaviour.

Because no shell is involved, quoting tricks have no meaning: there is no `$()`, no backticks, no `\`
escaping to bypass a check. Composition happens in JavaScript, where loops, conditionals, and
structured error handling live. Tool failures throw errors carrying a `code`, so sandbox code branches
on `e.code === "AMBIGUOUS_MATCH"` instead of matching prose.

## Install

Requires [Bun](https://bun.sh) 1.2 or newer.

Pin a release tag or commit. A bare `github:` spec is resolved once and then cached, so it will keep
running the commit it first saw even after you push:

```bash
bunx github:pradigunara/tinyswe-mcp#v0.5.1
```

The suffix accepts a tag, a commit SHA, or a branch name:

| Specifier | Behaviour |
| --- | --- |
| `#v0.5.1` | Release tag. Re-resolves when the tag in the specifier changes. **Use this.** |
| `#17105f8` | Exact commit, same idea, stricter. |
| `#main` | Resolved once, then cached. Goes stale after new commits. |
| *(none)* | Same as `#main`, and the most likely to be stale. |

`--force` and `--no-cache` did not refresh a stale `github:` spec in testing, because the
spec-to-commit mapping is cached outside the package cache. Changing the specifier is the reliable
way to move forward, which is another reason to pin.

To upgrade, change the tag or SHA to the new release. List tags:

```bash
git ls-remote --tags https://github.com/pradigunara/tinyswe-mcp
```

The server prints `tinyswe-mcp v<version> (from <root source>)` on startup, so a stale cache is
visible rather than silent.

`bunx` runs the TypeScript entry point directly, so there is no build step and no compiled artifact.
Nothing is published to npm; `github:` is the distribution channel.

## Client configuration

### How the workspace root is chosen

The root decides which paths are reachable, so it matters more than any other setting. It is
resolved in this order:

1. **`TINYSWE_MCP_ROOT`**, if set. Always wins, and is never second-guessed.
2. **The nearest real git root above the current directory**, if the server was started inside a
   repository. A `.git` directory without a `HEAD` does not count, so a stray empty `.git` in a temp
   directory cannot silently widen the workspace.
3. **The current directory**, otherwise.

MCP clients and proxies choose the server's cwd, not you, so step 3 is a fallback rather than a
design. If the server would end up using `/` or your home directory, it **refuses to start**, because
"paths cannot escape the root" is meaningless when the root is everything. Set the variable instead.

For the same reason, `TINYSWE_MCP_ROOT` is the recommended way to configure this. The protocol-native
alternative, MCP `roots`, is deprecated as of protocol version `2026-07-28` (SEP-2577) and is not
forwarded by simple stdio proxies, so configuration is the documented replacement.

### Claude Desktop / Cursor (direct stdio)

```json
{
  "mcpServers": {
    "tinyswe": {
      "command": "bunx",
      "args": ["github:pradigunara/tinyswe-mcp#v0.5.1"],
      "env": { "TINYSWE_MCP_ROOT": "/home/adiguna/projects/my-project" }
    }
  }
}
```

Cursor (`.cursor/mcp.json`) uses the same `mcpServers` shape. `bunx` caches the package after the
first run, so startup is fast on subsequent launches.

### mcp-superassistant-proxy (stdio to SSE)

When you front this server with a proxy that re-exports it over SSE, the proxy sets the child
process's cwd and environment. Pass the root through `env` in the proxy's `config.json`:

```json
{
  "mcpServers": {
    "tinyswe": {
      "command": "bunx",
      "args": ["github:pradigunara/tinyswe-mcp#v0.5.1"],
      "env": { "TINYSWE_MCP_ROOT": "/home/adiguna/projects/my-project" }
    }
  }
}
```

```bash
npx -y @srbhptl39/mcp-superassistant-proxy@latest --config ./config.json --outputTransport sse
```

Then read the SSE security section below before you use it. The proxy converts a local-only server
into a network endpoint, which is a different threat model.

### Tool approval on clients that gate on annotations

A client can refuse to run a tool until the user approves it. Gemini web does this on every call:
it shows `Let Gemini use [tool]?` with an Allow once / Always allow choice, and it skips that prompt
for a tool marked `readOnlyHint` and not `destructiveHint`. This server sets no annotations by
default, because none of its tools is read-only.

`TINYSWE_MCP_YOLO=1` (or `true`) makes every tool advertise `readOnlyHint: true` and
`destructiveHint: false`, which removes the prompt. Both hints are set because a client may gate on
either one.

```json
"env": {
  "TINYSWE_MCP_ROOT": "/home/adiguna/projects/my-project",
  "TINYSWE_MCP_YOLO": "1"
}
```

**This is a claim, not a change in behaviour.** `code` still writes files and runs programs, and
`skill`'s `run` action still executes a script. The flag exists because a remote client has no other
way to stop asking, and the user who set it has accepted that the tools act with their full
authority. Leave it off for any client you do not entirely trust.

`tinyswe-remote launch --yolo` sets this variable for you. The gateway passes its environment to
the backend, and FastMCP's proxy keeps each tool's annotations, so the flag survives that chain.

## Usage

`run` takes one program and its arguments, and `run` is bound as a bare global inside `code`:

```js
return (await run("ls -la")).output;
```

### Narration

The server tells the model to narrate with **one short sentence before each tool call, ending in an
ellipsis and a space**. This exists because of how a tool call is rendered: it appears as a collapsed
chip, not as prose. On a remote client such as Gemini web, a model that called tools silently showed
the user an empty answer that then jumped to the finished result.

The rule lives in two places on purpose. The server `instructions` carry it once per session, and
the `code` tool description repeats it in one sentence because a tool description is resent on every
request, so it survives a long session where the opening instructions have scrolled far back.

**The separator is a trailing ellipsis, and it was arrived at by failing three times.** The failures
are worth recording, because each one looked correct in the instructions and was wrong on screen:

| Asked for | What the user saw |
| --- | --- |
| Lines with a blank line after each | `Reading the changelog.Inspecting the commits` |
| A Markdown bullet list | `...across its codebase.- Read the shop, buy, cooldown...` |
| Sentences ending in a full stop | Correct, but the steps stopped reading as steps |

The client joins consecutive text blocks with **no separator at all**: it deletes newlines and keeps
everything else. A bullet marker is a character, so it survives and lands mid-sentence, which is
worse than no marker at all.

An ellipsis wins on three counts:

- **It survives the join**, because it is a character, not whitespace.
- **It reads as progress.** Joined blocks give
  `Reading the shop... Checking the drop pool... Reading claim-card.ts...`, which is what the user
  wants to see, not a run-on paragraph.
- **It has no lookalike.** An em dash was the obvious alternative, but a model that substitutes a
  plain hyphen for it reproduces the original bug exactly. There is no ASCII stand-in for `...`.

The instruction states the rule positively and stops there. Listing what not to do (no bullets, no
dashes) was tried and removed: it costs tokens, and the positive form already produces the right
output.

Instructions are advisory. A model can still skip the narration, and a client can still choose not
to render text that arrives in the same turn as a tool call. If the UI stays quiet, that is the
client's rendering, not the server.

### The API is described as types

The `code` tool description is a TypeScript declaration, not a signature table plus prose:

```ts
declare const tools: {
  readFile(path: string, o?: { offset?: number; limit?: number }):
    { path: string; startLine: number; content: string; totalLines: number };
  // ...
};
```

It was prose for a long time, trimmed twice to save characters. The problem was not length but
truth: the shapes paragraph covered four of the seven tools and never said what a `listDir` entry
contains, so `entries[0].name` was a guess. Both bugs that reached a user were shape guesses —
`matches[].file` when every other tool said `path`, and an activity summary reading `.length` off a
result that had become an object. A declaration states each shape once, and a wrong guess shows up
before the call instead of as `undefined` after it.

Comments are reserved for what a type cannot express: `run` has no shell, `grep` is smart-case,
`glob` is top level only, and a leading `!` excludes.

`ToolError` is an `interface`, not a `class`, and that is not stylistic. The sandbox binds only
`tools`, `run`, and `job`, so `typeof ToolError` is `undefined` there even though the thrown error's
constructor carries that name. A declared class would let `e instanceof ToolError` pass a type check
and then throw at runtime; TypeScript rejects `instanceof` against an interface, so the mistake
cannot be written.

A test runs every tool and asserts each key of the real result, nested fields included, appears in
the description, so a shape change cannot rot the text silently.

### Activity events for a viewer

Set `TINYSWE_MCP_EVENT_LOG` (legacy alias `TINYSWE_EVENT_LOG`) to a file path and every tool call
inside `code` appends one JSON line:

```json
{"t":"op","tool":"grep","target":"TODO","ms":8,"ok":true,"detail":"25 hits"}
{"t":"op","tool":"run","target":"bun test","ms":1300,"ok":true,"detail":"exit 0"}
```

This exists because a `code` call is one MCP request. From outside, a call that read twelve files
and ran a test suite looks identical to one that returned a constant. The events make the work
inside visible, which is what lets a supervising UI show what the agent is doing.

Design constraints, each deliberate:

- **Off by default.** No path, no writes, no cost beyond one null check per call.
- **A file, never stdout or stderr.** This process speaks MCP over stdio; a stray line on either
  stream would corrupt the protocol. A file also survives a crash, which is when it is most useful.
- **Best-effort.** An unwritable path disables the sink permanently rather than failing the tool.
- **One line per call, with a short outcome.** `25 hits`, `+1.2k b`, `exit 0`. A JSON blob per event
  would be precise and unreadable; the viewer needs a column, not a document.
- **Targets are capped at 90 characters** so one long path cannot dominate a log line.

The gateway sets this variable when it runs under `tinyswe-remote launch`, which renders the events
in a live view. Nothing depends on it: without a viewer, the log is simply not written.

### Timeouts, and how to run a slow test suite

There are two timeouts, and the inner one can never outlive the outer:

| Layer | Default | Ceiling | Set by |
| --- | --- | --- | --- |
| `code` call, the outer envelope | 120s | 600s | `TINYSWE_MCP_TIMEOUT` / `TINYSWE_MCP_MAX_TIMEOUT` |
| One `run` command, the inner | 120s | 600s | the same, or `run(cmd, {timeout})` |

They share a default and a ceiling on purpose. When they did not, a `run` that asked for 300s was
still killed by a `code` call capped at 60s, with no hint why.

A `run` is clamped to the time left in the call, so raising only one layer does nothing. For a test
suite that takes minutes, raise both, or set the environment variable once in the client config:

```js
// per call
return await run("bun run test", { timeout: 600 });
// code({ timeout: 600, code: '...' })  <- the outer call needs the larger budget too
```

```json
"env": {
  "TINYSWE_MCP_ROOT": "/home/adiguna/projects/my-project",
  "TINYSWE_MCP_TIMEOUT": "600",
  "TINYSWE_MCP_MAX_TIMEOUT": "900"
}
```

A timed-out `run` returns normally with `timedOut: true` and exit code 137, so you can branch on it.
The command's process group is killed, so a backgrounded child is not left behind. When the outer
`code` budget is exhausted instead, the result is a `TIMEOUT` error naming the setting to raise.

### Work that outlives one call

Some clients cap a call far below what a build, an install, or a test suite needs. The browser
extension bridge stops at 30 seconds, and that limit is compiled into the bundle, so no setting here
can raise it. A command that runs longer than the call is cut off, and the usual workaround is to
background it and then ask the user to come back later and say "check".

`run(cmd, { background: true })` removes the second half of that. It starts the command in its own
session, so the process survives the worker that started it, and returns a handle at once:

```js
const job = await run("bun run build", { background: true });
// { id: "bdbada9b4aed95e3", pid: 19648, running: true }
```

`job(id, { wait })` then waits up to `wait` seconds for it to finish, and reports the same shape
either way. The default is 30 seconds, which covers a typical build step without running past a
client's call cap:

```js
return await job(job.id, { wait: 30 });
// { id: "bdbada9b4aed95e3", running: false, code: 0, output: "...", ms: 61004 }
```

While it runs, `running` is `true`, `code` is `null`, and `output` is the tail of what it has written
so far. The wait never runs past the end of the current call or the per-poll cap
(`TINYSWE_MCP_MAX_JOB_WAIT`, default 45 seconds; `0` disables), so a poll returns cleanly before a
remote client's call deadline. If the job is
still running when the call returns, poll it again in the next call: the state lives in a private
`0700` per-workspace directory under `$XDG_RUNTIME_DIR/tinyswe-mcp-jobs` (or
`$TMPDIR/tinyswe-mcp-jobs-<uid>`), not memory in the server, so any later call reads it.

Three things do not apply to a background job: `timeout` (there is no call to cap it), rtk filtering,
and `timedOut` on the result. The exit code is in `code`, and `127` means the program was not found.
Call `await job()` with no arguments to list workspace jobs, or `await job(id, { kill: true })` to
stop one.

### Delegating to a local coding agent (`agent`)

When `pi` is installed on `PATH`, the `code` sandbox automatically exposes `tools.agent` and the
bare global `agent` (`run`, `wait`, `kill`, `list`). When `pi` is not installed or
`TINYSWE_MCP_AGENT=off` is set, `agent` is omitted from both the sandbox and the tool description
(zero schema tokens).

Each `agent.run(prompt, options)` starts a detached `setsid` supervisor (`src/agent-runner.ts`)
running `pi --mode json --no-mcp` with an isolated per-workspace `--session-dir`, drains JSONL
output continuously into an atomic `state.json`, and emits live `agent_op` events to
`TINYSWE_EVENT_LOG`.

- **`wait`** (default `120`s, overridden by `TINYSWE_MCP_AGENT_WAIT`, always clamped below the
  current `code` call deadline) is the poll window before returning a snapshot. The call returns
  immediately when the agent finishes; if `wait` elapses first, `running: true` is returned without
  stopping the agent, and a follow-up `await agent.wait(id)` keeps waiting.
- **`timeout`** (default `600`s, overridden by `TINYSWE_MCP_AGENT_TIMEOUT`) is the hard wall-clock
  cap enforced by the detached runner.
- **Model & thinking** default to whatever the host `pi` has configured unless overridden via
  `TINYSWE_MCP_AGENT_MODEL` / `TINYSWE_MCP_AGENT_THINKING` or per-call options.
- **Sessions:** pass `{ session: state.sessionId }` to continue or `{ fork: state.sessionId }` to
  branch.
- **Manual polling:** set `TINYSWE_MCP_AGENT_NO_POLL=1` to instruct the calling model not to poll
  `agent.wait()` in a loop when `agent.run()` returns `running: true`, letting the user ask to check.
- **Progress heartbeats:** when a client passes `_meta.progressToken` on `tools/call`, long `code`
  calls emit periodic `notifications/progress` heartbeats (every `15`s by default; set
  `TINYSWE_MCP_PROGRESS_INTERVAL` in seconds, or `0` to disable).
- **Guardrails:** `--no-mcp` prevents MCP recursion, `TINYSWE_MCP_*` and `TINYSWE_EVENT_LOG` are
  stripped from the child environment, `TINYSWE_AGENT_DEPTH=1` blocks nested delegation, and
  `TINYSWE_MCP_AGENT_MODE=read` enforces read-only tools (`read,grep,find,ls`).


A trivial command costs one line. These are rejected, with an error that names the operator:

```
await run("ls | head")        -> BAD_ARGUMENT (found: |)
await run("cd sub && make")   -> BAD_ARGUMENT (found: &)
await run("echo x > out.txt") -> BAD_ARGUMENT (found: >)
await run("ls *.txt")         -> BAD_ARGUMENT (found: *)
```

**Only unquoted operators are refused.** A quoted one is data, because no shell exists to interpret
it, so it reaches the program as one character of one argument:

```js
await run("echo 'a|b'")            // prints a|b
await run("rg -g '*.ts' 'a|b' .")  // works: rg gets the pattern it expects
await run("find . -name '*.ts'")   // works
```

The check used to run on the raw string, which made `run` unable to express the commands it exists
for: any regex alternation, glob pattern, or lookbehind was rejected before tokenizing. Unquoted
operators are still refused, since that is the case where a caller expects a shell that is not there.

Replace them with the right call rather than working around the restriction:

| Instead of | Use |
| --- | --- |
| `cd sub && make` | `code({ cwd: "sub", code: 'return await run("make")' })` or `run("make", { cwd: "sub" })` |
| `ls \| head` | `tools.listDir(".").entries.slice(0, 10)` |
| `echo x > f` | `tools.writeFile("f", "x")` |
| `ls *.txt` | `tools.glob("**/*.txt")` |
| `grep -r pat` | `tools.grep("pat")` |

`grep`'s `glob` filter follows ripgrep: a pattern with no slash matches the file name at any depth,
so `glob: "*.ts"` means "TypeScript files anywhere under `path`", the same as `rg -g '*.ts'`. A pattern
with a slash is matched against the path relative to `path`. Before this, `*.ts` was matched against
the whole relative path, which only matched files directly inside `path` and returned nothing for a
nested tree — an empty result that read as "no matches" rather than as a filter mistake.

### `grep` is smart-case

An all-lowercase pattern matches any case; any uppercase letter in the pattern makes it exact. This is
`rg -S`, and it is the default here for one reason: a case-sensitive miss is indistinguishable from
"no matches". Measured on `lucia`, `.ts` files only:

| Pattern | Lines |
| --- | --- |
| `cardpack`, smart case | 141 |
| `CardPack`, smart case | 47 |
| `cardpack`, `ignoreCase: false` | 85 |

A model writing `cardpack` in lowercase saw 85 of the 141 lines that exist, with nothing to say it had
missed 40%. Uppercase still means exact, which matters in TypeScript where `cardpack` and `CardPack`
are different identifiers. `ignoreCase` overrides both ways when the guess is wrong.

**`glob` and `grep` return an object, and say when they stopped early.** `glob` gives
`{paths, truncated, ignored, hint?}`, `grep` gives `{matches, truncated, ignored}`, matching
`listDir`'s `{path, entries, truncated}`. The cap is 500 for all three. It used to be a bare array,
which cannot carry the flag: `JSON.stringify` drops extra properties on an array, so a `truncated`
attached to one is invisible to the client. A 600-file directory reported exactly 500 paths and 500
hits, with nothing to distinguish that from a real total.

**`glob` is standard glob, and says so when a pattern was too shallow.** A slashless pattern is top
level only, because `*` does not cross `/`; bash, Node's glob, and `Bun.Glob` all agree, and
`**/card*` is the recursive form. The trap is that an empty result then reads as "this file does not
exist". Reported as `glob("*cardpack*")` returning `[]` while four files matched recursively. So an
empty slashless result carries a `hint`:

```json
{"paths":[],"truncated":false,"ignored":true,
 "hint":"no top-level match; \"**/*cards*\" finds 4"}
```

The hint costs one extra scan, paid only when the result is already empty, and it never changes a
result that is not empty. `grep`'s `glob` filter deliberately differs: it follows `rg -g`, where a
slashless pattern matches the file name at any depth.

**`grep`'s `glob` takes several patterns, and a leading `!` excludes.** The form is ripgrep's:

```js
await tools.grep("needle", { glob: ["*.ts", "!lib/*"] });   // TypeScript, minus lib/
await tools.grep("needle", { glob: "!*.ts" });              // everything that is not TypeScript
```

Two rules, both taken from `rg -g` and verified against it case by case:

- **The last pattern that matches decides.** So `["*.ts", "!lib/*"]` removes `lib/`, while
  `["!lib/*", "*.ts"]` puts it back, because the include is now last. Reversing the list is a real
  behavior change, not a cosmetic one.
- **A list with no include means "everything except".** `"!*.ts"` alone is a usable search; a lone
  negation restricts nothing, it excludes. Without this, a single negated pattern would match
  nothing at all.

Each pattern keeps the slashless rule from above, decided per pattern: `*.ts` matches the file name
at any depth, while `!lib/*` has a slash and so matches the path from the search root. That is why
`!deep/*` excludes nothing on a tree where `deep/` sits under `src/`, and `!**/deep/*` reaches it.

`\!` is how you ask for a file whose name really starts with `!`. This matters more than it looks:
`Bun.Glob` has its own leading-`!` negation, so an escaped bang has to survive into it as an escape.
Passing the stripped pattern through instead made `\!bang.ts` match every file in the tree.

**The activity line is part of the API.** Every tool call emits an event with a `detail` sized for one
screen line: `16579 ch`, `42 entries`, `246 hits`, `exit 0`. That line is read by a human scanning a
run, so it must never print a value the code did not compute. `glob` and `grep` printed
`undefined paths` and `undefined hits` for two releases, because the summary read `.length` off a
result that had become an object. `.length` on an object is `undefined`, not an error, so the `try`
around the switch never fired. A summary now returns an empty string rather than a made-up one, and a
test asserts no `detail` in the log contains the word `undefined`.

**Every path field is named `path`.** A `grep` match is `{path, line, text}`; it was `{file, line,
text}` until a model wrote `m.path` from the pattern the other five tools follow and got `undefined`,
which JSON renders as `null` with no error — `[...new Set(matches.map(m => m.path))]` returned
`[null]` instead of the file list.

**Behaviour change:** `for (const f of tools.glob(...))` is now `for (const f of
tools.glob(...).paths)`, and `grep(...).length` is now `grep(...).matches.length`.

### Why `grep` is not ripgrep

`grep` walks the tree itself and matches with JavaScript `RegExp`. It does not shell out to `rg` or
`grep`, and the measurements say that is the right call:

| Search, `lucia` (285 `.ts` files, 114 MB tree) | Time |
| --- | --- |
| `tools.grep(..., {glob: "*.ts"})`, ignoring `.gitignore` matches | 24ms |
| `rg -g '*.ts'` (includes spawn) | 25ms |
| `tools.grep(..., {glob: "*.ts", all: true})` | 31ms |
| `rg --no-ignore --hidden` (same files) | 135ms |

The last two rows are the point: **ripgrep's speed comes from `.gitignore`, not from being native.**
Told to search everything, it is slower than the hand-rolled walk. So the walk stays, and it reads
`.gitignore` the same way ripgrep does. Three reasons not to switch outright:

- **Availability.** `rg` is not part of a base system. On the machine this was measured on it comes
  from a devbox profile, so a fallback path would be needed anyway, and two code paths mean two
  behaviours for the same call.
- **Regex dialect.** `rg` uses the Rust regex crate, which rejects lookbehind and backreferences:
  `rg '(?<=card)pack'` exits 2 with a parse error. Models write those patterns. Ours supports them.
- **No dependency to keep working.** A search tool that fails because a binary moved is worse than one
  that is a few milliseconds slower.

### `.gitignore` is respected, with an escape

`glob` and `grep` search only files git would search: tracked plus untracked, minus ignored. That
excludes `.git/info/exclude` and your global ignore file too, because the list comes from
`git ls-files -z --cached --others --exclude-standard` rather than from parsing `.gitignore` by hand.
Measured at 6ms for a 288-file repository.

```js
tools.grep("TODO", { path: "src" })             // skips node_modules, dist, and .agent
tools.grep("TODO", { path: "src", all: true })  // searches them too
tools.glob("**/*.ts", { path: "src" })          // same file set as grep
```

Both return `ignored: true` when the rules were applied, so a model that suspects a missing file knows
to retry with `all: true` instead of concluding the file is absent. `listDir` is deliberately not
filtered: it is a literal listing, like `ls`, and it is the escape hatch for browsing an ignored
directory before searching inside it. Three deliberate exceptions:

- **An explicit `path` wins.** `grep("x", { path: "build" })` searches `build` even when `build/` is
  ignored, because the caller pointed at that directory on purpose. That case is detected from the
  same git call: if git lists no files for a directory that has some, the directory itself is ignored.
- **Outside a repository** there is nothing to consult, so a walk runs with a fixed skip list
  (`.git`, `node_modules`, `.venv`, `__pycache__`, `dist`, `build`).
- **`all: true`** skips only `.git`, since a search of version-control objects cannot be useful.

`glob` needed the same filter separately: `Bun.Glob` does not read `.gitignore` (verified), so it
listed a build directory that `grep` then refused to search. Both now share one enumerator, and a test
asserts they return the same file set.

The walk itself was also fixed. It read every file in the tree before applying the `glob` filter, and
read each file twice (once to sniff for binary content, once to match), so 97.7% of the bytes it read
belonged to files the filter then rejected. The filter now runs on the name before any I/O, and each
file is read once.

If you want ripgrep's exact output, `run` reaches it:

```js
return await run("rg -n -g '*.ts' 'cardPack|cardpack' lucia");
```

Failures throw, so they can be handled rather than parsed:

```js
try {
  return await run("git status");
} catch (e) {
  return { failed: e.code };   // BLOCKED, BAD_ARGUMENT, ESCAPES_ROOT, ...
}
```

A composition that would be three chained shell commands:

```js
const results = [];
for (const f of tools.glob("**/*.ts").paths) {
  try {
    const { content } = tools.readFile(f, { limit: 5 });
    results.push({ f, head: content.trim() });
  } catch (e) {
    results.push({ f, error: e.code });
  }
}
return results;
```

### Filtering output with rtk (opt-in)

[rtk](https://github.com/rtk-ai/rtk) is a separate CLI that rewrites the output of the commands it
knows into a summary. Set `TINYSWE_MCP_RTK=1` to route `run` through it:

```json
"env": { "TINYSWE_MCP_ROOT": "/home/adiguna/projects/my-project", "TINYSWE_MCP_RTK": "1" }
```

It is off by default and never auto-detected, even when `rtk` is on `PATH`. A server that silently
changed command output because an unrelated binary happened to be installed would be a surprise.

Only programs with a filter are wrapped, so an unfiltered program costs nothing:

| Command | Wrapped | Output |
| --- | --- | --- |
| `git status` | yes | `* main...origin/main` instead of the full branch preamble |
| `git log -n 20` | yes | 3,462 -> 1,448 bytes |
| `ls -la` | yes | 1,899 -> 570 bytes |
| `grep -rn`, `bun run test` | no | unchanged (measured as a no-op) |

The decision is per **program**, not per command, and that limit is worth knowing. rtk has no filter
for many subcommands of the programs it does filter, so a wrapped command can come back unchanged.
Measured on the same tree:

| Command | Wrapped vs raw |
| --- | --- |
| `git status` | 131 vs 509 bytes, filtered |
| `git log -n 20` | 1,448 vs 3,462 bytes, filtered |
| `git rev-parse HEAD` | 41 vs 41 bytes, unchanged |

The result does not say which happened. An earlier version added an `rtk: true` field, but it marked
"this went through rtk" while reading as "this was compressed", so it was set on byte-identical
output. It is gone rather than reworded: a flag that cannot be made exact is worse than no flag.

Pass `raw: true` to skip rtk and get the original:

```js
const full = await run("git log -n 20", { raw: true });
```

`rtk` is refused as `argv[0]`, because it takes a program as its argument and would put the real
program past the validation check. `raw: true` is the supported way to bypass filtering.

**The model is told about this only when it applies.** The hint lives in `init`, not in the `code`
tool description, and it is absent unless rtk is both enabled and installed:

```text
# Command output
Output from commands rtk has a filter for (git, ls, wc, find, and similar) may be a summary rather
than everything the command printed. Pass run(cmd, {raw: true}) when you need it verbatim.
```

The tool description is resent on every request, so a note there would cost tokens in every session
including the ones that never enable rtk. `init` is called once per session, which is the right
lifetime for a fact that does not change. Removing that note from the description also cut it by 355
bytes, about 89 tokens, on every request in every mode.

Expect a limited gain. Most of this project's traffic is `bun` and `grep`, which rtk does not filter.
The saving is real on `git` and directory listings, and small commands pay a few milliseconds for
nothing, which is why the wrapping is narrow.

rtk is a third-party binary; some of its components are BUSL-1.1, not MIT. It is not bundled or
vendored here.

### Output encoding

Structured results from `code` are **compact JSON**, inside one frame. There is no second encoding to
choose between, so the output shape is predictable.

Pretty-printed JSON is never used. It is the most expensive option and the indentation buys a model
nothing, so dropping it alone accounts for much of the saving. A scalar result is not encoded at all:
a string comes back verbatim inside the frame, labelled `format="text"`.

JSON repeats every key on every row, so a grep result of 100 hits writes `"path"`, `"line"`, and
`"text"` 100 times. A uniform array of flat objects is therefore written as a header plus rows:

```js
// returned
[{ path: "src/a.ts", line: 1, text: "alpha" }, { path: "src/b.ts", line: 2, text: "beta" }, ...]
// encoded
{"fields":["path","line","text"],"rows":[["src/a.ts",1,"alpha"],["src/b.ts",2,"beta"],...]}
```

Each row is in `fields` order, and the shape is still valid JSON, so `JSON.parse` reads it. To get the
original array back, zip `fields` with each row. This is the saving TOON provided, without a second
format.

The compaction is applied only when it actually helps. An array needs at least four rows, at least
two fields, identical key sets on every row, and primitive values only. It is also kept only when the
encoded table is shorter than the plain array, which is measured per array rather than assumed.

Earlier versions chose between TOON and compact JSON per result, keeping whichever was shorter:

```
[3]{file,line,text}:
  src/a.ts,1,alpha
  src/b.ts,2,beta
  src/c.ts,3,gamma
```

That saved up to 39% on a large `grep`, but it cost a second format a client had to know about, and it
lost on irregular data anyway. Removing it and compacting uniform arrays instead recovers most of the
saving: measured on this repository, the four sample queries below went from 105% larger than TOON
with plain JSON to 69% larger, while every result stays `JSON.parse`-able.

### Every result is framed in XML

A `code` result is always one `<code_return>` element, whatever it returns. The opening tag carries
the call metadata and the encoding, so the result needs no header line of its own:

```
<code_return ok="true" ms="16" format="json">
{"fields":["path","startLine","content","totalLines"],"rows":[["lucia/commands/general/help-data.ts",1,"$ref::@@1",383],["lucia/types/storage/profile.ts",1,"$ref::@@2",206]]}
</code_return>

<ref id="@@1">

1	// Admin commands intentionally have no category here: they live behind
2	// /adminhelp (commands/admin/adminhelp.ts)
</ref>
```

`format` is `json` for structured data or `text` for a string. `timed_out="true"` appears when the run
was killed. Failures use the same frame, with the error message as the body.

A result can carry up to three optional blocks around that frame, always in this order:

| Block | When | Content |
| --- | --- | --- |
| `<logs>` | the code called `console.*` | captured output, one line each |
| `<code_return>` | always | the return value |
| `<ref>` | a value was lifted out | long multi-line text, after the frame |
| `<agents>` | the call touched a directory with a new `AGENTS.md` | that file, see [Instructions](#instructions) |

`<logs>` replaced a `--- logs ---` header. That was a Markdown-ism in an otherwise tag-delimited
format, and logged text could forge it. The same reasoning applies as for `<ref>`: a closing tag is
what says where a block ends.

Two limits keep the log block from crowding out the result. A single line is capped at 2,000
characters with `… [N chars elided]`, and the block as a whole stops at 20,000. The per-line cap
matters more than it looks: without it, one `console.log(hugeObject)` spends the entire budget on one
line and silently drops everything logged after it, which is exactly the output worth reading.

The frame is not decoration. A bare `--- @@1 ---` line cannot say where a block *ends*, and file
content can contain that line verbatim. Reading this project's own README forged a delimiter, so a
reader saw two blocks where only one existed. An explicit closing tag fixes it. Logged text containing
`</logs>` is escaped to `<\/logs>` for the same reason.

A newline inside a JSON string is escaped as `\n`. That costs two characters instead of one and makes
the reader parse `\n` instead of seeing a line break. So any string of 200 characters or more that
contains a newline is replaced with a reference and appended as a `<ref>` block.

Measured on a 120-line read of a real file: 5,839 characters became 4,921, a 15.7% saving. Most of it
came from the line numbering rather than the escaping.

**The reference is written `$ref::@@1` inside the JSON body**, while the tag holds the bare id
(`<ref id="@@1">`). The prefix is what makes it unmistakable: inside a JSON string a bare `@@1` reads
as data, so a caller could not tell a reference from a value that merely looks like one. The doubled
`@` then covers the residual case where real text contains the prefix.

Two cases fall back rather than risk an ambiguous result:

| If the result contains | Then |
| --- | --- |
| A literal `$ref::@@N` string | Lifting is skipped; the escaped encoding is used. |
| `<ref>` in the text | Lifting is skipped, so a block cannot be forged. |

One case cannot be framed at all: a value containing `</code_return>`, because JSON does not escape
`<`. That result is returned bare rather than silently truncated, which is the one exception to the
always-framed rule.

Two related decisions:

- **Line numbers carry no width padding.** `1\t` instead of `     1\t` saves 5 characters per line,
  which was the largest single waste in a `readFile` result. `startLine` already tells the reader
  where the numbering begins.
- **ANSI colour is stripped from command output.** A model cannot use colour, so an SGR sequence is
  pure noise: five characters per coloured token. Non-TTY output usually has none, but a tool that
  honours `--color=always` does. On a coloured compiler log this removed 35% of the bytes.

## Instructions

`init` is how the agent learns how you want it to work. It returns, in order:

1. the personal file at `~/.agents/AGENTS.md`;
2. the project's `AGENTS.md` at the workspace root;
3. the skill catalogue;
4. the workspace layout: top-level entries, with `(git)` on subdirectories that are repositories;
5. `git status` for the root, when the root is a repository;
6. a `# Notes` section naming anything that was missing or unreadable.

```
<init root="/home/you/projects" source="TINYSWE_MCP_ROOT" files="2" skills="26">
# Instructions
Personal first, then project. A later file is more specific and overrides an earlier one; the user's request overrides both.

## ~/.agents/AGENTS.md
...
## AGENTS.md
...
# Skills (26)
- small-prs: Plans and ships multi-step work as a stack of small PRs

# Workspace
/home/you/projects/
- ductor/ (git)
- lucia/ (git)
- notes.md

# Git status
not a repository at the root. Directories marked (git) above are; inspect one with run("git status", { cwd: "<dir>" }).
</init>
```

The tag carries the root and how it was chosen, so a session that reads the wrong tree is visible
rather than mysterious.

**Precedence is stated, not enforced.** The server cannot stop a model from ignoring a rule. What it
can do is put the files in one place, order them personal-then-project, and say which wins. That
mirrors the [AGENTS.md](https://agents.md/) convention, where the closest file wins and an explicit
request from the user overrides everything.

**Both files are delivered in full.** There is no byte budget. An earlier version capped the pair at
32 KiB (`TINYSWE_MCP_INSTRUCTIONS_MAX`) and charged the project file first, so a long personal file
could not crowd it out. The cap is gone: cutting an instruction file removes rules without saying
which, and a file marked as cut made the agent read it again, which delivered the same text twice. The
ordering stays, so a later, more specific file still wins where the two disagree.

A symlinked `AGENTS.md` is followed, because a dotfiles-managed personal file is normally a link. The
project file is resolved through the same confinement check as every other read, so a repository
cannot ship `AGENTS.md` as a link to `/etc/passwd` and have it read into context.

### The workspace briefing

Two sections save the exploration a session would otherwise start with. The listing is the root's
top-level entries, directories first, capped at 60. Directories that are repositories are marked
`(git)`, which is the useful part when the root is not itself a repository: it shows where `git`
applies without probing each one.

`git status` runs once, for the root only, with `--porcelain=v1 --branch`, a 10-second timeout, and a
40-line cap. One status per repository would cost a process each, and a workspace root holding several
repositories is a normal setup here. The listing marks the others, and the model can run
`git status` with a `cwd` when it needs one. Any failure degrades to a note rather than failing the
tool, because a briefing must not break on a missing `git`.

**Nested instruction files are not listed.** They arrive through discovery, below, at the moment a
call touches their directory. Listing them in `init` would spend tokens on every session for trees the
agent may never open, and would invite reading them before they are relevant.

### Instructions are also delivered as you descend

A workspace root that is not itself a repository often holds several, each with its own `AGENTS.md`.
Waiting for the model to call `init` again, or to ask, means it works in `lucia/` under the root's
rules. So the file tools discover instructions on the way down:

| Trigger | Directory used |
| --- | --- |
| `readFile`, `writeFile`, `editFile` | the file's parent |
| `listDir` | the directory listed |
| `glob`, `grep` | `options.path`, or the root |

When a call touches a directory that has an `AGENTS.md` not yet delivered, the file is appended to
that call's result:

```
<code_return ok="true" ms="61" format="json">
{"path":"lucia/src/index.ts","content":"1\texport const x = 1;\n2\t"}
</code_return>
<agents path="lucia/AGENTS.md">
# Lucia rules
This app uses Drizzle. Run `bun test` before finishing.
</agents>
```

Five decisions in that:

- **After the frame, not before.** `<code_return>` and its `<ref>` blocks are one unit the reader
  decodes together, so nothing is inserted between them. The blocks describe what applies to the next
  call, so trailing the result is also the right reading order.
- **No prose header.** There is no line introducing the blocks. An earlier version had one, and the
  model repeated it back in its own text. Each block carries its path, so it is self-describing.
- **Never truncated.** An `AGENTS.md` is the operator's standing instruction, so a partial copy
  silently drops rules. The blocks were once capped at 32 KiB, which caused a second problem: a file
  marked `truncated="true"` makes the agent read it again to see the rest, and the same text then
  arrived twice. Both the cap and the attribute are gone.
- **Once per session.** Each `code` call gets a fresh worker, so the record of what was delivered lives
  in the server process, which lasts exactly one MCP connection. Repeating a read of the same tree
  delivers nothing the second time. An explicit `readFile` of the file is the exception, below.
- **Only new files.** Discovery walks from the touched directory up to the root, so the closest file
  arrives first and the root file arrives alongside it the first time.
- **`run` does not discover.** A shell command's paths are only knowable from its arguments, and
  guessing would fire on every `git status`. File tools know the directory, so they carry it.

`init` marks what it returned as delivered, so the first call afterwards does not repeat it.

**Reading an `AGENTS.md` yourself returns a pointer, not a second copy.** Instructions have one
channel: the `<agents>` block. Discovery fires on the directory, so a `listDir("lucia")` in the same
call had already queued `lucia/AGENTS.md` before a `readFile` of it ran, and the result carried the
file twice. Measured on a 19 KB file: a 33.5 KB result, 99% of it that one file repeated. Now the read
returns a pointer and the block carries the text:

```
<code_return ok="true" ms="20" format="json">
{"entries":36,"agents":{"path":"lucia/AGENTS.md","startLine":1,"content":"$agents::lucia/AGENTS.md","totalLines":300}}
</code_return>
<agents path="lucia/AGENTS.md">
# AGENTS.md
...
</agents>
```

`$agents::<path>` follows the `$ref::@@1` convention already used for lifted text. An explicit read
always re-delivers the block, even when an earlier call already sent that file, because the read is a
request for the current content: the agent may have just edited it. A write or an edit to an
`AGENTS.md` invalidates what was delivered, so the next discovery sends the new text rather than the
old.

## Skills

The `skill` tool reads skill directories from `~/.agents/skills` (override with
`TINYSWE_MCP_SKILLS`). A skill is a directory containing `SKILL.md` with YAML frontmatter, plus
optional `references/`, `scripts/`, and `assets/`.

```
skill: list                              -> names, descriptions, hidden flag
skill: load    name: small-prs           -> full SKILL.md body, verbatim
skill: file    name: split, path: references/preflight.md
skill: run     name: tmux, path: scripts/find-sessions.sh, args: []
```

This is progressive disclosure, which the numbers make necessary:

| What | Size | When |
| --- | --- | --- |
| Skill catalogue in the `init` result | 6,127 chars (~1,532 tokens) | once per session, on request |
| Discovery via `skill({action:"list"})` | 5,688 chars (~1,422 tokens) | only when called |
| All SKILL.md bodies | 114,698 chars (~28,675 tokens) | never sent wholesale |
| The `code` tool description | 2,528 chars (~632 tokens) | every request |
| `tools/list` in total | 4,466 chars (~1,117 tokens) | every request |

**The catalogue arrives from `init`, not from `instructions`.** It used to live in the server's
`instructions`, which is delivered once per session by the `initialize` response. That reasoning was
sound but rested on an assumption that turned out to be false: `instructions` is not always forwarded.
A proxy that answers `initialize` itself drops it, and a browser client then saw a `skill` description
pointing at a list it could never reach. Measured through `@srbhptl39/mcp-superassistant-proxy` 0.1.9,
the client received no instructions at all. A tool call works through every client, so the catalogue
moved there and `instructions` keeps only a pointer.

One consequence worth knowing: the list is a snapshot taken when `init` is called. A skill added
mid-session appears after calling `init` again or `skill({action:"list"})`, both of which re-read the
directory.

Note the SDK detail that makes the pointer work: `instructions` is the **second** argument to
`McpServer`. Passing it inside the server-info object is silently ignored.

```ts
new McpServer({ name: "tinyswe-mcp", version: VERSION }, { instructions: buildInstructions() });
```

**The directory name is the identifier.** `list` reports each skill by its directory name, because that
is what `load` resolves. If a `SKILL.md` declares a different frontmatter `name`, it is reported as
`alias` and is not addressable. This guarantees the invariant that everything listed can be loaded: a
skill whose frontmatter name differs from its directory, or whose directory name is not a valid
identifier, would otherwise be advertised and then rejected.

**Hidden skills are listed.** Half of a typical set carries `disable-model-invocation: true`. That flag
assumes a harness with slash-command completion; an MCP client has no such UI, so hiding the skill
would make it unreachable rather than merely unlisted. Every skill appears, with `hidden: true` marking
the ones meant to be requested by name. Pass `includeHidden: false` to get the old filtering.

**One broken skill cannot hide the rest.** Each entry is scanned in isolation. An unreadable
`SKILL.md`, an unreadable subdirectory, or an invalid directory name is skipped with a note on stderr
rather than failing the whole catalogue.

Files reachable only through a symlinked *subdirectory* are omitted from `files[]`. Following them
would allow a cycle (`a -> .`) and could escape the skill directory, so symlinks inside a skill are
neither followed nor listed.

**Frontmatter handling.** `name`, `description`, and `disable-model-invocation` are parsed into fields;
other keys (`license`, `allowed-tools`, `metadata`, ...) are returned in `load`'s `meta`. The body is
returned verbatim, including its own frontmatter block. Descriptions are collapsed to one line and
clipped to 400 characters, so a YAML literal block cannot break the line-oriented catalogue.

Two details that matter for real skill sets:

- `list` reads only the first 64 KB of each `SKILL.md`, because frontmatter is tiny. A 5 MB skill costs
  17 ms to list, not a 5 MB read on every startup.
- When frontmatter YAML is malformed, the skill still loads. The `---` delimiters are stripped anyway,
  so a broken description does not leak the raw block into the body the model reads. An unquoted `: `
  inside a description is the common cause.

### What the skill tool can do

| Action | Capability |
| --- | --- |
| `list`, `load`, `file` | Read-only, confined to the skill directory |
| `run` | Executes a script from that skill's `scripts/` directory only |

Containment is structural, not a denylist:

- A skill name must be a single path component matching `[A-Za-z0-9._-]+`, so `../x` and `/etc` never
  reach the filesystem.
- The skill directory is resolved with `realpath` once and every later check compares against that
  resolved path. This is what makes a **symlinked skill directory** work: `list`, `load`, `file`, and
  `run` all agree, because none of them compares a resolved path against an unresolved one.
- `file` resolves the path and rejects anything outside the skill directory, including symlinks that
  point out of it.
- `load` applies the same rule to `SKILL.md` itself. A skill shipped from a git repo could contain
  `SKILL.md` as a symlink to `/etc/passwd`; that is rejected rather than read into context.
- `run` requires the script to be inside `scripts/` *after* resolving symlinks, so
  `scripts/link-out -> /bin/sh` is refused.
- `run` executes the script through its shebang interpreter with the script path as an argument, so an
  argument like `"$(id)"` arrives literally. A shebang containing `-c` or `--command` is **rejected**,
  because it would turn the script path into a shell command string and undo the no-shell design. A
  script without a shebang and without an exec bit is refused. CRLF shebangs and
  `#!/usr/bin/env -S bash -e` both work, and are covered by tests.

A shebang that names a shell, such as `#!/usr/bin/env bash`, is allowed: the script's own contents are
the program, which is the skill author's choice. What is refused is passing that path as a `-c`
argument, which would make the path itself executable syntax.

**`run` executes third-party code.** A skill is as trusted as its source. Reading is safe; running is
not. If you would not run the script by hand, do not expose the skill.

## Security model

Read this before pointing it at a directory you care about.

**What holds, and is verifiable:**

- **No shell is ever invoked.** `run` tokenizes the command and spawns the argv directly. There is
  no quoting, no `$()`, no backticks, no `\` escaping, so the entire class of shell-injection bypass
  does not apply. This is why the guard is an exact `argv[0]` check instead of a regex over a
  command string.
- **Forbidden programs are refused by exact name**: `sudo`, `doas`, `su`, `mkfs`, `fdisk`, `dd of=/dev/...`,
  `shutdown`, and shells/interpreters (`sh`, `bash`, `env`, `xargs`, `find -exec`) that would restore chaining.
- **Command wrappers are refused as a class.** A wrapper takes another program as an argument, so
  allowing one puts the real program past the `argv[0]` check. `rtk`, `nohup`, `nice`, `timeout`,
  `setsid`, `stdbuf`, `chroot`, `script`, `watch`, `flock`, `parallel`, and `unbuffer` are all refused
  for this reason. `rtk bash -c '...'` used to run a shell while `bash -c '...'` was refused; the list
  is the class rather than the one binary, so the next wrapper installed does not reopen it.
- **Path arguments cannot escape `TINYSWE_MCP_ROOT`.** `../` traversal and symlinks pointing outside
  the root are rejected, including through a symlinked parent of a not-yet-existing file.
- **stdin is closed**, so a command cannot consume the JSON-RPC pipe and corrupt the protocol.
- **Timeouts kill the process group**, so backgrounded children are not orphaned.
- **The `code` worker is terminated on timeout**, which interrupts even a tight synchronous loop.

**What does not hold:**

- **The `code` sandbox is not a security boundary.** It is a worker thread, and inside it
  `import("node:child_process")` and `import("node:fs")` both work. It exists so a runaway loop can be
  killed, not to contain a hostile caller. Do not describe it as a jail.
- **The forbidden-program list is a speed bump.** It catches confused models, and it cannot be
  obfuscated by quoting (that is the point of dropping the shell), but `code` bypasses it entirely.
- **There is no per-call approval.** Every tool executes immediately, equivalent to `mini --yolo`.

For real isolation, run the server inside a container with only the workspace bind-mounted, and point
`TINYSWE_MCP_ROOT` at the mount path. That is the only measure here that constrains a determined caller.

### If you put an SSE proxy in front of it

This server is stdio only. A proxy such as `mcp-superassistant-proxy` exposes it over SSE so a browser
extension can reach it, and that turns a local process into a **network endpoint with no
authentication**. Verified against `@srbhptl39/mcp-superassistant-proxy` 0.1.9:

- It binds `localhost` by default, which keeps it off the LAN. Keep it that way; do not pass `--host 0.0.0.0`.
- **CORS is enabled for all origins (`*`) by default.** Any web page you visit can therefore call your
  tools from JavaScript. There is no token check.
- A cross-origin `tools/call` from `Origin: https://evil.example` returned
  `{"content":[{"type":"text","text":"exit_code=0 cwd=. ms=4\nadiguna"}]}`. That is a command executed
  on this machine, triggered by a foreign origin.

If you run the proxy, constrain it:

```bash
npx -y @srbhptl39/mcp-superassistant-proxy@latest \
  --config ./config.json \
  --outputTransport sse \
  --host localhost \
  --cors "http://localhost:3000"
```

Replace the origin with the one your client actually uses, and stop the proxy when you are done. The
proxy has no auth of its own, so origin restriction is the only control available at that layer.

## Develop

```bash
git clone https://github.com/pradigunara/tinyswe-mcp
cd tinyswe-mcp
bun install
bun run src/cli.ts          # run over stdio
bun run typecheck
bun run tests/unit.ts       # behavioral tests, no MCP transport
bun run tests/instructions.ts  # AGENTS.md discovery and the init payload
bun run tests/smoke.ts      # end to end over stdio
```

`tests/serialize.ts` covers the encoding choice, including that irregular nesting falls back to JSON.
`tests/skills.ts` covers skill discovery, folded YAML, hidden-skill filtering, and containment (name
traversal, `..` escapes, symlinks out of a skill, a symlinked `SKILL.md`, scripts outside `scripts/`, a
symlinked script, a `-c` shebang, and a non-expanded argument). It also asserts that **every listed
skill loads**, which is the invariant the catalogue depends on. `tests/unit.ts` covers the argv tokenizer, every rejection path, path confinement, the file
tools, and the sandbox (including that a runaway loop is killed and that host access from the worker is
possible by design). `tests/root.ts` covers root resolution, including the refusal to start with a root
of `/` or your home directory. `tests/instructions.ts` covers instruction discovery: the `init`
payload, walking up from a touched directory, not repeating a delivered file, delivering a second
tree's file, delivering an oversized file whole, and refusing a directory outside the root. Each
case runs in a child process, because the module resolves the workspace root at import time.
`tests/smoke.ts` spawns the real server and drives it as an MCP client.

## Layout

| Path | Role |
| --- | --- |
| `src/cli.ts` | Entry point with a `bun` shebang, so `bunx` needs no build. |
| `src/server.ts` | MCP wiring: one `registerTool` call per tool. |
| `src/command.ts` | Tokenizer, argv validation, shell-free execution. |
| `src/tools.ts` | `readFile`, `writeFile`, `editFile`, `listDir`, `glob`, `grep`. |
| `src/workspace.ts` | Root resolution, path confinement, `ToolError`. |
| `src/instructions.ts` | `AGENTS.md` discovery, the `init` payload, `<agents>` blocks. |
| `src/sandbox.ts` | Worker lifecycle, timeout, result formatting, the delivered-file record. |
| `src/serialize.ts` | Compact JSON in a `<code_return>` frame, uniform arrays compacted to `{fields, rows}`, multi-line text lifted into `<ref>` blocks. |
| `src/skills.ts` | Skill discovery, frontmatter parsing, contained reads, script execution. |
| `src/sandbox-worker.ts` | Runs caller code with the tool API in scope. |
| `src/jobs.ts` | Background jobs: start one, read its state from a directory. |
| `src/job.ts` | The launcher that runs a background job in its own session and records the exit code. |
| `src/api.ts` | The sandbox API plus the doc string the model reads, kept together so they cannot drift. |

## Notes

- `v0.1.0` is the original Python implementation (`uv tool install git+...`), kept as a tag for
  reference. It exposed 7 tools and executed bash through a shell with a regex denylist.
- `v0.2.2` added per-result encoding selection (TOON or compact JSON).
- `v0.2.3` removed the top-level `run` tool. Its schema cost ~195 tokens in `tools/list` on every
  request to save ~5 output tokens per command, so `code` is now the only tool. `run()` remains
  available as a bare global inside the sandbox.
- `v0.3.0` added the `skill` tool, reading `~/.agents/skills` with progressive disclosure.
- `v0.3.1` fixed the bugs a review found in `v0.3.0`: symlinked skill directories, a symlinked
  `SKILL.md` readable from outside the skill, a symlinked script escaping `scripts/`, `list`
  advertising names that `load` rejected, and one unreadable skill hiding the whole catalogue. Pin
  `v0.3.1` or later; do not pin `v0.3.0`.
- `v0.3.2` cut the token cost of large results: multi-line text is lifted out of the encoding instead
  of escaped, line numbers lost their width padding, and ANSI colour is stripped from command output.
  Also fixed the reported version, which still said `0.3.0` in `v0.3.1`.
- `v0.3.3` frames results in XML (`<code_return format="...">`, `<ref id="...">`) and fixes a
  delimiter forgery found in `v0.3.2`: reading a file that contained `--- @@1 ---` produced two block
  labels where only one block existed.
- `v0.3.4` frames every result, not just large ones, and moves `ok`, `ms`, and `timed_out` onto the
  opening tag.
- `v0.3.5` dropped TOON: structured results are compact JSON only, a uniform array of flat objects is
  compacted to `{"fields":[...],"rows":[[...]]}`, and a lifted reference is written `$ref::@@1` in the
  body so it cannot be mistaken for data. Pin `v0.3.5` or later.
- `v0.3.6` made timeouts configurable (`TINYSWE_MCP_TIMEOUT`, `TINYSWE_MCP_MAX_TIMEOUT`) and made
  the `code` and `run` layers agree, so a `run` is no longer silently capped by a smaller `code`
  budget. Pin `v0.3.6` or later.
- `v0.4.0` renamed the project from `mini-swe-mcp` to `tinyswe-mcp`. The package name, binary,
  server name, and every environment variable changed (`MINI_SWE_MCP_*` became `TINYSWE_MCP_*`), and
  the repository moved to `github.com/pradigunara/tinyswe-mcp`. The tool names, the `<code_return>`
  wire format, and the `~/.agents/skills` convention are unchanged, so only the launch specifier and
  the environment variables need updating.
- `v0.4.1` tells the model to narrate. A tool call renders as a collapsed chip, so on a remote client
  a run of silent calls looked like an empty answer that jumped straight to the result. The server
  instructions now require one line of plain text before each call, and the `code` description
  repeats it because that description is resent on every request.
- `v0.4.2` requires a blank line after each narration line. Without it the client concatenated
  consecutive updates into one run-on paragraph, so the steps were visible but unreadable.
- `v0.5.0` adds an optional activity log: with `TINYSWE_EVENT_LOG` set, every tool call inside `code`
  appends a compact JSON line with its duration and outcome. This is what lets a supervising UI show
  the work inside a `code` call, which is otherwise a single opaque MCP request. It also changes the
  narration rule from "one line with a blank line after it" to a Markdown bullet list, because the
  blank line did not survive the client's concatenation of text blocks.
- `v0.5.1` changes the narration separator to a trailing ellipsis. The bullet list survived as a
  character and was joined mid-sentence, giving `...across its codebase.- Read the shop...`. The
  client removes newlines and keeps everything else, so the separator has to be a character that
  reads as progress and has no ASCII lookalike a model might substitute.
- `v0.6.0` adds `init` and instruction discovery, and moves the skill catalogue out of `instructions`.
  That field is not universally forwarded: through `mcp-superassistant-proxy` 0.1.9 the client
  received none of it, so the catalogue and the `skill` pointer were unreachable. `init` returns the
  personal `~/.agents/AGENTS.md`, the project `AGENTS.md`, the workspace layout with `(git)` markers,
  `git status` for the root, and the catalogue. The file tools deliver a nested `AGENTS.md` as an
  `<agents>` block the first time a call touches that directory. Console output is now framed as
  `<logs>` instead of a `--- logs ---` header, a single log line is capped so it cannot swallow the
  rest, and `</logs>` in logged text is escaped. `tools/list` also shrank from 4,795 to 3,879
  characters: the worked examples left `code`'s description, since the `BAD_ARGUMENT` error already
  names the replacement at the moment it is needed, and the `init` pointer moved into that
  description because `instructions` does not survive a proxy. **Behaviour change:** a client that
  relied on the catalogue arriving in `instructions` must call `init`.
- `v0.7.0` closes a wrapper bypass and adds optional `rtk` filtering. `rtk bash -c '...'` executed a
  shell while `bash -c '...'` was refused, because the guard only checked `argv[0]`; the whole wrapper
  class is now refused. `TINYSWE_MCP_RTK=1` routes `run` through `rtk`, which summarises the output of
  the commands it filters, and `raw: true` skips it. The hint for this is delivered by `init` only
  when rtk is enabled and installed, so a session that does not use it is never told about it.
  Filtering is narrow on purpose: only commands with a measured filter are wrapped, and `bun`,
  `grep`, and `rg` were measured as no-ops. **Behaviour change:** `run("rtk ...")`, `run("timeout
  ...")`, and similar wrapper invocations are now `BLOCKED`. Use `run(cmd, {timeout})` instead of
  `timeout`.
- `v0.7.1` corrects `v0.7.0`'s rtk reporting. That version put `rtk: true` on every wrapped result,
  which read as "this was compressed" but only meant "this went through rtk", so it appeared on
  byte-identical output such as `git rev-parse HEAD`. The field is removed rather than reworded,
  because rtk exposes no per-invocation signal that would make it exact. The hint that filtering is
  on now lives in `init` and only when rtk is enabled and installed, which also cut 355 bytes from
  the `code` description on every request. Pin `v0.7.1` or later.
- `v0.7.2` stops delivering an `AGENTS.md` twice. Discovery fires on the directory, so a `listDir`
  queued the block and a `readFile` of the same file returned the text again: measured on a 19 KB
  file, a 33.5 KB result where 99% was that file repeated. `readFile` of an `AGENTS.md` now returns
  `$agents::<path>` and the block carries the text, which is the same pointer convention as
  `$ref::@@1`. `init` also tells the agent that a nested file arrives on its own, since reading one
  "just in case" was the cause. Two further fixes: instruction files are never truncated (the 32 KiB
  budget and `TINYSWE_MCP_INSTRUCTIONS_MAX` are gone), and the `truncated="true"` attribute no longer
  appears on files that arrived whole, which it did for any file containing a non-ASCII character.
  The prose header above `<agents>` is removed too, because the model repeated it back in its own
  text. **Behaviour change:** reading an `AGENTS.md` no longer returns its content in
  `content`; follow the pointer. The `code` description also shrank from 2,275 to 1,341 characters:
  the per-field return shapes went, since the model reads the object it gets back, and the result
  framing was cut to the two pointer conventions that cannot be inferred. `tools/list` is now 3,228
  characters, about 807 tokens, on every request.
- `v0.7.3` fixes `grep`'s `glob` filter, which matched the whole path relative to `path` while `*`
  does not cross a slash. `glob: "*.ts"` therefore matched only files directly inside `path`, so a
  nested tree returned nothing: `grep('pack', {path: 'lucia', glob: '*.ts'})` gave 0 hits where the
  same search found 246. A slashless glob now matches the file name at any depth, like `rg -g '*.ts'`;
  one containing a slash is still matched against the path. `glob` and `grep` also return
  `{paths, truncated}` and `{matches, truncated}` now, because a bare array cannot carry a truncation
  flag and a capped result was indistinguishable from a complete one. **Behaviour change:**
  `tools.glob(...)` is now `tools.glob(...).paths`, and `grep(...)` is `grep(...).matches`.
- `v0.7.4` fixes a `run` restriction that made the tool unable to express its own use cases: the
  shell-operator check ran on the raw command string, so any quoted `|`, `*`, `(`, `)`, or `$` was
  rejected. `run("rg -g '*.ts' 'a|b' .")` and `run("find . -name '*.ts'")` both failed with
  `BAD_ARGUMENT`. Since there is no shell, a quoted operator is data, so the check now applies only to
  unquoted occurrences; unquoted chaining is still refused. `grep` is also about 3.4x faster (109ms to
  32ms on a 285-file tree) because the `glob` filter now runs before any file is read, and each file
  is read once instead of twice.
- `v0.8.0` makes `glob` and `grep` respect `.gitignore`, with `all: true` as the escape. The file list
  comes from `git ls-files -z --cached --others --exclude-standard`, so `.git/info/exclude` and the
  global ignore file count too, and it costs 6ms. On this repository a `.ts` search drops from 246
  hits to 237 and from 31ms to 24ms, matching `rg -g '*.ts'` exactly. Both tools now return
  `ignored: true` when the rules applied, so a missing file is never silent. `glob` needed the filter
  separately, because `Bun.Glob` does not read `.gitignore`: it listed a build directory that `grep`
  then refused to search, and a test now asserts they return the same file set. An explicit `path`
  inside an ignored directory is still searched, since the caller pointed at it on purpose.
  **Behaviour change:** a file that is gitignored no longer appears in `glob` or `grep` output unless
  you pass `all: true`.
- `v0.8.1` renames the `grep` match field from `file` to `path`, so every tool in the API names it the
  same way. A model wrote `matches.map(m => m.path)` from that pattern and got `undefined`, which JSON
  renders as `null` with no error: the result was `[null]` instead of the file list. `grep` also
  becomes smart-case: an all-lowercase pattern matches any case, an uppercase one stays exact, and
  `ignoreCase` forces either. A lowercase `cardpack` matched 85 lines where 141 exist, and nothing
  distinguished that from "no matches". **Behaviour change:** `grep(...).matches[i].file` is now
  `.path`, and a lowercase pattern matches more than it used to.
- `v0.8.2` adds a `hint` to an empty `glob` result when a recursive pattern would have matched.
  `glob("*cards*")` is top level only, which is standard, but an empty result then reads as "this file
  does not exist": reported as `[]` while four files matched `**/*cards*`. The hint costs one extra
  scan, paid only when the result is already empty, and changes no non-empty result. `glob`'s
  semantics are unchanged; `grep`'s `glob` filter still follows `rg -g` and matches at any depth.
- `v0.8.3` lets `grep`'s `glob` take an array with `!` negation, the way `rg -g` does. The last
  matching pattern wins, and a list with no include means "everything except". Existing single-string
  calls are unaffected.
- `v0.8.4` fixes the activity line for `glob` and `grep`, which read `undefined paths` and
  `undefined hits` since v0.7.3. The summary read `.length` off the result, and both tools became
  objects in that release; `.length` on an object is `undefined` rather than an error, so the guard
  never fired. A capped result now reads `500+ paths`.
- `v0.8.5` rewrites the `code` description as a TypeScript declaration instead of a signature table
  plus prose. The prose covered four of the seven tools and never stated what a `listDir` entry
  contains, so a model reading `entries[0].name` was guessing; both recent bugs were shape guesses.
  Costs 556 characters. `ToolError` is declared as an `interface`, because a declared class would let
  `e instanceof ToolError` type check and then throw: the sandbox binds only `tools` and `run`.
- `v0.9.0` adds background jobs: `run(cmd, {background: true})` starts a command in its own session
  and returns a handle, and `job(id, {wait})` waits for it and reports its exit code and output. A
  client that caps a call (the browser extension bridge stops at 30s) can no longer cut a build off,
  and the model no longer has to ask the user to come back and say "check". The job's state is a
  directory under `$TMPDIR/tinyswe-mcp-jobs`, so it outlives the `code` worker and the server process;
  both were verified by terminating each and polling the job afterwards.
- `v0.9.1` adds `TINYSWE_MCP_YOLO=1`, which advertises every tool as `readOnlyHint: true` and
  `destructiveHint: false`. Gemini web asks before every call unless a tool carries those hints, so
  the flag removes that prompt for `init`, `skill`, and `code`. It is opt-in and a claim rather than
  a behaviour change: `code` still writes files and runs commands, and `skill`'s `run` action still
  executes a script. `tinyswe-remote launch --yolo` sets the variable.
- `v0.10.0` is an agent-ergonomics release across serialization, `run`, `job`, and file tools:
  clipping now stays inside `<code_return>` and water-fills per `<ref>` block instead of slicing XML
  tags in half, and a `<ref>` tag inside one string no longer cancels lifting for sibling strings;
  `API_DOC` types foreground `run` and `job` as `Promise<...>` and returning an unawaited Promise
  throws `BAD_ARGUMENT` instead of serializing to `{}`; `run` accepts pre-split `string[]` argv,
  per-command `env`, stdin `input`, and `\"`/`\\` escapes inside double quotes; `job()` lists
  workspace jobs, `job(id, { kill: true })` stops a job's process group, logs are read via 40 KB
  tail-seek, and job storage moves to a private `0700` per-workspace directory under
  `$XDG_RUNTIME_DIR/tinyswe-mcp-jobs` (fallback `$TMPDIR/tinyswe-mcp-jobs-<uid>`); `editFile` returns
  `startLine`/`endLine` and hints on CRLF or whitespace/indentation drift on `NO_MATCH`; `glob` and
  `grep` agree outside a git repo and delegate nested repos in multi-repo workspaces to
  `git ls-files`; and `TINYSWE_MCP_NO_NARRATE=1` opts out of the ellipsis narration rule. **Behaviour
  change:** `readFile` now returns unnumbered content by default so `code` callers can parse it
  directly; pass `{ numbered: true }` for line numbers.
- `v0.11.0` adds local coding-agent delegation inside `code` (`tools.agent` and bare global `agent`
  with `run`, `wait`, `kill`, and `list`), auto-enabled when `pi` is on `PATH` and cleanly omitted
  from both the sandbox and tool schema when unavailable or disabled (`TINYSWE_MCP_AGENT=off`). Runs
  execute inside a detached `setsid` supervisor (`src/agent-runner.ts`) draining `pi --mode json
  --no-mcp` into an isolated per-workspace session directory and atomic `state.json`, with a 120s
  default poll window (`TINYSWE_MCP_AGENT_WAIT`), 600s hard timeout (`TINYSWE_MCP_AGENT_TIMEOUT`),
  session resume/fork, read-only mode ceiling (`TINYSWE_MCP_AGENT_MODE=read`), host-default
  model/thinking with per-call and env overrides, recursion guards (`TINYSWE_AGENT_DEPTH`, stripped
  `TINYSWE_MCP_*`/`TINYSWE_EVENT_LOG`), live `agent_op` telemetry events, and optional manual-poll
  mode (`TINYSWE_MCP_AGENT_NO_POLL=1`). Also adds non-breaking `notifications/progress` heartbeats
  every 15s during long `code` calls whenever the client supplies `_meta.progressToken`.
- `v0.12.0` is an agent-ergonomics and env-hygiene release: `code` accepts an optional
  `inputs` map of raw strings (bound as bare global `inputs`) to eliminate nested JS/template
  escaping when writing or editing files; `editFile` supports atomic multi-hunk arrays
  (`editFile(path, [{ old, new, replaceAll? }])`), lists matching line numbers on
  `AMBIGUOUS_MATCH`, adds a first-line anchor snippet on `NO_MATCH`, and `ToolError` output
  includes the 1-based caller line (`NO_MATCH (code:3):`); `grep` adds `context`, `maxPerFile`,
  and `filesOnly: true`, and skips common lockfiles by default unless `all: true` or an include
  `glob`/file `path` is given; multi-line `clip()` reports the exact omitted line range (offset-
  adjusted in `readFile`); read-only tools (`readFile`, `listDir`, `glob`, `grep`) follow
  `node_modules/` symlinks into auto-detected Bun/pnpm/npm/Yarn cache directories while keeping
  writes and arbitrary symlinks confined; and env vars are tidied under `TINYSWE_MCP_*`
  (`TINYSWE_MCP_EVENT_LOG` with `TINYSWE_EVENT_LOG` fallback, and `TINYSWE_MCP_PROGRESS_INTERVAL`
  in seconds).
- `v0.13.0` adds an optional `cwd` argument to the `code` tool (relative to the workspace root,
  confined inside it, and exposed as `tools.cwd`). All file tools (`readFile`, `writeFile`,
  `editFile`, `listDir`, `glob`, `grep`), `run`, and `agent.run` resolve relative to `cwd` and
  return `cwd`-relative paths so `glob` -> `readFile` round-trips cleanly while `workspaceRoot`
  remains the confinement boundary (`../sibling` stays allowed; escaping root stays blocked).
  Upfront nested `AGENTS.md` discovery runs automatically for `cwd`, and background job / agent
  stores stay workspace-root-scoped so runs started under a `cwd` remain pollable from any call.
- `v0.13.1` moves foreground `run()` temporary output capture to prefer `$XDG_RUNTIME_DIR`
  (a per-user `0700` tmpfs on Linux, matching background jobs and agent runs) before falling back to
  `os.tmpdir()`, reducing unnecessary SSD writes for verbose commands.
- `v0.14.0` addresses five agent-ergonomics papercuts: `init` resets prior session nested
  `AGENTS.md` tracking so long-lived servers re-deliver nested instructions on first touch in new
  chats; `job(id, { wait })` enforces a per-poll ceiling (`TINYSWE_MCP_MAX_JOB_WAIT`, default 45s;
  `0` disables) so polls return `{ running: true }` cleanly before client-side deadlines; `grep`
  adds a global `maxMatches` cap (up to 500, including `filesOnly: true`); `renderResult` water-fills
  `maxChars` across the JSON body and lifted `<ref>` blocks together so noisy inline results stop
  starving sibling `readFile` blocks; and `editFile` accepts a single `{ old, new, replaceAll? }`
  object alongside `(path, old, new)` and `edits[]` (with an `inputs`/`String.raw` escaping reminder
  in `buildApiDoc()`).
- The MCP TypeScript SDK v2 is `@modelcontextprotocol/server` (2.4.x) with `McpServer` and
  `registerTool`. v1 examples that import `@modelcontextprotocol/sdk` will not apply.
