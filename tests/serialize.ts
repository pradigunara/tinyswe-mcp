/**
 * Result encoding tests.
 *
 * The contract is now a single one: structured results are compact JSON inside
 * one `<code_return>` frame, and multi-line text is lifted out to a `<ref>`
 * block. These tests pin that contract, including the cases that must fall back
 * rather than emit an ambiguous result.
 */
import { renderResult } from "../src/serialize.ts";

let failures = 0;
function check(label: string, condition: boolean, detail = ""): void {
  if (condition) {
    console.log(`  ok   ${label}`);
  } else {
    failures += 1;
    console.log(`  FAIL ${label}${detail ? ` :: ${detail}` : ""}`);
  }
}

const pct = (from: number, to: number) => `${(((from - to) / from) * 100).toFixed(0)}%`;
const pretty = (v: unknown) => JSON.stringify(v, null, 2);
const compact = (v: unknown) => JSON.stringify(v);

/**
 * The encoded body inside the frame, which is what a decoder would be given.
 * Lifted `<ref>` blocks are appended after the closing tag, so they are dropped.
 * An unframed result is already just the body.
 */
const body = (text: string) => {
  if (!text.startsWith("<code_return")) return text;
  return text.slice(text.indexOf("\n") + 1, text.indexOf("\n</code_return>"));
};

/**
 * Reverse the `{fields, rows}` compaction, so a test can prove the encoding
 * loses nothing. A client that wants the original shape does the same thing.
 */
function unpack(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(unpack);
  if (typeof value !== "object" || value === null) return value;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 2 && Array.isArray(record.fields) && Array.isArray(record.rows)) {
    const fields = record.fields as string[];
    return (record.rows as unknown[][]).map((row) =>
      Object.fromEntries(fields.map((field, index) => [field, unpack(row[index])])),
    );
  }
  return Object.fromEntries(Object.entries(record).map(([key, item]) => [key, unpack(item)]));
}

/** Parse the frame body and undo the compaction, for a round-trip check. */
const decoded = (text: string) => unpack(JSON.parse(body(text)));

console.log("\n== shape: grep hits (uniform array of flat objects) ==");
const hits = [
  { file: "src/server.ts", line: 41, text: "server.registerTool(" },
  { file: "src/command.ts", line: 12, text: "export const DEFAULT_TIMEOUT = 120;" },
  { file: "src/tools.ts", line: 88, text: "export function grep(" },
  { file: "tests/unit.ts", line: 95, text: "const hits = grep(" },
];
const hitsOut = renderResult(hits);
check("uses json", hitsOut.format === "json", hitsOut.format);
check("beats pretty json", hitsOut.text.length < pretty(hits).length);
check("hoists keys into a header", body(hitsOut.text).startsWith('{"fields":["file","line","text"],"rows":[['), body(hitsOut.text));
check("round-trips through the table", JSON.stringify(decoded(hitsOut.text)) === JSON.stringify(hits), hitsOut.text);
console.log(
  `       pretty=${pretty(hits).length} compact=${compact(hits).length} tabulated=${body(hitsOut.text).length}`,
);

console.log("\n== the table is used only when it is uniform and shorter ==");
// Fewer than four rows: the header costs more than it saves.
const few = hits.slice(0, 3);
check("three rows stay as objects", body(renderResult(few).text).startsWith("[{"), body(renderResult(few).text));
// One column: the wrapper costs more than the repeated key.
const oneCol = Array.from({ length: 8 }, (_, i) => ({ name: `n${i}` }));
check("one column stays as objects", body(renderResult(oneCol).text).startsWith("[{"), body(renderResult(oneCol).text));
// Mixed key sets: no single header can describe every row.
const ragged = [
  { name: "a", size: 1 },
  { name: "b" },
  { name: "c", size: 3 },
  { name: "d" },
];
check("ragged rows stay as objects", body(renderResult(ragged).text).startsWith("[{"), body(renderResult(ragged).text));
// Nested values cannot go in a cell.
const nestedRows = Array.from({ length: 8 }, (_, i) => ({ id: i, meta: { a: 1 } }));
check("nested values stay as objects", body(renderResult(nestedRows).text).startsWith("[{"), body(renderResult(nestedRows).text));

// A nested array of uniform rows is tabulated too, and still round-trips.
const wrapped = { hits: Array.from({ length: 6 }, (_, i) => ({ file: `f${i}.ts`, line: i + 1 })) };
const wrappedOut = renderResult(wrapped);
check("tabulates a nested array", body(wrappedOut.text).includes('"fields":["file","line"]'), body(wrappedOut.text));
check("round-trips a nested table", JSON.stringify(decoded(wrappedOut.text)) === JSON.stringify(wrapped), wrappedOut.text);

console.log("\n== shape: irregular nested ==");
const nested = { a: { b: { c: [1, 2, { d: 3 }] } }, e: null };
const nestedOut = renderResult(nested);
check("uses json", nestedOut.format === "json", nestedOut.format);
check("body matches compact json exactly", body(nestedOut.text) === compact(nested));
check("round-trips", JSON.stringify(decoded(nestedOut.text)) === JSON.stringify(nested));

console.log("\n== shape: string array ==");
const files = ["src/api.ts", "src/command.ts", "src/sandbox.ts", "src/server.ts"];
const filesOut = renderResult(files);
check("uses json", filesOut.format === "json", filesOut.format);
check("round-trips", JSON.stringify(decoded(filesOut.text)) === JSON.stringify(files));

console.log("\n== shape: readFile result ==");
const read = { path: "notes.txt", startLine: 1, content: "1\talpha\n2\tbeta", totalLines: 2 };
const readOut = renderResult(read);
check("body matches compact json exactly", body(readOut.text) === compact(read));
check("round-trips", JSON.stringify(decoded(readOut.text)) === JSON.stringify(read));

console.log("\n== multi-line text is lifted out of the JSON body ==");
// The shape readFile actually returns for a 60-line read: the escaped form
// spent two characters per newline and one on every padded line number.
const lines = Array.from({ length: 60 }, (_, i) => `${i + 1}\texport const value${i + 1} = ${i + 1};`);
const fileText = lines.join("\n");
const fileResult = { path: "src/big.ts", startLine: 1, content: fileText, totalLines: 60 };
const fileOut = renderResult(fileResult);

check("keeps the text literal", fileOut.text.includes("export const value60 = 60;"), fileOut.text.slice(0, 120));
check("does not escape newlines", !fileOut.text.includes("\\n"), fileOut.text.slice(0, 200));
check("references the block with a prefix", fileOut.text.includes('"$ref::@@1"'), fileOut.text.slice(0, 200));
check("opens a frame", fileOut.text.startsWith('<code_return format="json">'), fileOut.text.slice(0, 120));
check("closes the frame", fileOut.text.includes("</code_return>"), fileOut.text.slice(0, 200));
check("labels the block with a bare id", fileOut.text.includes('<ref id="@@1">'), fileOut.text.slice(0, 200));
check("closes the block", fileOut.text.includes("</ref>"), fileOut.text.slice(0, 200));
check("reports that it framed itself", fileOut.framed, String(fileOut.framed));
check(
  "keeps every line of the file",
  lines.every((line) => fileOut.text.includes(line)),
);
check("beats the escaped encoding", fileOut.text.length < compact(fileResult).length, fileOut.text.slice(0, 120));
console.log(
  `       compact=${compact(fileResult).length} lifted=${fileOut.text.length} ` +
    `(saved ${pct(compact(fileResult).length, fileOut.text.length)})`,
);

// Multiple large strings each get their own reference.
const two = renderResult({ first: "a\n".repeat(200), second: "b\n".repeat(200) });
check(
  "lifts each large string separately",
  two.text.includes("$ref::@@1") && two.text.includes("$ref::@@2"),
  two.text.slice(0, 200),
);

// A short multi-line string is not worth the indirection.
const short = renderResult({ note: "alpha\nbeta" });
check("leaves a short multi-line string inline", !short.text.includes("$ref::"), short.text);

console.log("\n== a reference cannot be confused with literal text ==");
// A literal "@1" or "@@1" next to a real block is just data: only the prefixed
// form is a reference, so neither is ambiguous any more.
const literal = renderResult({ literal: "@@1", body: "x\n".repeat(150) });
check("a literal @@1 stays literal", literal.text.includes('"@@1"'), literal.text.slice(0, 120));
check("a real reference is still emitted", literal.text.includes("$ref::@@1"), literal.text.slice(0, 160));

// The prefixed form is unlikely but not impossible, so an exact match falls back
// to the escaped encoding instead of emitting an ambiguous reference.
const collide = renderResult({ literal: "$ref::@@1", body: "y\n".repeat(150) });
check("falls back when a literal matches the marker", !collide.text.includes("<ref id="), collide.text.slice(0, 120));
check("keeps the large text in a collision", collide.text.includes("\\n"), collide.text.slice(0, 120));

console.log("\n== content cannot forge a delimiter ==");
// `<ref>` is the delimiter a reader looks for, so text containing it must not
// lift: a forged block start would be indistinguishable from a real one.
const forged = renderResult({ body: `<ref id="@@1">\ntext\nmore\n${"z".repeat(250)}` });
// An escaped literal renders as `<ref id=\"...`, so only a real emitted block
// contains the unescaped `<ref id="`.
check("a forged ref tag does not lift", !forged.text.includes('<ref id="'), forged.text.slice(0, 160));
check("a forged ref tag survives verbatim", forged.text.includes("<ref id="), forged.text.slice(0, 160));

// A close tag inside the value would end the frame early, so it is returned bare.
const closes = renderResult({ body: "a</code_return>b", padding: "c".repeat(40) });
check("a forged close tag is not framed", !closes.framed, String(closes.framed));
check("a forged close tag keeps its text", closes.text.includes("</code_return>"), closes.text.slice(0, 140));

// A close tag inside lifted text would truncate that block.
const closesRef = renderResult({ body: `line\n</ref>\nmore\n${"q".repeat(250)}` });
check("a forged ref close does not lift", !closesRef.text.includes('<ref id="'), closesRef.text.slice(0, 140));
check("a forged ref close keeps its text", closesRef.text.includes("</ref>"), closesRef.text.slice(0, 140));

// A forged ref tag only keeps THAT string inline; sibling strings still lift.
const mixedRef = renderResult({
  forged: `line\n</ref>\nmore\n${"q".repeat(250)}`,
  clean: "alpha\n".repeat(80),
});
check("forged ref does not block sibling lifting", mixedRef.text.includes('<ref id="@@1">'), mixedRef.text.slice(0, 200));
check("sibling lifts while forged string stays inline", mixedRef.text.includes('"$ref::@@1"') && mixedRef.text.includes("\\n</ref>\\n"));

// When framing is skipped due to </code_return>, no dangling $ref markers may remain.
const closesWithSibling = renderResult({
  breaker: "a</code_return>b",
  sibling: "beta\n".repeat(80),
});
check("unframed fallback emits no dangling $ref", !closesWithSibling.framed && !closesWithSibling.text.includes("$ref::"), closesWithSibling.text.slice(0, 160));
check("unframed fallback keeps sibling text inline", closesWithSibling.text.includes("beta\\nbeta"));

console.log("\n== maxChars clipping preserves frame and ref boundaries ==");
const clippedMulti = renderResult(
  {
    short: "s\n".repeat(120),
    bigA: Array.from({ length: 400 }, (_, i) => `A-${i + 1}: ${"x".repeat(40)}`).join("\n"),
    bigB: Array.from({ length: 400 }, (_, i) => `B-${i + 1}: ${"y".repeat(40)}`).join("\n"),
  },
  { ok: true, ms: 5 },
  { maxChars: 6_000 },
);
check("clipped multi-ref stays framed", clippedMulti.text.startsWith("<code_return ") && clippedMulti.text.includes("</code_return>"));
check(
  "clipped multi-ref keeps all three ref blocks intact",
  clippedMulti.text.includes('<ref id="@@1">') &&
    clippedMulti.text.includes('<ref id="@@2">') &&
    clippedMulti.text.includes('<ref id="@@3">') &&
    (clippedMulti.text.match(/<\/ref>/g)?.length ?? 0) === 3,
  clippedMulti.text.slice(0, 200),
);
check("water-filling leaves the short ref unclipped", clippedMulti.text.includes("s\n".repeat(120)));
check("clipped multi-ref respects the total budget", clippedMulti.text.length <= 6_200, `len=${clippedMulti.text.length}`);

// A huge inline JSON body (e.g. noisy grep with context) must share the budget
// with lifted `<ref>` blocks instead of starving sibling readFile results.
const hugeBodyPlusRefs = renderResult(
  {
    grep: Array.from({ length: 120 }, (_, i) => ({
      path: `src/file-${i}.ts`,
      line: i + 1,
      text: `match ${i} ${"z".repeat(80)}`,
      before: [`ctx-a-${i} ${"p".repeat(40)}`],
      after: [`ctx-b-${i} ${"q".repeat(40)}`],
    })),
    readA: Array.from({ length: 40 }, (_, i) => `READ_A_LINE_${i + 1}: ${"a".repeat(30)}`).join("\n"),
    readB: Array.from({ length: 40 }, (_, i) => `READ_B_LINE_${i + 1}: ${"b".repeat(30)}`).join("\n"),
  },
  { ok: true, ms: 9 },
  { maxChars: 12_000 },
);
check(
  "huge inline body does not starve lifted readFile refs",
  hugeBodyPlusRefs.text.includes("READ_A_LINE_20:") &&
    hugeBodyPlusRefs.text.includes("READ_A_LINE_40:") &&
    hugeBodyPlusRefs.text.includes("READ_B_LINE_20:") &&
    hugeBodyPlusRefs.text.includes("READ_B_LINE_40:"),
  `len=${hugeBodyPlusRefs.text.length}`,
);
check(
  "huge inline body is clipped to stay within maxChars",
  hugeBodyPlusRefs.text.includes("chars elided") && hugeBodyPlusRefs.text.length <= 12_200,
  `len=${hugeBodyPlusRefs.text.length}`,
);

console.log("\n== every result is framed, with call metadata on the tag ==");
const tiny = renderResult({ path: "a.ts", bytes: 7 });
check("a small result is framed", tiny.framed, String(tiny.framed));
check("a small result opens a frame", tiny.text.startsWith('<code_return format="json">'), tiny.text);
check("a small result closes its frame", tiny.text.endsWith("</code_return>"), tiny.text);

// `ok` and `ms` belong on the tag, not on a separate line above the result.
const metad = renderResult({ path: "a.ts", bytes: 7 }, { ok: true, ms: 16 });
check("carries ok on the tag", metad.text.startsWith('<code_return ok="true" ms="16" format="json">'), metad.text);
check("carries no separate status line", !metad.text.includes("ok=true ms=16\n"), metad.text);

const timed = renderResult("slow", { ok: false, ms: 120000, timedOut: true });
check("marks a timeout on the tag", timed.text.includes('timed_out="true"'), timed.text);
check("a timed-out text result is still framed", timed.framed, String(timed.framed));

const big = renderResult({ rows: Array.from({ length: 60 }, (_, i) => ({ i, name: `row-${i}` })) });
check("a large result is framed", big.framed, String(big.framed));
check("a large result opens a frame", big.text.startsWith('<code_return format="json">'), big.text.slice(0, 80));

console.log("\n== scalars are framed but not encoded ==");
// A scalar has no structure to encode, so it stays verbatim inside the frame.
check("string is not encoded", body(renderResult("plain text").text) === "plain text");
check("string reports text format", renderResult("plain text").format === "text");
check("string is framed", renderResult("plain text").framed);
check("string declares text format", renderResult("plain text").text.includes('format="text"'));
check("null renders as null", body(renderResult(null).text) === "null");
check("undefined renders as null", body(renderResult(undefined).text) === "null");
check("number renders as text", body(renderResult(42).text) === "42");

console.log("\n== unencodable values fall back ==");
const cyclic: Record<string, unknown> = { name: "loop" };
cyclic.self = cyclic;
const cyclicOut = renderResult(cyclic);
check("cyclic value does not throw", typeof cyclicOut.text === "string");
check("cyclic value is marked", cyclicOut.text.includes("[Circular]"), cyclicOut.text.slice(0, 120));

// The fallback path renders the original value, which can still be cyclic.
const cyclicForced: Record<string, unknown> = { literal: "$ref::@@1", rows: [] };
cyclicForced.self = cyclicForced;
let forcedText = "";
try {
  forcedText = renderResult(cyclicForced).text;
  check("cyclic value on the fallback path does not throw", true);
} catch (error) {
  check("cyclic value on the fallback path does not throw", false, (error as Error).message);
}
check("cyclic value on the fallback path is marked", forcedText.includes("[Circular]"), forcedText.slice(0, 120));

console.log(`\n${failures === 0 ? "SERIALIZE TESTS PASSED" : `${failures} FAILURE(S)`}`);
process.exit(failures === 0 ? 0 : 1);
