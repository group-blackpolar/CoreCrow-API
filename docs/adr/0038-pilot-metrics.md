# ADR 038 — Pilot metrics for the North dashboard

Status: proposed (2026-12-14). Builds on ADR 035 (records), 036 (participants) and 037 (test alerts).

## Decision

- `GET /v1/organizations/:organizationId/records/metrics` serves the North dashboard. It works with a browser session only: services are refused (`SERVICE_NOT_ALLOWED`).
- New permission `research.metrics.read`. OWNER holds it by default. ADMIN does not (same rule as the other research and consent permissions), so anyone else needs an explicit grant.
- Contents:
  - totals (participants, public sign-ups, consents active and revoked, incidents, evidence files, alerts sent and delivered, SUS answers);
  - SUS average;
  - medians (capture, alert delivery `deliverySentAt − createdAt`, the three protocol tasks);
  - breakdowns by role, age range, gender, consent and alert channel;
  - sign-ups per day for the last 60 days;
  - one row per member of the `participante` group;
  - the last 200 audit events.
- Participant rows carry a pseudonymous code (`P-001…`, ordered by membership date), the chosen name, declared attributes, consent state and counts. They never carry record content: no descriptions, files, channels or free text.
- In the audit, participants appear by code. Staff appear as `staff: true` with no name. Metadata is not returned.
- Unlike `research.summary.read`, nothing is suppressed below 5 people: this is the team's operational view of its own pilot, not a figure for publication.
- Each read is audited (`record.metrics.view`, participant count only).
- `POST …/metrics/export` returns the participants, summary or audit table as CSV or Excel (`{ filename, mime, contentBase64 }`) through the shared export formatter, which neutralises spreadsheet formulas. It is pseudonymous unless `names: true` is sent. Exports are audited (`record.metrics.export` with table, format and names flag).
- Codes are stable while membership is unchanged. Removing a member renumbers the people after them. That is acceptable for exports taken at a point in time.

## Consequences

- Exports with names are personal data. North's export defaults to codes.
- `records` reads `ParticipantProfile` (owned by service-auth): listed as a table-ownership exception.
