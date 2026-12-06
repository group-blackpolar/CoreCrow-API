# 033 — Organization-scoped consent management

Status: implemented and tested (2026-12-06). Not deployed. Module `src/modules/consents`, routes `src/routes/consents.ts`, migration `20261206120000_consents`.

## Scope
A generic, reusable module: organizations publish versioned consent documents for a *purpose*; the signed-in person accepts or withdraws their own consent; other modules ask `consents.require()` before processing. Nothing names a product, an organization or a purpose. `incidents`, `evidence` and `alerts` are **not** part of this decision.

## Model (4 tables, additive; every reference carries `organizationId`)
```mermaid
erDiagram
  Organization ||--o{ ConsentDocument : owns
  ConsentDocument ||--o{ ConsentVersion : "publishes (immutable)"
  ConsentVersion ||--o{ ConsentGrant : "exact version accepted"
  User ||--o{ ConsentGrant : "grants (only the subject)"
  ConsentGrant ||--o| ConsentRevocation : "revoked at most once"
```
- `ConsentDocument`: `purpose` (slug, unique per organization, frozen once a version exists), mutable draft (`draftTitle`, `draftBody`, `draftRevision`), `status` ACTIVE|ARCHIVED, `currentVersionId`.
- `ConsentVersion`: immutable (trigger rejects UPDATE/DELETE/TRUNCATE). Records `materialChange`, `materialReason`, `publishedBy`, `publishedAt`, `contentHash`.
- `ConsentGrant`: immutable; `seq` orders a person's grants per document (unique with organization, person and document).
- `ConsentRevocation`: immutable; `grantId` is unique, so a grant is revoked at most once. The revocation is its own row so no grant is ever updated.
- Composite foreign keys keep every row in one organization; documents are never deleted; `users` and `Organization` are `RESTRICT`.

## Canonical text and hash
Stored, shown and hashed text is canonical: well-formed Unicode, NFC, every line terminator (CRLF, CR, NEL, LS, PS) becomes `\n`, control characters (except `\n` and `\t`) and bidirectional override/isolate characters are rejected, title and body are trimmed, the title is one line. `contentHash` = lowercase hex SHA-256 of the UTF-8 bytes of `JSON.stringify(["consent-text/v1", title, body])` (a fixed-order array, so no property-order ambiguity). Limits: title 200 and body 20 000 **characters** (code points). The hash identifies the exact published text; it is **not** proof that the person read or understood it. A fixed vector is in `tests/consents.test.ts`.

## Effective state (one implementation: `state.ts`)
Computed from the person's **latest** grant and the document's **highest material version**: NONE (no grant), REVOKED (latest grant revoked), OUTDATED (latest grant below the last material version), ACTIVE. A later acceptance replaces the earlier one as the source of state without modifying it; revoking the latest never reactivates an earlier grant; a later non-material version never revalidates an acceptance a material change invalidated. The first version is always material (also a CHECK). Publishing records the classification, a mandatory justification, author and time. Changes of purpose, data processing, recipients, retention or participation conditions must be classified material by the publisher (a human decision, not enforced by code).

## Concurrency
The unique `seq` index alone does not give "one active consent"; correctness comes from the single-latest-grant rule plus serialization:
- accept and revoke take a per-(organization, person, document) advisory lock; accept also takes `FOR SHARE` on the document and publish/archive take `FOR UPDATE`, so they never interleave;
- these write paths run in **READ COMMITTED** after the locks (a deliberate exception to the usual SERIALIZABLE helper: every statement after the lock sees committed data, and a person double-clicking cannot cause serialization-failure retries to run out);
- unique indexes (`seq`, `grantId`, `(documentId, version)`) are the backstop; without the lock the concurrency test fails on them (verified by removing the lock).
- Accept is idempotent: re-accepting the current version returns the same grant (`created:false`) with no new audit event. **Revoke names the grant** (`grantId`): repeating it is a no-op that reports the real state; a delayed retry can never revoke a newer acceptance (409 `CONSENT_GRANT_SUPERSEDED` if a newer grant exists, 404 if it never existed; a never-accepted person is never reported REVOKED).

## Authorization
| Operation | Authorized by |
|---|---|
| `me`, version text, `accept` | signed-in identity; `accept` also requires membership of an ACTIVE organization (network rules apply) |
| `me/history`, `revoke` | signed-in identity that owns the record; **no membership, organization status or network rule required** (history without any record behaves like any organization route: members get `[]`, others 404/403) |
| documents read / manage / publish | `consents.documents.read` / `.manage` / `.publish` |
| per-person status | `consents.status.read` |
| aggregate summary | `consents.summary.read` |

Own operations never take a user id and no administrator route exists to accept or revoke for someone else (platform operator write-through and inspection do not apply: they are not used here). API keys (read-only, two scopes) and AI tools (no consent tool; mutation tools require confirmation records) cannot give or withdraw consent; tested. The five permissions are in `policy.ts`; OWNER and ADMIN receive them through the existing "every non-security permission" rule, MEMBER, VIEWER and BILLING_ADMIN do not. Own consent is intentionally **not** behind a permission: an administrator must not be able to take away someone's ability to revoke, and new MEMBER permissions would change every organization.

## Revocation exceptions (leaving the organization)
| Situation | Behaviour |
|---|---|
| Former member | Can read own history and revoke (identity + grant ownership only). Cannot read `me` or anything else of the organization |
| Suspended / archived organization | Accept refused (403/409); revoke allowed |
| `consents.require()` | Fails closed (403 `CONSENT_REQUIRED`, reason) if not a member, document unavailable/archived, NONE, OUTDATED or REVOKED |
| Archiving a document | Stops offering it and stops dependent processing; grants and history are kept; still revocable |
| Account suspended, or person cannot sign in | **Not solved here**: `principal()` refuses suspended accounts. Needs an independent ADR (assisted withdrawal). Recorded as a blocker before use with real participants |

## Summary and status
`status`: paginated (keyset on user id), fields limited to `userId, status, acceptedVersion, grantedAt, revokedAt`, every read audited (`consent.status.view`, row count only). `summary`: counts per document over **current** members, no identifiers; the server applies a minimum group size of 5 (no request parameter; unknown query parameters are rejected): a cohort below 5 publishes nothing, cells with 1–4 people are `null`, and when exactly one cell is hidden the smallest other non-zero cell is hidden too; a real zero stays `0`. This lowers re-identification risk but is **not** an anonymity guarantee: repeated queries over time, differences between documents and outside knowledge can still narrow a value.

## Audit and privacy
Same transaction as the change (existing `audit.append`). Actions: `consent.document.create|update|archive`, `consent.version.publish`, `consent.grant`, `consent.revoke`, `consent.status.view`, `consent.summary.view`. Metadata holds identifiers and counters only (`documentId`, `purpose`, `versionId`, `version`, `materialChange`, `draftRevision`, `rows`, `documents`): never the text, cookies, tokens or personal data (tested). Opaque user ids are **not** anonymous: they relate to a person while the `users` row exists. Retention, erasure and anonymization are **not** decided here (blocker R3 for real data); the append-only audit guarantees are untouched.

## Compatibility
Additive: new tables, enum, functions, permissions, routes; no existing route, column or response changes. `GET …/permissions` is `string[]`: North's permission context keeps the list as plain strings and the earlier `evaluations.*` additions set the precedent; the new names have no label in North's permission catalog until it adds them (UI effect not exercised here). OWNER/ADMIN of every organization now list five more permissions (and they become requestable through access requests). Architecture baselines changed only to register the new area: 4 table owners and 4 new dependency edges (`consents` → `audit`, `authorization`, `tenancy`; `routes` → `consents`), the same shape as `evaluations`; the generated OpenAPI only gains paths. `tenancy/repository` gained two read-only member listing helpers.

## Rollback
Run only before real use (the tables hold the consent record): `DROP TABLE "ConsentRevocation","ConsentGrant","ConsentVersion","ConsentDocument"; DROP FUNCTION reject_consent_record_mutation(); DROP FUNCTION guard_consent_document(); DROP TYPE "ConsentDocumentStatus";` (also in the migration header). Verified on a disposable database (apply, rollback leaves nothing, re-apply). The deployment removes the code by redeploying the previous image; additive migrations stay harmless.

## Limitations and open items
Plain text only (≤ 20 000 characters, one language per document, no unarchive); status/summary load a document's members in memory (fine for organization sizes seen so far); no consent for people outside an organization; assisted withdrawal (see above); R1 inherited MEMBER/VIEWER permissions (no explicit denies; unchanged here); R3 retention/erasure; `CONSENT_REQUIRED` carries `reason` in `details`, which the shared error envelope does not serialize today.
