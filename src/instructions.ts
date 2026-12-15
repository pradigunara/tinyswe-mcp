/**
 * Project and personal instructions, and the payload behind the `init` tool.
 *
 * Why this is a tool and not only server `instructions`: the MCP `instructions`
 * field is not universally forwarded. A stdio client passes it through, but a
 * proxy that answers `initialize` itself drops it — verified against
 * `@srbhptl39/mcp-superassistant-proxy` 0.1.9, where the client received `None`.
 * A tool call always works, so the payload lives here and `instructions` keeps
 * only a pointer to it.
 *
 * Discovery is deliberately narrow, matching what the operator asked for: the
 * personal file at `~/.agents/AGENTS.md`, then the project's `AGENTS.md` at the
 * workspace root. Harnesses such as Codex and Factory walk a root-to-cwd chain;
 * that is more code than this needs, and a monorepo can add it later.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { agentStatus } from "./agents.ts";
import { rtkActive, runCommand } from "./command.ts";
import { listSkills, type SkillMeta } from "./skills.ts";
import { ToolError, confine, rootSource, workspaceRoot } from "./workspace.ts";

/** Top-level entries listed in `init`. A workspace root rarely has more. */
const MAX_ENTRIES = 60;
/** `git status` lines listed in `init`, so a dirty tree cannot flood the result. */
const MAX_GIT_LINES = 40;
/** Seconds allowed for `git status`; it is a briefing, not a build. */
const GIT_TIMEOUT = 10;

type InstructionFile = {
  /** How the file is named in the output, not its absolute path. */
  label: string;
  /** Absolute path, so a caller can remember it was delivered. */
  path: string;
  /** 1 for the project file, 0 for the personal one. Higher is kept first. */
  specificity: number;
  content: string;
  bytes: number;
};

type ReadResult = { file: InstructionFile } | { note: string };

function personalPath(): string {
  return path.join(homedir(), ".agents", "AGENTS.md");
}

function projectPath(): string {
  // `confine` rejects a symlink that resolves outside the workspace, which is
  // the same rule every other file read follows. A repository cannot therefore
  // ship `AGENTS.md` as a link to `/etc/passwd` and have it read into context.
  return confine("AGENTS.md");
}

function readOne(label: string, specificity: number, absolute: string): ReadResult {
  if (!existsSync(absolute)) return { note: `no ${label}` };

  // Follows a symlink on purpose: a dotfiles-managed instruction file is a link,
  // and that is the normal case for the personal file.
  const stats = statSync(absolute);
  if (!stats.isFile()) return { note: `${label} is not a regular file` };
  if (stats.size === 0) return { note: `${label} is empty` };

  const content = readFileSync(absolute, "utf8");
  const bytes = Buffer.byteLength(content, "utf8");
  return { file: { label, path: absolute, specificity, content, bytes } };
}

/**
 * Read both instruction files, in full.
 *
 * There is no byte budget. An earlier version capped the total at 32 KiB and cut
 * the file that did not fit, which is the wrong trade for this content: an
 * AGENTS.md is the operator's standing instruction, and a silent cut removes
 * rules without saying which. It also caused real waste, because a file marked
 * `truncated` makes the agent read it again to see the rest, which delivered the
 * same text a second time.
 *
 * The project file is placed after the personal one, so a later, more specific
 * file wins where they disagree.
 */
export function collectInstructions(): {
  files: InstructionFile[];
  notes: string[];
} {
  const notes: string[] = [];
  const found: InstructionFile[] = [];

  const candidates = [
    { label: "~/.agents/AGENTS.md", specificity: 0, resolve: personalPath },
    { label: "AGENTS.md", specificity: 1, resolve: projectPath },
  ];

  for (const candidate of candidates) {
    let absolute: string;
    try {
      absolute = candidate.resolve();
    } catch (error) {
      // A ToolError here is the confinement refusal for a project symlink.
      const reason = error instanceof ToolError ? error.message : String(error);
      notes.push(`${candidate.label}: ${reason}`);
      continue;
    }
    const result = readOne(candidate.label, candidate.specificity, absolute);
    if ("note" in result) notes.push(result.note);
    else found.push(result.file);
  }

  found.sort((a, b) => a.specificity - b.specificity);
  return { files: found, notes };
}

/**
 * The root's top-level entries, directories first, with repositories marked.
 *
 * Marking `(git)` is the useful part when the root is not itself a repository:
 * it shows which subdirectories are projects, so the model knows where `git`
 * applies without a probe per directory.
 */
export function listTopLevel(): { entries: string[]; more: number } {
  const root = workspaceRoot();
  let names: string[];
  try {
    names = readdirSync(root).sort();
  } catch {
    return { entries: [], more: 0 };
  }

  const dirs: string[] = [];
  const files: string[] = [];
  for (const name of names) {
    if (name === ".git") continue;
    let isDirectory: boolean;
    try {
      isDirectory = statSync(path.join(root, name)).isDirectory();
    } catch {
      continue;
    }
    if (!isDirectory) {
      files.push(name);
      continue;
    }
    const repo = existsSync(path.join(root, name, ".git"));
    dirs.push(`${name}/${repo ? " (git)" : ""}`);
  }

  const all = [...dirs, ...files];
  return { entries: all.slice(0, MAX_ENTRIES), more: Math.max(0, all.length - MAX_ENTRIES) };
}

/**
 * A one-shot `git status` for the root, when the root is a repository.
 *
 * A workspace root that holds several repositories is a normal setup here, and
 * running status for each would cost one process per repo. The root is the only
 * one reported; the listing above marks the others, and the model can run
 * `git status` with a `cwd` when it needs them.
 *
 * Never throws: a missing `git`, a timeout, or a dirty-tree error degrades to a
 * note, because a briefing must not fail the tool.
 */
export async function gitSummary(): Promise<string[]> {
  const root = workspaceRoot();
  if (!existsSync(path.join(root, ".git"))) {
    return [
      "not a repository at the root. Directories marked (git) above are; inspect one with " +
        'run("git status", { cwd: "<dir>" }).',
    ];
  }
  try {
    const result = await runCommand("git status --porcelain=v1 --branch", {
      cwd: root,
      timeout: GIT_TIMEOUT,
    });
    if (result.timedOut) return [`git status timed out after ${GIT_TIMEOUT}s`];
    if (result.code !== 0) {
      const first = result.output.trim().split("\n")[0] ?? `exit ${result.code}`;
      return [`git status failed: ${first}`];
    }
    const lines = result.output.split("\n").filter((line) => line.trim());
    if (!lines.length) return ["clean"];
    const shown = lines.slice(0, MAX_GIT_LINES);
    if (lines.length > shown.length) {
      shown.push(`... ${lines.length - shown.length} more line(s)`);
    }
    return shown;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return [`git status unavailable: ${reason}`];
  }
}

/**
 * The `init` payload: instructions, the workspace layout, and the skill catalogue.
 *
 * A plain text block rather than JSON, because this is prose a model reads. The
 * element is not a security boundary: a repository controls the body either way,
 * so a forged closing tag would gain nothing a forged instruction would not.
 */
export async function renderInit(): Promise<{ text: string; paths: string[] }> {
  const { files, notes } = collectInstructions();

  let skills: SkillMeta[] = [];
  try {
    skills = listSkills();
  } catch (error) {
    notes.push(`skills: ${error instanceof ToolError ? error.message : String(error)}`);
  }

  const lines: string[] = [
    `<init root="${workspaceRoot()}" source="${rootSource}" files="${files.length}" skills="${skills.length}">`,
  ];

  if (files.length) {
    lines.push(
      "# Instructions",
      "Personal first, then project. A later file is more specific and overrides an earlier one; " +
        "the user's request overrides both.",
      // Without this, an agent reads a nested AGENTS.md "just in case" and pays
      // for the file twice: once as a readFile result and once as the block that
      // discovery was about to deliver anyway.
      "A nested AGENTS.md arrives by itself in an <agents> block the first time a call touches its " +
        "directory. Do not read one to check for it.",
    );
    for (const file of files) {
      lines.push("", `## ${file.label}`, "", file.content.trimEnd());
    }
  } else {
    lines.push(
      "# Instructions",
      "No AGENTS.md found. Follow the user's request and the conventions already visible in the code.",
      "A nested AGENTS.md arrives by itself in an <agents> block the first time a call touches its " +
        "directory. Do not read one to check for it.",
    );
  }

  lines.push(
    "",
    `# Skills (${skills.length})`,
    'Load one with skill({action:"load", name}) before following it.',
  );
  if (skills.length === 0) {
    lines.push("- none found");
  } else {
    for (const skill of skills) {
      const flag = skill.hidden ? " [hidden: use only when asked by name]" : "";
      lines.push(`- ${skill.name}${flag}: ${skill.description}`);
    }
  }

  // Nested instruction files are deliberately absent here. They are delivered by
  // discovery when a call touches their directory, which is when they apply.
  // Listing them up front would spend tokens on every session for trees the agent
  // may never open, and would invite reading them before they are relevant.

  // The layout is a briefing, not instructions: it saves the first exploratory
  // `listDir` and shows which subdirectories are repositories.
  const listing = listTopLevel();
  lines.push("", `# Workspace`, `${workspaceRoot()}/`);
  if (listing.entries.length === 0) {
    lines.push("- (empty or unreadable)");
  } else {
    for (const entry of listing.entries) lines.push(`- ${entry}`);
  }
  if (listing.more) lines.push(`- ... ${listing.more} more entr${listing.more === 1 ? "y" : "ies"}`);

  lines.push("", "# Git status", ...(await gitSummary()));

  // Only when rtk will actually run. It is off by default, and the model has no
  // use for a `raw` escape it never needs, so saying nothing is the honest
  // default. This is here rather than in the tool description because that
  // description is resent on every request and this is a per-session fact.
  if (rtkActive()) {
    lines.push(
      "",
      "# Command output",
      "Output from commands rtk has a filter for (git, ls, wc, find, and similar) may be a " +
        "summary rather than everything the command printed. Pass run(cmd, {raw: true}) when " +
        "you need it verbatim. rtk itself is refused as a command, so `raw` is the only way.",
    );
  }

  const agent = agentStatus();
  if (agent.active) {
    const details = [`backend: ${agent.backend}`];
    if (agent.forcedMode) details.push(`mode locked to ${agent.forcedMode}`);
    if (agent.defaultModel) details.push(`default model: ${agent.defaultModel}`);
    if (agent.noPoll) details.push("manual polling: if running, report id and let the user ask to check");
    lines.push("", "# Agent", `Local coding agent available via \`agent\` (${details.join(", ")}).`);
  }

  if (notes.length) {
    lines.push("", "# Notes");
    for (const note of notes) lines.push(`- ${note}`);
  }

  lines.push("</init>");
  return { text: lines.join("\n"), paths: files.map((file) => file.path) };
}

export type Discovered = {
  /** Rendered blocks, one per newly found file, most specific first. */
  blocks: string[];
  /** Absolute paths, so the caller can remember what was already delivered. */
  paths: string[];
};

/**
 * Instruction files between `dir` and the workspace root that were not delivered
 * yet, as `<agents>` blocks.
 *
 * This is what makes a workspace root that is not a repository usable. With the
 * root at, say, `~/projects`, reading `lucia/src/x.ts` should apply
 * `~/projects/lucia/AGENTS.md` without the model having to know to ask. Harnesses
 * behave the same way: touching a directory tree is what triggers discovery.
 *
 * Delivered once per file per session, tracked by the caller. Every file is sent
 * in full; there is no byte budget, because a cut instruction file silently
 * removes rules and invites a second read of the same file.
 */
export function discoverInstructions(dir: string, known: Set<string>): Discovered {
  const root = workspaceRoot();
  const absolute = path.resolve(root, dir);
  if (absolute !== root && !absolute.startsWith(root + path.sep)) return { blocks: [], paths: [] };

  const candidates: { label: string; file: string }[] = [];
  let current = absolute;
  for (;;) {
    const file = path.join(current, "AGENTS.md");
    if (!known.has(file) && existsSync(file)) {
      const label = path.relative(root, file);
      candidates.push({ label: label || "AGENTS.md", file });
    }
    if (current === root) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  const blocks: string[] = [];
  const paths: string[] = [];
  for (const candidate of candidates) {
    let content: string;
    try {
      if (!statSync(candidate.file).isFile()) continue;
      content = readFileSync(candidate.file, "utf8");
    } catch {
      continue;
    }
    if (!content.trim()) continue;

    // Never truncated. An AGENTS.md is the operator's standing instruction, and
    // a partial copy silently drops rules. The earlier budget also caused real
    // waste: a `truncated` marker makes the agent read the file itself to see
    // the rest, which delivers the same text a second time.
    paths.push(candidate.file);
    blocks.push(`<agents path="${candidate.label}">\n${content.trimEnd()}\n</agents>`);
  }

  return { blocks, paths };
}
