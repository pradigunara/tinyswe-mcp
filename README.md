# tinyswe-mcp

An MCP server that gives an **external** agent a sandboxed JavaScript runtime, workspace-confined file and search tools, direct command execution, background jobs, reusable skills, and local coding-agent delegation.

Instead of wrapping an internal agent loop, `tinyswe-mcp` exposes these primitives to your client (Claude Desktop, Cursor, or a remote web client via [tinyswe-remote](../tinyswe-remote)) so the client's model does the reasoning while this process does the work on your machine.

## Tools

`tinyswe-mcp` exposes three MCP tools:

| Tool | Purpose |
| --- | --- |
| `init` | Returns personal instructions (`~/.agents/AGENTS.md`), project `AGENTS.md`, workspace layout, git status, active agent status, and the skill catalogue. Resets nested `AGENTS.md` tracking for a fresh session. Call once at session start. |
| `skill` | Discovers, loads, reads files from, and executes scripts inside reusable instruction sets stored in `~/.agents/skills` (`action`: `list`, `load`, `file`, `run`). |
| `code` | Runs top-level-`await` JavaScript in a fresh Bun worker with the workspace API in scope (`tools`, plus bare globals `run`, `job`, `agent`, and `inputs`). Accepts `code`, optional `cwd`, optional `inputs` map, and `timeout`. |

There is deliberately no separate `run` MCP tool: `run(...)` is a bare global inside `code`, keeping the `tools/list` schema compact while letting multi-step workflows compose in JavaScript with structured `ToolError` codes (`ESCAPES_ROOT`, `NOT_FOUND`, `NOT_A_FILE`, `NOT_A_DIRECTORY`, `IS_BINARY`, `AMBIGUOUS_MATCH`, `NO_MATCH`, `BLOCKED`, `TIMEOUT`, `BAD_ARGUMENT`).

## Capabilities

### Workspace-confined file & search tools

All file and search operations resolve paths relative to `cwd` (defaulting to the workspace root) and refuse to escape the workspace root. Read-only symlinks into local package caches under `node_modules/` are permitted so dependency inspection works cleanly.

- **`readFile(path, { offset?, limit?, numbered? })`**: Reads UTF-8 text with 1-based line ranges. Unnumbered by default; pass `numbered: true` for line numbers.
- **`writeFile(path, content)`**: Writes UTF-8 files (use `code`'s `inputs` parameter or `String.raw` to avoid nested escaping).
- **`editFile(path, old, new, { replaceAll? })` / `editFile(path, edits)`**: Supports a single `(old, new)` replacement, a `{ old, new, replaceAll? }` object, or an atomic multi-hunk array that validates every hunk before writing once. Returns line spans and actionable diagnostics on `AMBIGUOUS_MATCH` or `NO_MATCH`.
- **`listDir(path?)`**: Lists directory entries with types and sizes.
- **`glob(pattern, { path?, all? })`**: Standard globbing (`*a*` top-level, `**/*a*` recursive). Respects nested `.gitignore` files unless `all: true`, reports `{ paths, truncated, ignored }`, and includes a `hint` when an empty top-level glob would have matched recursively.
- **`grep(pattern, { path?, glob?, ignoreCase?, fixed?, all?, context?, maxPerFile?, maxMatches?, filesOnly? })`**: Smart-case search (all-lowercase matches any case; any uppercase is exact). Accepts `rg -g`-style `glob` strings or arrays with `!` negation (e.g. `["*.ts", "!lib/*"]`), skips lockfiles by default unless `all: true` or explicitly matched, supports `context` (0–10 lines), `maxPerFile`, global `maxMatches` (default/max 500), and `filesOnly: true`.

### Direct `run` (no shell) & background `job`

- **No shell**: `run(command, { cwd?, timeout?, raw?, env?, input? })` executes a single binary directly without invoking a shell—no pipes, chaining, redirection, or shell globbing. Command wrappers that smuggle shells (such as `bash -c`, `nohup`, `timeout`, or manual `rtk`) are blocked. Pass a `string[]` argv to skip quoting, `env` for per-command variables, and `input` for stdin.
- **Optional `rtk` filtering**: Set `TINYSWE_MCP_RTK=1` to filter supported commands (`git`, `gh`, `ls`, `tree`, `find`, `wc`, `diff`, `docker`, `kubectl`, etc.) through [`rtk`](https://github.com/rtk-ai/rtk) when installed on `PATH`.
- **Tmpfs-friendly temp files**: Foreground command output prefers `$XDG_RUNTIME_DIR` (tmpfs on Linux) over `os.tmpdir()` to minimize disk writes.
- **Background jobs**: Start long builds or servers with `run(cmd, { background: true, cwd?, env? })`. Jobs run in detached sessions with private `0700` per-user, per-workspace storage so they outlive individual `code` calls. Manage them with:
  - `job()` — list workspace jobs (newest first).
  - `job(id, { wait?, kill? })` — wait up to `wait` seconds (default `30`, capped per poll by `TINYSWE_MCP_MAX_JOB_WAIT`, default `45`s) or stop the job with `kill: true`.

### Local coding-agent delegation (`agent`)

When a supported local coding agent (`pi`) is found on `PATH` (and not disabled via `TINYSWE_MCP_AGENT=off`), `code` exposes an `agent` global for delegating multi-turn coding tasks in detached sessions:

- `agent.run(prompt, { cwd?, mode?, session?, fork?, model?, thinking?, wait?, timeout?, systemPrompt? })`
- `agent.wait(id, { wait? })`
- `agent.kill(id)`
- `agent.list()`

Supports `mode: "edit" | "read"`, session continuation (`session`) and branching (`fork`), thinking levels (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`), a manual-poll mode (`TINYSWE_MCP_AGENT_NO_POLL=1`), and a recursion guard (`TINYSWE_AGENT_DEPTH`) so sub-agents cannot spawn nested agents.

### Instructions, result framing & observability

- **Automatic `AGENTS.md` discovery**: Touching any subdirectory automatically discovers and delivers nested `AGENTS.md` files once per session in `<agents path="...">` blocks without truncation or duplication. Calling `init` resets session tracking.
- **Frame-safe output & `<ref>` lifting**: Large strings are lifted out of JSON into `<ref id="@@1">` blocks (referenced as `$ref::@@1`), with line-aware water-fill clipping across JSON and refs so output stays within budget.
- **Progress heartbeats**: Emits MCP `notifications/progress` heartbeats during long `code` calls when the client supplies `_meta.progressToken` (interval configured by `TINYSWE_MCP_PROGRESS_INTERVAL`, default `15`s).
- **Activity event log**: Set `TINYSWE_MCP_EVENT_LOG` to a file path to append one JSONL event per tool call (`op`) and delegated agent action (`agent_op`), used by `tinyswe-remote`'s live TUI.
- **Tool narration**: Instructs models to write a short sentence ending in `...` before each tool call so web clients that collapse tool calls into chips still show live progress. Opt out with `TINYSWE_MCP_NO_NARRATE=1`.

## Install

Requires [Bun](https://bun.sh) **1.2.0 or newer**.

Pin a release tag when running via `bunx`. A bare `github:` specifier or `#main` is cached by `bunx` and will silently stay on an older commit:

```bash
bunx github:pradigunara/tinyswe-mcp#v0.14.0
```

List available release tags:

```bash
git ls-remote --tags https://github.com/pradigunara/tinyswe-mcp
```

`bunx` executes `src/cli.ts` directly with Bun—there is no build step and no npm package. On startup, the server logs `tinyswe-mcp v<version> (from <root source>)` to stderr.

## Client Configuration

### Workspace root resolution

The workspace root is resolved in order:

1. **`TINYSWE_MCP_ROOT`** (recommended) — always used as-is.
2. **Nearest real Git root** (a `.git` file or `.git/HEAD`) above the process `cwd`.
3. **Current working directory** (`cwd`).

If a derived root resolves to `/` or your home directory, the server **refuses to start**. Set `TINYSWE_MCP_ROOT` explicitly in client configs.

### Claude Desktop / Cursor (stdio)

```json
{
  "mcpServers": {
    "tinyswe": {
      "command": "bunx",
      "args": ["github:pradigunara/tinyswe-mcp#v0.14.0"],
      "env": {
        "TINYSWE_MCP_ROOT": "/path/to/your/project"
      }
    }
  }
}
```

For remote web clients (such as Gemini) or the MCP SuperAssistant browser extension, use [tinyswe-remote](../tinyswe-remote) instead of exposing a raw stdio proxy.

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `TINYSWE_MCP_ROOT` | *(derived)* | Explicit workspace root directory. |
| `TINYSWE_MCP_SKILLS` | `~/.agents/skills` | Directory containing reusable skill folders (`SKILL.md`). |
| `TINYSWE_MCP_TIMEOUT` | `120` | Default timeout (seconds) for `code` and `run`. |
| `TINYSWE_MCP_MAX_TIMEOUT` | `600` | Maximum allowed timeout (seconds) for `code` and `run`. |
| `TINYSWE_MCP_MAX_JOB_WAIT` | `45` | Max seconds a single `job(id, { wait })` poll may block (`0` disables cap). |
| `TINYSWE_MCP_PROGRESS_INTERVAL` | `15` | Seconds between MCP `notifications/progress` heartbeats (`0` disables). |
| `TINYSWE_MCP_YOLO` | *(off)* | Set to `1`/`true` to advertise all tools with `readOnlyHint: true, destructiveHint: false` so clients skip per-call confirmation prompts. |
| `TINYSWE_MCP_RTK` | *(off)* | Set to `1`/`true` to filter supported `run` commands through `rtk` when installed. |
| `TINYSWE_MCP_NO_NARRATE` | *(off)* | Set to `1`/`true` to omit the ellipsis tool-narration rule from server instructions. |
| `TINYSWE_MCP_EVENT_LOG` | *(off)* | File path for JSONL activity telemetry. |
| `TINYSWE_MCP_AGENT` | `pi` (auto) | Coding-agent backend exposed as `agent` inside `code`. Set to `off`/`none`/`0`/`false` to disable. |
| `TINYSWE_MCP_AGENT_MODEL` | *(host default)* | Default model passed to delegated agent runs. |
| `TINYSWE_MCP_AGENT_THINKING` | *(host default)* | Default thinking level (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`). |
| `TINYSWE_MCP_AGENT_MODE` | `edit` | Set to `read` to lock delegated agent runs to read-only tools. |
| `TINYSWE_MCP_AGENT_WAIT` | `120` | Default poll window (seconds) for `agent.run` and `agent.wait`. |
| `TINYSWE_MCP_AGENT_TIMEOUT` | `600` | Hard wall-clock timeout (seconds) for delegated agent runs (max `3600`). |
| `TINYSWE_MCP_AGENT_NO_POLL` | *(off)* | Set to `1`/`true` to instruct the model not to auto-poll running agents and let the user trigger checks. |

## Security Model

- `TINYSWE_MCP_ROOT` confines the file and search helpers (`readFile`, `writeFile`, `editFile`, `listDir`, `glob`, `grep`), preventing path traversal outside the workspace.
- **`code`, `run`, `skill(action: "run")`, and `agent` are not a security sandbox against untrusted callers.** The Bun worker can import Node APIs and execute binaries as your OS user. Only connect trusted clients, or run inside a container with only the target project bind-mounted.
- `TINYSWE_MCP_YOLO=1` only changes MCP tool annotations to silence client approval dialogs; it does not restrict what tools can do.

## Development

```bash
bun install
bun run typecheck
bun run test
```
