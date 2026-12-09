import { createHash } from "node:crypto";
import { fail } from "../../shared/errors.js";

/**
 * Canonical text of a consent document (ADR 033). What is stored, shown and hashed is always this form:
 *  1. strings must be well-formed Unicode (no lone surrogates);
 *  2. NFC normalization;
 *  3. every line terminator (CRLF, CR, NEL, LS, PS) becomes "\n";
 *  4. control characters (except "\n" and "\t") and bidirectional override/isolate characters are rejected;
 *  5. title and body are trimmed; the title is a single line.
 * contentHash = lowercase hex SHA-256 of the UTF-8 bytes of JSON.stringify(["consent-text/v1", title, body]). A fixed-order array
 * avoids any property-order ambiguity. The hash identifies the exact published text; it is not evidence that anyone read it.
 */
export const CONSENT_TEXT_FORMAT = "consent-text/v1";
export const MAX_TITLE_LENGTH = 200;
export const MAX_BODY_LENGTH = 20_000;
const LINE_TERMINATORS = /\r\n|[\r\u0085\u2028\u2029]/g;
// eslint-disable-next-line no-control-regex -- rejecting control characters is the purpose of this expression
const FORBIDDEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/;
const length = (value: string) => Array.from(value).length;

/** encodeURIComponent throws on a lone surrogate, which is exactly "not well-formed Unicode". */
function wellFormed(value: string) {
  try { encodeURIComponent(value); return true; } catch { return false; }
}

function clean(value: string, field: "title" | "body") {
  if (!wellFormed(value)) fail(422, "CONSENT_TEXT_INVALID", `The ${field} is not valid Unicode text`);
  const text = value.normalize("NFC").replace(LINE_TERMINATORS, "\n").trim();
  if (FORBIDDEN.test(text)) fail(422, "CONSENT_TEXT_INVALID", `The ${field} contains characters that are not allowed`);
  return text;
}

/** `complete` (publication) additionally requires a non-empty body; drafts may be saved incomplete. */
export function canonicalText(input: { title: string; body: string }, complete: boolean) {
  const title = clean(input.title, "title");
  const body = clean(input.body, "body");
  if (!title || title.includes("\n") || length(title) > MAX_TITLE_LENGTH)
    fail(422, "CONSENT_TEXT_INVALID", `The title must be one line of 1 to ${MAX_TITLE_LENGTH} characters`);
  if (length(body) > MAX_BODY_LENGTH) fail(422, "CONSENT_TEXT_INVALID", `The body is limited to ${MAX_BODY_LENGTH} characters`);
  if (complete && !body) fail(422, "CONSENT_TEXT_EMPTY", "A consent document cannot be published without text");
  return { title, body };
}

export function contentHash(text: { title: string; body: string }) {
  return createHash("sha256").update(JSON.stringify([CONSENT_TEXT_FORMAT, text.title, text.body]), "utf8").digest("hex");
}
