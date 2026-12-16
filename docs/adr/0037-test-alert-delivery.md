# ADR 037 — Test notice for Project-1D discreet alerts

Status: proposed (2026-12-14). Changes ADR 035, where an alert was a rehearsal that sent nothing.

## Context

The public pilot measures how long an alert takes to reach someone. The research team receives a real message. No real help is promised.

## Decision

- Each alert queues a notice: "{name} envió una alerta discreta {date}". The date uses the `es` locale in `ALERT_TEST_TIMEZONE` (default America/Panama), for example "14 dic 2026, 17:56".
- The recipient is ONE fixed team contact from the server environment (`ALERT_TEST_WHATSAPP_TO`, `ALERT_TEST_EMAIL_TO`). It is never a contact chosen by the participant, and the API has no field for one.
- Channel order: WhatsApp first, through the Meta Cloud API with the approved template `WHATSAPP_ALERT_TEMPLATE_NAME` (body parameters: name, date). Email is the fallback. Business-initiated WhatsApp messages need a template, so without one only email is used.
- Delivery happens in a worker, not in the person's request. A slow or broken provider never delays or fails the alert. The worker runs right after commit and then every 10 s. It retries up to 5 times with backoff (30 s, doubling, capped at 1 h). It uses the same claim and stale-claim shape as the contact notifications.
- `SimulatedAlert` stores the state: `deliveryStatus`, `deliveryChannel`, `deliverySentAt`, attempts and an error code. Alerts recorded before this change are `none` and are never sent. With no channel configured, new alerts are `not_configured`.
- The audit (`record.alert.delivered` / `record.alert.delivery_failed`) carries the channel and attempt, never the name or the recipient.
- `records` now depends on `documents` (WhatsApp provider), `security` (mail) and `identity` (the person's display name).

## Consequences

- The participant's name or nickname goes to Meta and to the SMTP provider. The consent text must say so.
- `deliverySentAt - createdAt` measures alert latency for the research export (plan phase A3).
- The worker is per process, like the rest of the service channel. A second API instance needs the claim to stay atomic, which it already is.

## Amendment (2026-12-16): North alert inbox

- Without a WhatsApp or email contact, an alert is delivered at once to the North alert inbox: `deliveryStatus = sent`, `deliveryChannel = north`. `not_configured` is no longer written.
- `GET /organizations/:id/records/alerts/inbox` lists every test alert with the sender's name, code and role, newest first. It needs `research.metrics.read`, is audited (`record.alerts.inbox.view`) and is closed to services.
- External channels stay optional: when configured, the worker still sends the notice, and the alert also shows in the inbox.
