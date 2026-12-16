import { clip } from "./workspace.ts";

export type ResultFormat = "text" | "json";

export type Rendered = {
  text: string;
  format: ResultFormat;
  /** Whether `text` carries its own `<code_return>` frame. */
  framed: boolean;
};

/**
 * Strings at least this long, containing a newline, are lifted out of the JSON
 * body and appended as literal text.
 *
 * JSON escapes a newline as `\n`, so it costs two characters instead of one and
 * the reader parses `\n` rather than seeing a line break. On a 400-line file that
 * is 400 characters spent on line breaks alone, and the text stops being
 * scannable. Lifting it keeps one character per newline.
 */
const BLOCK_MIN_CHARS = 200;

/**
 * Reference marker as it appears inside the JSON body: `$ref::@@1`.
 *
 * The `$ref::` prefix is what makes it unmistakable. Inside a JSON string a bare
 * `@@1` reads as data, so a caller could not tell a reference from a value that
 * merely looks like one. The doubled `@` then guards the residual case where
 * real text contains the prefix.
 */
const REF_PREFIX = "$ref::";

/**
 * A short string that is exactly a reference. It would be indistinguishable from
 * a real one, so lifting is skipped for that result.
 */
const BLOCK_REF = /^\$ref::@@\d+$/;

/**
 * A tag inside lifted text that would pass for a block boundary.
 *
 * `<ref>` is the delimiter a reader looks for, so text containing it could forge
 * a block start or end. Lifting is skipped in that case.
 */
const FORGES_REF = /<\/?ref[\s>]/;

/**
 * A closing tag for the outer frame. JSON does not escape `<`, so a string value
 * containing this would end the frame early. Such a result is returned unframed
 * rather than silently truncated.
 */
const FORGES_FRAME = "</code_return>";

type Block = { id: string; text: string };

type Lifted = { shaped: unknown; blocks: Block[]; refForge: boolean; frameForge: boolean };

/**
 * Replace liftable strings with a short reference, keeping the JSON body
 * single-line so a structured result stays on one line per value.
 *
 * Two things make a result unsafe to frame or lift, and both are reported so the
 * caller can fall back instead of emitting an ambiguous or truncated result:
 * a string that already looks like a reference, and text that would close a tag
 * early. Correctness beats the size win on the rare result that trips either.
 */
function liftBlocks(value: unknown): Lifted {
  const blocks: Block[] = [];
  const seen = new WeakSet<object>();
  let refForge = false;
  let frameForge = false;

  const walk = (node: unknown): unknown => {
    if (typeof node === "string") {
      if (node.includes(FORGES_FRAME)) frameForge = true;
      if (node.length < BLOCK_MIN_CHARS || !node.includes("\n")) {
        if (BLOCK_REF.test(node)) refForge = true;
        return node;
      }
      // Only skip lifting THIS string when it contains a `<ref>` or `</ref>` tag.
      // Leaving it inline in JSON keeps sibling strings liftable without risk of
      // forging a block delimiter.
      if (FORGES_REF.test(node)) return node;
      const id = `@@${blocks.length + 1}`;
      blocks.push({ id, text: node });
      // The body holds the prefixed form; the tag holds the bare id.
      return `${REF_PREFIX}${id}`;
    }
    if (typeof node !== "object" || node === null) return node;
    if (seen.has(node)) return "[Circular]";
    seen.add(node);
    if (Array.isArray(node)) return node.map(walk);
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(node)) out[key] = walk(item);
    return out;
  };

  const shaped = walk(value);
  return { shaped, blocks, refForge, frameForge };
}

/**
 * Rows below this count do not pay for the header: the `{"fields":[...],"rows":`
 * wrapper costs more than the repeated keys it removes.
 */
const TABULAR_MIN_ROWS = 4;

function isPrimitive(value: unknown): boolean {
  return value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

/**
 * Encode a uniform array of flat objects as `{fields, rows}`.
 *
 * JSON repeats every key on every row, so a grep result of 100 hits writes
 * `"file"`, `"line"`, and `"text"` 100 times. Hoisting the keys into one header
 * and storing rows as arrays removes that repetition while staying valid JSON
 * that `JSON.parse` reads. This is the saving TOON provided, without a second
 * format.
 *
 * Returns undefined when the array is not uniform enough to be worth it: mixed
 * key sets, nested values, or simply no size win.
 */
function asTable(rows: unknown[]): { fields: string[]; rows: unknown[][] } | undefined {
  if (rows.length < TABULAR_MIN_ROWS) return undefined;
  const first = rows[0];
  if (typeof first !== "object" || first === null || Array.isArray(first)) return undefined;

  const fields = Object.keys(first);
  // A single column gains nothing: the wrapper costs more than the key saves.
  if (fields.length < 2) return undefined;

  for (const row of rows) {
    if (typeof row !== "object" || row === null || Array.isArray(row)) return undefined;
    const record = row as Record<string, unknown>;
    const keys = Object.keys(record);
    // Identical key sets only, so the header describes every row exactly.
    if (keys.length !== fields.length) return undefined;
    if (!fields.every((field) => keys.includes(field))) return undefined;
    if (!fields.every((field) => isPrimitive(record[field]))) return undefined;
  }

  const table = {
    fields,
    rows: rows.map((row) => fields.map((field) => (row as Record<string, unknown>)[field])),
  };
  // Measured, not assumed: keep the table only when it is actually shorter.
  return JSON.stringify(table).length < JSON.stringify(rows).length ? table : undefined;
}

/**
 * Replace every qualifying array in the tree with its tabular form.
 *
 * `seen` guards cycles. The lifting pass already replaces them on the path it
 * shapes, but the fallback path renders the original value, which can still be
 * self-referential. Without this guard a cyclic result throws a stack overflow
 * instead of being reported.
 */
function tabulate(value: unknown, seen = new WeakSet<object>()): unknown {
  if (Array.isArray(value)) {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    const rows = value.map((item) => tabulate(item, seen));
    return asTable(rows) ?? rows;
  }
  if (typeof value === "object" && value !== null) {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = tabulate(item, seen);
    return out;
  }
  return value;
}

/**
 * Call metadata for the frame's opening tag, so it does not need its own line.
 *
 * `ok` and `ms` used to sit on a bare `ok=true ms=16` line above the result.
 * Folding them into attributes costs nothing extra and keeps the whole result
 * inside one element.
 */
export type FrameMeta = { ok?: boolean; ms?: number; timedOut?: boolean };

/** Attributes for the opening tag. Values are quoted so the frame is valid XML. */
function tagAttributes(meta: FrameMeta, format: string): string {
  const parts: string[] = [];
  if (meta.ok !== undefined) parts.push(`ok="${meta.ok}"`);
  if (meta.ms !== undefined) parts.push(`ms="${meta.ms}"`);
  if (meta.timedOut) parts.push(`timed_out="true"`);
  parts.push(`format="${format}"`);
  return parts.join(" ");
}

/**
 * Frame the encoded body and append the lifted blocks.
 *
 * The tags are explicit so a reader knows where the encoded part ends and where
 * each block ends. A bare delimiter line cannot express the end of a block,
 * because file content can contain that line verbatim.
 */
/**
 * Water-filling budget allocator: short blocks keep their full text, and the
 * surplus is shared evenly among blocks that exceed their fair share.
 */
function allocateBudgets(lengths: number[], totalBudget: number): number[] {
  const order = lengths.map((len, index) => ({ len, index })).sort((a, b) => a.len - b.len);
  const caps = new Array<number>(lengths.length);
  let remaining = Math.max(0, totalBudget);
  let left = order.length;
  for (const { len, index } of order) {
    const share = Math.floor(remaining / left);
    const allocated = Math.min(len, share);
    caps[index] = allocated;
    remaining -= allocated;
    left -= 1;
  }
  return caps;
}

function frame(meta: FrameMeta, format: string, body: string, blocks: Block[], maxChars?: number): string {
  const open = `<code_return ${tagAttributes(meta, format)}>\n`;
  const close = `\n</code_return>`;
  const render = (b: string, list: Block[]): string => {
    const framed = `${open}${b}${close}`;
    if (!list.length) return framed;
    const refs = list.map((block) => `<ref id="${block.id}">\n${block.text}\n</ref>`).join("\n");
    return `${framed}\n${refs}`;
  };

  const full = render(body, blocks);
  if (maxChars === undefined || full.length <= maxChars) return full;

  // Clip inside the frame and inside each `<ref>` block rather than slicing the
  // rendered output in half, which would cut through XML tags and silently drop
  // sibling blocks.
  if (!blocks.length) {
    const innerBudget = Math.max(40, maxChars - open.length - close.length - 72);
    return render(clip(body, innerBudget), []);
  }

  const refWrappers = blocks.reduce(
    (sum, block) => sum + `\n<ref id="${block.id}">\n\n</ref>`.length,
    0,
  );
  const overhead = open.length + close.length + refWrappers;
  // Water-fill across the JSON body AND every lifted `<ref>` block together.
  // Small metadata bodies keep their full text untouched; a giant inline payload
  // (e.g. a noisy grep with context) shares the budget fairly instead of starving
  // sibling `readFile` `<ref>` blocks down to a handful of lines.
  const totalBudget = Math.max((blocks.length + 1) * 80, maxChars - overhead);
  const caps = allocateBudgets(
    [body.length, ...blocks.map((block) => block.text.length)],
    totalBudget,
  );
  const bodyCap = caps[0]!;
  const fittedBody = body.length <= bodyCap ? body : clip(body, Math.max(40, bodyCap - 72));
  const fittedBlocks = blocks.map((block, index) => {
    const cap = caps[index + 1]!;
    if (block.text.length <= cap) return block;
    // Reserve room for clip's elision marker (including optional line range) so total stays within budget.
    return { id: block.id, text: clip(block.text, Math.max(40, cap - 72)) };
  });

  return render(fittedBody, fittedBlocks);
}

/**
 * JSON with cycles replaced by "[Circular]" rather than throwing.
 *
 * A sandbox result is arbitrary caller data, so a self-referential object is
 * ordinary rather than exotic. Throwing here would turn a successful `code` run
 * into a transport-level error.
 */
function safeJson(value: unknown): string {
  const seen = new WeakSet<object>();
  return (
    JSON.stringify(value, (_key, item: unknown) => {
      if (typeof item === "object" && item !== null) {
        if (seen.has(item)) return "[Circular]";
        seen.add(item);
      }
      return item;
    }) ?? "null"
  );
}

/**
 * Render a tool result.
 *
 * Structured results are compact JSON, always. There is no alternative encoding
 * to choose between, so the output shape is predictable: one frame, one format.
 * Pretty-printed JSON is never used, because the indentation buys a model
 * nothing and costs a character per level per line.
 */
export function renderResult(
  value: unknown,
  meta: FrameMeta = {},
  options: { maxChars?: number } = {},
): Rendered {
  const maxChars = options.maxChars;
  const textResult = (text: string): Rendered =>
    // A value that would close the frame early is returned bare, since JSON does
    // not escape `<`. Everything else is framed, always.
    text.includes(FORGES_FRAME)
      ? { text: maxChars === undefined ? text : clip(text, maxChars), format: "text", framed: false }
      : { text: frame(meta, "text", text, [], maxChars), format: "text", framed: true };

  if (typeof value === "string") return textResult(value);
  if (value === undefined || value === null) return textResult("null");
  if (typeof value !== "object") return textResult(String(value));

  const { shaped, blocks, refForge, frameForge } = liftBlocks(value);
  // Fall back to the escaped encoding when a literal matches the ref marker, or
  // when framing is skipped (unframed JSON has nowhere to attach `<ref>` blocks).
  const skipLifting = refForge || frameForge;
  const target = skipLifting ? value : shaped;
  const kept = skipLifting ? [] : blocks;
  // Tabulate after lifting, so a lifted cell is just the short `$ref::@@1`
  // string and the table stays one line per row.
  const json = safeJson(tabulate(target));

  return {
    text: frameForge
      ? maxChars === undefined
        ? json
        : clip(json, maxChars)
      : frame(meta, "json", json, kept, maxChars),
    format: "json",
    framed: !frameForge,
  };
}
