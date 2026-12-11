# ADR 035 — Records module for Project-1D

Status: proposed (2026-12-09). Builds on ADR 033 (consents) and ADR 034 (service channel).

## Decision

CoreCrow owns incidents, evidence files, simulated alerts, the support directory and the usability questionnaire.

- A person's records are authorized by identity, never by permission or a user id in the request. No role, OWNER included, can read another person's records.
- Creating needs membership and a current `pilot-research` consent. Reading and deleting one's own never does.
- Deletion is physical (rows and object versions). Audit rows keep identifiers only.
- Evidence: at most 5 MiB and 20 files per person; JPEG, PNG, WebP or PDF by file signature; scanned by ClamAV before storage; stored in the private bucket under `records-evidence/`; SHA-256 verified on every download. Scanner or storage unavailable means 503.
- Alerts are rehearsals. There is no recipient anywhere.
- Usability-protocol timings (alert, evidence upload, finding support) are stored as seconds per task, next to `Incident.captureSeconds`, and only their medians are read back.
- The research view is aggregate only and withholds every figure backed by fewer than 5 people.

## Amendment to ADR 034

ADR 034 gave services no management capability. This adds two narrow scopes, `support:manage` and `research:summary:read`. The delegated person must also hold `support.manage` or `research.summary.read`, which ADMIN does not receive by default (OWNER, or an explicit grant). Membership, permission and security management stay unreachable by services.

Service-channel requests are now rate-limited per delegated session instead of per source address, so one BFF does not share a single bucket among all its users.

## Open

Retention periods and account or organization erasure are still undecided (Project-1D ADR-0011). No real data until they are.
