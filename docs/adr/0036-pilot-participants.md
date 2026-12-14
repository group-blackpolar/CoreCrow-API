# ADR 036 — Passwordless pilot participants for Project-1D

Status: proposed (2026-12-14). Builds on ADR 034 (service channel) and ADR 035 (records).

## Context

The Project-1D pilot becomes a public test, joined from a QR code at a conference. People give a name and a self-declared role. A password or a mailbox would stop most of them at the door.

## Decision

- New service scope `participants:register` and route `POST /v1/service/organizations/:organizationId/participants`. The organization must be granted to the service with that scope.
- Input: name (1–60), role (`estudiante`, `administrativo`, `profesor`, `otro`), and optional `ageRange` (`18-24`, `25-34`, `35-44`, `45+`) and `gender` (`mujer`, `hombre`, `otro`, `prefiero-no-decir`). Nothing else is accepted.
- The account is created by the organization (`createdByOrganizationId`). It has a random, meaningless login alias (`participante-<hex>@<slug>.bp`) and **no credential row**: nobody can sign in with it. It joins as MEMBER in the provisioned `participante` group, which has no permissions. If the group is missing, the call is refused with 409.
- The response is a delegated handle, as for a password sign-in. Its idle window is 90 days, sliding, with a 180-day absolute limit (`DelegatedSession.idleSeconds` overrides the service default per session). The device that keeps the handle *is* the account. Losing the cookie loses the account, and the records stay owned by it.
- Name and declared attributes never enter the audit log: `records.participant.register` carries identifiers only.
- Records still need the person's own `pilot-research` consent (ADR 035). Registering is not consenting.
- Abuse limits per service: 40 sign-ups per address per 10 minutes and 300 per address per day (a conference room shares one NAT address), 600 per hour overall. They are per process, like the rest of the channel.

## Consequences

- The pilot now holds real names. Project-1D's "synthetic data only" rule and the research protocol must be updated, and the ethics committee informed, before the public test opens.
- The research export must offer pseudonymized codes instead of names (plan phase A3).
- Accounts without credentials cannot recover access. This is accepted for a time-boxed pilot.
- Enabling it in production: add the scope to the Project-1D service ceiling and its organization grant (`scripts/service-admin.mjs`), after the migration.
