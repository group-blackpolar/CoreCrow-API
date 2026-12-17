// Sandboxed XLSX child (node --permission, empty env, no network/child-process/worker access).
//   analyze     <file> analyze     -         <limits.json> <spillDir>   -> one small JSON document
//   analyze     <file> analyze-artifact - ...                            -> same, and writes spill/artifact-<sheet>.tsv.gz (T-007)
//   materialize <file> materialize <mapping> <limits.json> <spillDir>   -> NDJSON batches, then a final {"ok":true,"done":true} line
//   count       <file> count       <mapping> <limits.json> <spillDir>   -> same validation and coercion, no rows, only the final line
// stdout writes honor backpressure: the parent reads the pipe incrementally and the child pauses on a full pipe.
// When the mapping carries `artifact`, <file> is a verified artifact instead of the workbook: same rows, same coerce().
import * as fs from "node:fs";
import * as zlib from "node:zlib";
import { StringDecoder } from "node:string_decoder";
import { Buffer } from "node:buffer";
import process from "node:process";
import { createHash } from "node:crypto";
import { openWorkbook, XlsxReadError } from "./xlsx-stream-reader.mjs";

const PARSER_VERSION = "ooxml-stream-1";
const BATCH_ROWS = 500;
const BATCH_BYTES = 512 * 1024;

class ImportError extends Error {
  constructor(code) { super(code); this.code = code; }
}
const fail = (code) => { throw new ImportError(code); };

function write(text) {
  return new Promise((resolve, reject) => {
    if (process.stdout.write(text, (error) => error && reject(error))) resolve();
    else process.stdout.once("drain", resolve);
  });
}

function profile(cell, value, limits) {
  if (cell.t === "b") value.boolean = true;
  else if (cell.t === "d") value.date = true;
  else if (cell.t === "n") {
    if (Number.isSafeInteger(cell.v)) value.integer = true;
    else value.decimal = true;
  } else {
    if (Buffer.byteLength(cell.v, "utf8") > limits.maximumCellTextBytes) fail("IMPORT_CELL_LIMIT_EXCEEDED");
    value.text = true;
  }
}

function inferred(value) {
  const kinds = Object.values(value).filter(Boolean).length;
  if (!kinds) return "EMPTY";
  if (value.integer && value.decimal && kinds === 2) return "DECIMAL";
  if (kinds > 1) return "MIXED";
  if (value.integer) return "INTEGER";
  if (value.decimal) return "DECIMAL";
  if (value.boolean) return "BOOLEAN";
  if (value.date) return "DATE";
  return "TEXT";
}

// ---------- normalized artifact (T-007 step 2, ADR-DE2-001 §7) ----------
// One line per row the reader yields: `<row index>\t<cell>\t<cell>...`, COPY-text escaping. A cell is empty (no value)
// or its reader type followed by its value: `s`/`e` text, `n` the number as JS prints it (round-trips exactly), `d` epoch
// milliseconds, `b1`/`b0`. Decoding gives back the exact `{ t, v }` cells, so materialize() and coerce() see what they
// would have seen reading the workbook. Written as gzip members (concatenated members are one valid gzip stream).
const ESCAPED = { "\\": "\\\\", "\t": "\\t", "\n": "\\n", "\r": "\\r" };
const UNESCAPED = { "\\": "\\", t: "\t", n: "\n", r: "\r" };

function encodeRow(row) {
  let line = String(row.index);
  for (let column = 0; column < row.cells.length; column += 1) {
    const cell = row.cells[column];
    line += "\t";
    if (!cell) continue;
    if (cell.t === "n") line += `n${cell.v}`;
    else if (cell.t === "d") line += `d${cell.v.getTime()}`;
    else if (cell.t === "b") line += cell.v ? "b1" : "b0";
    // A lone surrogate (from an `_xD800_` escape) would not survive UTF-8: no artifact, materialization reads the workbook.
    else if (!cell.v.isWellFormed()) throw new Error("text is not well-formed UTF-16");
    else line += cell.t + cell.v.replace(/[\\\t\n\r]/g, (character) => ESCAPED[character]);
  }
  return `${line}\n`;
}

function decodeRow(line) {
  const fields = line.split("\t");
  const index = Number(fields[0]);
  if (!Number.isSafeInteger(index) || index < 0) fail("IMPORT_ARTIFACT_INVALID");
  const cells = [];
  for (let column = 1; column < fields.length; column += 1) {
    const field = fields[column];
    if (!field) continue;
    const t = field[0];
    const raw = field.slice(1);
    if (t === "n") cells[column - 1] = { t, v: Number(raw) };
    else if (t === "d") cells[column - 1] = { t, v: new Date(Number(raw)) };
    else if (t === "b") cells[column - 1] = { t, v: raw === "1" };
    else if (t === "s" || t === "e") cells[column - 1] = { t, v: raw.includes("\\") ? raw.replace(/\\(.)/g, (_, character) => UNESCAPED[character] ?? fail("IMPORT_ARTIFACT_INVALID")) : raw };
    else fail("IMPORT_ARTIFACT_INVALID");
  }
  return { index, cells };
}

class ArtifactWriter {
  constructor(path) { this.fd = fs.openSync(path, "wx", 0o600); this.text = ""; }
  row(row) { this.text += encodeRow(row); if (this.text.length >= 1 << 20) this.flush(); }
  flush() { if (this.text) fs.writeFileSync(this.fd, zlib.gzipSync(this.text, { level: 1 })); this.text = ""; }
  close() { this.flush(); fs.closeSync(this.fd); }
}

/** A workbook-shaped view of one sheet's artifact: `rows()` yields exactly what the reader yielded during analysis. */
function openArtifact(path, mapping) {
  if (mapping.artifact.parserVersion !== PARSER_VERSION) fail("IMPORT_ARTIFACT_STALE");
  const sheets = [];
  sheets[mapping.sheetOrdinal] = "artifact";
  return {
    sheets,
    async *rows(ordinal) {
      if (ordinal !== mapping.sheetOrdinal) fail("IMPORT_ARTIFACT_INVALID");
      const source = fs.createReadStream(path);
      const gunzip = zlib.createGunzip();
      source.once("error", (error) => gunzip.destroy(error));
      const decoder = new StringDecoder("utf8");
      let carry = "";
      try {
        for await (const chunk of source.pipe(gunzip)) {
          const lines = (carry + decoder.write(chunk)).split("\n");
          carry = lines.pop();
          for (const line of lines) yield decodeRow(line);
        }
      } finally {
        source.destroy();
      }
      if (carry + decoder.end()) fail("IMPORT_ARTIFACT_INVALID");
    },
    close() {},
  };
}

// The artifact is an optimization: if it cannot be written, analysis still succeeds and reports `artifact: false`.
async function analyze(book, limits, artifactDirectory) {
  const sheets = [];
  let artifact = Boolean(artifactDirectory);
  const tryArtifact = (work) => { if (!artifact) return; try { work(); } catch { artifact = false; } };
  for (let ordinal = 0; ordinal < book.sheets.length; ordinal += 1) {
    const counters = { cells: 0, maximumRowIndex: -1, maximumColumnIndex: -1 };
    const headers = [];
    const states = [];
    const counts = [];
    let writer;
    tryArtifact(() => { writer = new ArtifactWriter(`${artifactDirectory}/artifact-${ordinal}.tsv.gz`); });
    for await (const row of book.rows(ordinal, counters)) {
      tryArtifact(() => writer.row(row));
      row.cells.forEach((cell, column) => {
        if (!cell) return;
        if (row.index === 0) {
          const raw = cell.t === "d" ? cell.v.toISOString() : String(cell.v);
          headers[column] = raw.trim().slice(0, 255) || null;
          return;
        }
        states[column] ??= { text: false, integer: false, decimal: false, boolean: false, date: false };
        counts[column] = (counts[column] ?? 0) + 1;
        profile(cell, states[column], limits);
      });
    }
    const columnCount = counters.maximumColumnIndex + 1;
    const rowCount = counters.maximumRowIndex + 1;
    const columns = Array.from({ length: columnCount }, (_, sourceOrdinal) => {
      const nonEmptyCount = counts[sourceOrdinal] ?? 0;
      return {
        ordinal: sourceOrdinal, header: headers[sourceOrdinal] ?? null,
        inferredType: inferred(states[sourceOrdinal] ?? {}), nonEmptyCount, nullable: nonEmptyCount < Math.max(rowCount - 1, 0),
      };
    });
    sheets.push({ ordinal, name: book.sheets[ordinal].slice(0, 255), rowCount, columnCount, columns });
    tryArtifact(() => writer.close());
  }
  return { workbook: { sheets }, artifact };
}

const empty = (value) => value === undefined || value === null || value === "";

function coerce(cell, type, nullable, limits) {
  if (!cell || empty(cell.v)) {
    if (!nullable) fail("IMPORT_REQUIRED_VALUE_MISSING");
    return null;
  }
  if (cell.t === "e") fail("IMPORT_VALUE_TYPE_INVALID");
  if (type === "TEXT") {
    const value = cell.v instanceof Date ? cell.v.toISOString() : String(cell.v);
    if (Buffer.byteLength(value, "utf8") > limits.maximumCellTextBytes) fail("IMPORT_CELL_LIMIT_EXCEEDED");
    return value;
  }
  if (type === "INTEGER") {
    if (typeof cell.v === "number") {
      if (!Number.isSafeInteger(cell.v)) fail("IMPORT_VALUE_TYPE_INVALID");
      return cell.v;
    }
    const raw = String(cell.v).trim();
    if (!/^-?\d+$/.test(raw)) fail("IMPORT_VALUE_TYPE_INVALID");
    const value = BigInt(raw);
    if (value < BigInt(Number.MIN_SAFE_INTEGER) || value > BigInt(Number.MAX_SAFE_INTEGER)) fail("IMPORT_VALUE_TYPE_INVALID");
    return Number(value);
  }
  if (type === "DECIMAL") {
    if (typeof cell.v === "number") return String(cell.v);
    const raw = String(cell.v).trim();
    if (!/^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(raw)) fail("IMPORT_VALUE_TYPE_INVALID");
    return raw;
  }
  if (type === "BOOLEAN") {
    if (typeof cell.v === "boolean") return cell.v;
    const normalized = String(cell.v).trim().toLowerCase();
    if (["true", "1", "yes", "si", "sí"].includes(normalized)) return true;
    if (["false", "0", "no"].includes(normalized)) return false;
    fail("IMPORT_VALUE_TYPE_INVALID");
  }
  if (type === "TIME" && typeof cell.v === "string") {
    const raw = cell.v.trim();
    if (!/^\d{2}:\d{2}(?::\d{2})?$/.test(raw)) fail("IMPORT_VALUE_TYPE_INVALID");
    return raw.length === 5 ? `${raw}:00` : raw;
  }
  if (!(cell.v instanceof Date) && (typeof cell.v !== "string" || !/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(cell.v.trim()))) fail("IMPORT_VALUE_TYPE_INVALID");
  const date = cell.v instanceof Date ? cell.v : new Date(cell.v.trim());
  if (Number.isNaN(date.getTime())) fail("IMPORT_VALUE_TYPE_INVALID");
  if (type === "DATE") return date.toISOString().slice(0, 10);
  if (type === "TIME") return date.toISOString().slice(11, 19);
  if (type === "DATETIME") return date.toISOString();
  fail("IMPORT_VALUE_TYPE_INVALID");
}

async function materialize(book, mapping, limits, emit) {
  if (!book.sheets[mapping.sheetOrdinal]) fail("IMPORT_MAPPING_INVALID");
  const columns = mapping.columns.filter((column) => column.action !== "IGNORE");
  let batch = [];
  let batchBytes = 0;
  let outputBytes = 0;
  let rowCount = 0;
  let skipped = 0;
  const seen = mapping.duplicates === "SKIP_EXACT" ? new Set() : null;
  const flush = async () => {
    if (!batch.length) return;
    if (!emit) { batch = []; batchBytes = 0; return; }
    const line = `${JSON.stringify({ rows: batch })}\n`;
    outputBytes += Buffer.byteLength(line, "utf8");
    if (outputBytes > limits.maximumOutputBytes) fail("IMPORT_MATERIALIZER_OUTPUT_LIMIT");
    batch = []; batchBytes = 0;
    await write(line);
  };
  for await (const row of book.rows(mapping.sheetOrdinal)) {
    if (row.index < mapping.headerRow) continue;
    const values = {};
    let populated = false;
    for (const column of columns) {
      const value = coerce(row.cells[column.sourceOrdinal], column.canonicalType, column.nullable, limits);
      if (value !== null) populated = true;
      values[column.fieldId] = value;
    }
    if (!populated) continue;
    if (seen) {
      // 128-bit digests keep memory at ~40 bytes per distinct row; rows are bounded by maximumRows.
      const digest = createHash("md5").update(JSON.stringify(values)).digest("base64");
      if (seen.has(digest)) { skipped += 1; continue; }
      seen.add(digest);
    }
    batch.push(values);
    rowCount += 1;
    batchBytes += 64 + Object.keys(values).length * 24;
    if (batch.length >= BATCH_ROWS || batchBytes >= BATCH_BYTES) await flush();
  }
  await flush();
  return { rowCount, skipped };
}

// Own resource usage, reported with the result (diagnostic only; T-002).
function usage() {
  const value = process.resourceUsage();
  return { maxRssKiB: value.maxRSS, cpuMs: Math.round((value.userCPUTime + value.systemCPUTime) / 1000) };
}

async function main() {
  const [path, mode, mappingPath, limitsPath, spillDirectory] = process.argv.slice(2);
  if (!path || !limitsPath || !spillDirectory) fail("IMPORT_ANALYZER_INVALID_INPUT");
  const limits = JSON.parse(fs.readFileSync(limitsPath, "utf8"));
  const materializing = mode === "materialize" || mode === "count";
  if (materializing && (!mappingPath || mappingPath === "-")) fail("IMPORT_ANALYZER_INVALID_INPUT");
  const mapping = materializing ? JSON.parse(fs.readFileSync(mappingPath, "utf8")) : null;
  const book = mapping?.artifact ? openArtifact(path, mapping) : await openWorkbook(path, limits, spillDirectory);
  try {
    if (materializing) {
      const { rowCount, skipped } = await materialize(book, mapping, limits, mode === "materialize");
      await write(`${JSON.stringify({ ok: true, done: true, parserVersion: PARSER_VERSION, rowCount, skippedDuplicates: skipped, ...usage() })}\n`);
    } else {
      const { workbook, artifact } = await analyze(book, limits, mode === "analyze-artifact" ? spillDirectory : undefined);
      await write(JSON.stringify({ ok: true, workbook, artifact, parserVersion: PARSER_VERSION, ...usage() }));
    }
  } finally {
    book.close();
  }
}

try {
  await main();
} catch (error) {
  const code = error instanceof ImportError || error instanceof XlsxReadError ? error.code : "IMPORT_WORKBOOK_INVALID";
  await write(`${JSON.stringify({ ok: false, code })}\n`);
  process.exitCode = 2;
}
