import { crc32, deflateRawSync } from "node:zlib";
import { fail } from "../../../shared/errors.js";

export const EXPORT_MIN_ROWS = 100;
/** Not a product limit: the rows an .xlsx sheet can hold under its header. CSV has no such ceiling. */
export const XLSX_MAX_ROWS = 1_048_575;

export type ExportValue = string | number | boolean | null | undefined;
export type ExportColumn = { key: string; label: string };

/** The count a reader may export: [100, total]. Anything else is a stable 422, decided from the real total. */
export function validateExportCount(total: number, count: number): number {
  if (total < EXPORT_MIN_ROWS) fail(422, "EXPORT_TOO_FEW_ROWS", `Exports need at least ${EXPORT_MIN_ROWS} matching rows; this selection has ${total}`);
  if (count < EXPORT_MIN_ROWS || count > total) fail(422, "EXPORT_COUNT_OUT_OF_RANGE", `Export count must be between ${EXPORT_MIN_ROWS} and ${total}`);
  return count;
}

/** Spreadsheet apps read a leading = + - @ (or tab / CR) as a formula: a quote makes the cell inert text (OWASP CSV injection). */
export function safeText(value: string): string {
  return /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
}

function cellText(value: ExportValue): string {
  if (value === null || value === undefined) return "";
  return typeof value === "string" ? safeText(value) : String(value);
}

const csvEscape = (text: string) => (/[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text);

const BOM = String.fromCharCode(0xfeff);

export function toCsv(columns: ExportColumn[], rows: Array<Record<string, ExportValue>>): string {
  const lines = [columns.map((column) => csvEscape(safeText(column.label))).join(",")];
  for (const row of rows) lines.push(columns.map((column) => csvEscape(cellText(row[column.key]))).join(","));
  // BOM so Excel opens UTF-8 correctly.
  return BOM + lines.join("\r\n");
}

const xml = (text: string) => text
  // eslint-disable-next-line no-control-regex -- XML 1.0 forbids these characters, so they are stripped
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "")
  .replace(/[&<>"\r]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "\r": "&#13;" })[char]!);

const columnName = (index: number): string => (index < 26 ? "" : columnName(Math.floor(index / 26) - 1)) + String.fromCharCode(65 + (index % 26));

/** A zip of the given files, deflated at the fastest level. */
function zip(files: Array<[string, Buffer]>): Buffer {
  const parts: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [path, content] of files) {
    const name = Buffer.from(path);
    const body = deflateRawSync(content, { level: 1 });
    const common = Buffer.alloc(26); // version, flags, method, time, date, crc, sizes, name length, extra length
    common.writeUInt16LE(20, 0); common.writeUInt16LE(8, 4); common.writeUInt16LE(0x21, 8);
    common.writeUInt32LE(crc32(content), 10); common.writeUInt32LE(body.length, 14); common.writeUInt32LE(content.length, 18); common.writeUInt16LE(name.length, 22);
    const local = Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), common, name, body]);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    directory.push(Buffer.concat([Buffer.from([0x50, 0x4b, 1, 2, 20, 0]), common, tail, name]));
    parts.push(local);
    offset += local.length;
  }
  const central = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(central.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, central, end]);
}

/**
 * Numbers stay numeric; every string is written as a string cell (never a formula) and neutralised like the CSV. One flat sheet,
 * written directly: a spreadsheet library builds an object per cell and needs ~45 s for a 300k-row export on the production server.
 */
export function toXlsx(columns: ExportColumn[], rows: Array<Record<string, ExportValue>>, sheetName = "Export"): Buffer {
  const letters = columns.map((_, index) => columnName(index));
  const cell = (ref: string, value: ExportValue, header = false) => {
    if (value === null || value === undefined) return "";
    if (typeof value === "number" && Number.isFinite(value)) return `<c r="${ref}"><v>${value}</v></c>`;
    if (typeof value === "boolean") return `<c r="${ref}" t="b"><v>${value ? 1 : 0}</v></c>`;
    return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xml(header ? safeText(String(value)) : cellText(value))}</t></is></c>`;
  };
  const chunks: Buffer[] = [Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1">${columns.map((column, c) => cell(`${letters[c]}1`, column.label, true)).join("")}</row>`)];
  for (let start = 0; start < rows.length; start += 5_000) {
    let text = "";
    for (let r = start; r < Math.min(start + 5_000, rows.length); r++) {
      const row = rows[r]!;
      text += `<row r="${r + 2}">`;
      for (let c = 0; c < columns.length; c++) text += cell(`${letters[c]}${r + 2}`, row[columns[c]!.key]);
      text += "</row>";
    }
    chunks.push(Buffer.from(text));
  }
  chunks.push(Buffer.from("</sheetData></worksheet>"));
  const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const name = xml(sheetName.replace(/[\\/?*[\]:]/g, " ").slice(0, 31) || "Export");
  return zip([
    ["[Content_Types].xml", Buffer.from(`${head}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`)],
    ["_rels/.rels", Buffer.from(`${head}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`)],
    ["xl/workbook.xml", Buffer.from(`${head}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${name}" sheetId="1" r:id="rId1"/></sheets></workbook>`)],
    ["xl/_rels/workbook.xml.rels", Buffer.from(`${head}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`)],
    ["xl/worksheets/sheet1.xml", Buffer.concat(chunks)],
  ]);
}
