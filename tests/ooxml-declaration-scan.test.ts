// T-008b: the OOXML validator no longer upper-cases every XML chunk. Every sample the old scan rejected must still be
// rejected; `oldScanRejects` is the removed code, kept verbatim as the reference.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import test from "node:test";
import { ZipFile } from "yazl";
import { SecureXlsxArchiveValidator, ooxmlDeclarationScanner } from "../src/modules/north/data/import-archive-validator.js";
import { DomainError } from "../src/shared/errors.js";
import { baseParts } from "./support/xlsx-fixtures.js";

function oldScanRejects(chunks: string[], relationshipPart: boolean) {
  let xmlTail = "";
  for (const chunk of chunks) {
    const probe = (xmlTail + chunk).toUpperCase();
    if (probe.includes("<!DOCTYPE") || probe.includes("<!ENTITY")) return true;
    if (relationshipPart && /TARGETMODE\s*=\s*["']EXTERNAL["']/.test(probe)) return true;
    xmlTail = probe.slice(-128);
  }
  return false;
}

function newScanRejects(chunks: string[], relationshipPart: boolean) {
  const scan = ooxmlDeclarationScanner(relationshipPart);
  try {
    for (const chunk of chunks) scan(chunk);
    return false;
  } catch (error) {
    if (error instanceof DomainError && error.code === "IMPORT_OOXML_ACTIVE_CONTENT") return true;
    throw error;
  }
}

const patterns = ["<!DOCTYPE", "<!ENTITY", `TARGETMODE="EXTERNAL"`, `TARGETMODE = 'EXTERNAL'`];
const relationship = (pattern: string) => pattern.startsWith("TARGETMODE");

test("every code point in every pattern position: the new scan decides exactly as the upper-cased scan", () => {
  // Outside the BMP no character upper-cases to anything a pattern contains, so the BMP is the whole search space.
  const used = new Set(patterns.join("") + "\t\n\u00a0");
  for (let code = 0x10000; code <= 0x10ffff; code += 1)
    assert.ok(![...String.fromCodePoint(code).toUpperCase()].some((character) => used.has(character)), `U+${code.toString(16)}`);
  let oldRejections = 0;
  for (let code = 0; code <= 0xffff; code += 1) {
    if (code >= 0xd800 && code <= 0xdfff) continue;
    const character = String.fromCharCode(code);
    for (const pattern of patterns) for (let index = 0; index < pattern.length; index += 1) {
      const sample = pattern.slice(0, index) + character + pattern.slice(index + 1);
      for (const variant of [sample, sample.toLowerCase()]) {
        const old = oldScanRejects([variant], relationship(pattern));
        if (old) oldRejections += 1;
        assert.equal(newScanRejects([variant], relationship(pattern)), old, `U+${code.toString(16)} at ${index} in ${JSON.stringify(variant)}`);
      }
    }
  }
  assert.ok(oldRejections > 100, `${oldRejections} rejected samples`);
});

test("the non-ASCII spellings the upper-cased scan caught are still rejected", () => {
  for (const sample of ["<!entıty x 'y'>", "<!ENTITẙ x>", "<!DocType w>", "ﬅargetmode='external'", "targetmode\t=\n\"External\""] as const) {
    const rels = sample.toLowerCase().includes("mode");
    assert.equal(oldScanRejects([sample], rels), true, sample);
    assert.equal(newScanRejects([sample], rels), true, sample);
  }
  assert.equal(newScanRejects([`<?xml version="1.0"?><worksheet><c t="inlineStr"><is><t>&lt;!DOCTYPE</t></is></c></worksheet>`], false), false, "escaped text is data, as before");
  assert.equal(newScanRejects([`<Relationship TargetMode="Internal" Target="x"/>`], true), false);
  assert.equal(newScanRejects([`<x TargetMode="External"/>`], false), false, "external targets are only checked in .rels parts, as before");
});

test("declarations split across chunks: every split the old scan caught is still caught", () => {
  const samples = [
    `<?xml version="1.0"?><!DOCTYPE worksheet [<!ENTITY xxe SYSTEM 'file:///etc/passwd'>]><worksheet/>`,
    `<Relationships><Relationship TargetMode="External" Target="https://example.invalid/data"/></Relationships>`,
    `<Relationships><Relationship ${"x".repeat(200)} targetMode = 'external' Target="y"/></Relationships>`,
    `${"ß".repeat(300)}<!entıty a "b">`,
    `${"ß".repeat(120)}<!DOC${"ß".repeat(3)}`, // never a declaration: both must accept
  ];
  for (const sample of samples) for (let split = 0; split <= sample.length; split += 1) for (const second of [sample.length, split + 7]) {
    const chunks = [sample.slice(0, split), sample.slice(split, second), sample.slice(second)];
    const rels = sample.includes("Relationship");
    if (oldScanRejects(chunks, rels)) assert.equal(newScanRejects(chunks, rels), true, `${JSON.stringify(sample.slice(0, 40))} split at ${split}/${second}`);
  }
});

test("random fuzz with case variants, look-alikes, whitespace and random chunking", () => {
  let seed = 0x5eed;
  const random = (n: number) => { seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff; return seed % n; };
  const alphabet = [..."<!DOCTYPENTIRGMXAL doctypentirgmxal=\"'\t\n>", "ı", "ẙ", "ﬅ", "ß", "ſ", "\u00a0", "\u0308", "İ", "K"];
  let rejected = 0;
  for (let round = 0; round < 50_000; round += 1) {
    const base = patterns[random(patterns.length)]!;
    let text = "";
    for (const character of base) text += random(6) === 0 ? alphabet[random(alphabet.length)]! : random(2) ? character : character.toLowerCase();
    text = Array.from({ length: random(4) }, () => alphabet[random(alphabet.length)]).join("") + text;
    const cuts = [random(text.length + 1), random(text.length + 1)].sort((a, b) => a - b);
    const chunks = [text.slice(0, cuts[0]), text.slice(cuts[0], cuts[1]), text.slice(cuts[1])];
    const old = oldScanRejects(chunks, relationship(base));
    if (old) { rejected += 1; assert.equal(newScanRejects(chunks, relationship(base)), true, JSON.stringify(chunks)); }
  }
  assert.ok(rejected > 1_000, `${rejected} rejected samples`);
});

/** The old suite's malicious workbooks plus case and look-alike variants, through the full validator. */
test("malicious workbooks the old validator rejected are still rejected end to end", async () => {
  const validator = new SecureXlsxArchiveValidator();
  const archive = async (parts: Record<string, string>) => {
    const zip = new ZipFile();
    for (const [name, content] of Object.entries({ ...baseParts({ rows: `<row r="1"><c r="A1"><v>1</v></c></row>` }), ...parts })) zip.addBuffer(Buffer.from(content as string), name);
    zip.end();
    const chunks: Buffer[] = [];
    for await (const chunk of zip.outputStream) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
  };
  const validate = async (bytes: Buffer) => validator.validate({ filename: "x.xlsx", size: bytes.byteLength, checksum: "a".repeat(64), openPrivateRead: async () => Readable.from([bytes]), signal: new AbortController().signal });
  assert.equal(await validate(await archive({})), "APPROVED");
  const sheet = (body: string) => ({ "xl/worksheets/sheet1.xml": `${body}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/></worksheet>` });
  const rels = (attribute: string) => ({ "xl/worksheets/_rels/sheet1.xml.rels": `<Relationships><Relationship Id="r" Type="t" Target="https://example.invalid/x" ${attribute}/></Relationships>` });
  const malicious = {
    doctype: sheet(`<!DOCTYPE worksheet [<!ENTITY xxe SYSTEM 'file:///etc/passwd'>]>`),
    lowercaseDoctype: sheet(`<!doctype worksheet>`),
    entityOnly: { "xl/sharedStrings.xml": `<sst><!ENTITY a "b"><si><t>x</t></si></sst>` },
    dotlessEntity: sheet(`<!entıty a "b">`),
    ringEntity: sheet(`<!ENTITẙ a "b">`),
    paddedDoctype: sheet(`<!--${randomBytes(48_000).toString("base64")}--><!DOCTYPE w>`), // past the first inflate chunk
    externalRelationship: rels(`TargetMode="External"`),
    externalSingleQuotes: rels(`targetmode = 'EXTERNAL'`),
    externalLigature: rels(`ﬅargetMode="External"`),
  };
  for (const [name, parts] of Object.entries(malicious))
    await assert.rejects(validate(await archive(parts)), (error) => error instanceof DomainError && error.code === "IMPORT_OOXML_ACTIVE_CONTENT", name);
});
