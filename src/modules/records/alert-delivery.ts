import { prisma } from "../../lib/database.js";
import { auditRepository } from "../audit/repository.js";
import { normalizeWhatsAppNumber, whatsappFromEnvironment, type WhatsAppProvider } from "../documents/delivery.js";
import { identities } from "../identity/repository.js";
import { mailConfigured, sendTestAlertMail } from "../security/mail.js";

/**
 * ADR 037. A discreet alert sends a TEST notice, "{name} envió una alerta discreta {date}", to ONE fixed team contact configured
 * on the server, never to a contact chosen by the person. WhatsApp (approved template) first, email as fallback. It is
 * delivered by this worker, outside the person's request: a slow or failing provider never delays or fails the alert itself.
 * Same claim/retry shape as the contact-notification worker.
 */
const MAX_ATTEMPTS = 5;
const STALE_CLAIM_MS = 10 * 60 * 1000;

type Channels = { whatsapp?: { to: string; template: string; provider: WhatsAppProvider }; email?: string };
export function alertChannels(provider = whatsappFromEnvironment()): Channels {
  const number = normalizeWhatsAppNumber(process.env.ALERT_TEST_WHATSAPP_TO ?? "");
  const template = process.env.WHATSAPP_ALERT_TEMPLATE_NAME;
  const email = process.env.ALERT_TEST_EMAIL_TO;
  return {
    ...(number && template && provider ? { whatsapp: { to: number, template, provider } } : {}),
    ...(email && mailConfigured() ? { email } : {}),
  };
}
export const alertDeliveryConfigured = () => Object.keys(alertChannels()).length > 0;

export function alertLine(name: string, at: Date, timeZone = process.env.ALERT_TEST_TIMEZONE ?? "America/Panama") {
  const when = new Intl.DateTimeFormat("es", { timeZone, day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }).format(at);
  return { name, when, text: `${name} envió una alerta discreta ${when}` };
}

const errorCode = (error: unknown) => {
  const code = typeof error === "object" && error && "code" in error ? String(error.code) : "DELIVERY_FAILED";
  return /^[A-Z0-9_]{1,40}$/.test(code) ? code : "DELIVERY_FAILED";
};

/** Tries WhatsApp, then email. Resolves with the channel that delivered; throws when none did. */
async function send(channels: Channels, line: ReturnType<typeof alertLine>) {
  let failure: unknown = new Error("No channel");
  if (channels.whatsapp) {
    try {
      await channels.whatsapp.provider.sendTemplate({ to: channels.whatsapp.to, template: channels.whatsapp.template, parameters: [line.name, line.when] });
      return "whatsapp" as const;
    } catch (error) { failure = error; }
  }
  if (channels.email) {
    try {
      await sendTestAlertMail(channels.email, line.text);
      return "email" as const;
    } catch (error) { failure = error; }
  }
  throw failure;
}

export async function processOneTestAlert(now = new Date(), channels = alertChannels()) {
  if (!Object.keys(channels).length) return false;
  await prisma.simulatedAlert.updateMany({
    where: { deliveryStatus: "processing", deliveryClaimedAt: { lt: new Date(now.getTime() - STALE_CLAIM_MS) } },
    data: { deliveryStatus: "failed", deliveryClaimedAt: null, deliveryNextAttemptAt: now, deliveryErrorCode: "STALE_CLAIM" },
  });
  const alert = await prisma.simulatedAlert.findFirst({
    // +1 s: a row created this very millisecond may carry a timestamp rounded up past `now`; the kick right after commit must see it.
    where: { deliveryStatus: { in: ["pending", "failed"] }, deliveryAttempts: { lt: MAX_ATTEMPTS }, deliveryNextAttemptAt: { lte: new Date(now.getTime() + 1000) } },
    orderBy: { deliveryNextAttemptAt: "asc" },
  });
  if (!alert) return false;
  const claim = await prisma.simulatedAlert.updateMany({
    where: { id: alert.id, deliveryStatus: { in: ["pending", "failed"] }, deliveryAttempts: alert.deliveryAttempts },
    data: { deliveryStatus: "processing", deliveryClaimedAt: now, deliveryAttempts: { increment: 1 }, deliveryErrorCode: null },
  });
  if (!claim.count) return true;

  const person = (await prisma.$transaction((tx) => identities.summaries(tx, [alert.userId])))[0];
  const audit = { actorId: alert.userId, organizationId: alert.organizationId, targetType: "SimulatedAlert", targetId: alert.id };
  try {
    const channel = await send(channels, alertLine(person?.name?.trim() || "Una persona participante", alert.createdAt));
    await prisma.$transaction(async (tx) => {
      await tx.simulatedAlert.update({ where: { id: alert.id }, data: { deliveryStatus: "sent", deliveryChannel: channel, deliveryClaimedAt: null, deliveryNextAttemptAt: null, deliverySentAt: new Date() } });
      await auditRepository.append(tx, { ...audit, action: "record.alert.delivered", metadata: { channel } });
    });
  } catch (error) {
    const attempt = alert.deliveryAttempts + 1;
    const delaySeconds = Math.min(3600, 30 * 2 ** (attempt - 1));
    await prisma.$transaction(async (tx) => {
      await tx.simulatedAlert.update({ where: { id: alert.id }, data: { deliveryStatus: "failed", deliveryClaimedAt: null, deliveryNextAttemptAt: attempt < MAX_ATTEMPTS ? new Date(now.getTime() + delaySeconds * 1000) : null, deliveryErrorCode: errorCode(error) } });
      await auditRepository.append(tx, { ...audit, action: "record.alert.delivery_failed", metadata: { attempt } });
    });
  }
  return true;
}

let inFlight: Promise<void> | undefined;
let again = false;
let reportError: (error: unknown) => void = () => undefined;
/** One pass (at most 10 alerts per round). Called by the timer and right after an alert is recorded, so a notice does not wait
 * a tick. A call during a pass makes it run one more round and resolves when that pass ends. */
export function deliverTestAlerts(): Promise<void> {
  if (inFlight) { again = true; return inFlight; }
  inFlight = (async () => {
    try {
      do {
        again = false;
        for (let n = 0; n < 10; n += 1) if (!(await processOneTestAlert())) break;
      } while (again);
    } catch (error) {
      reportError(error);
    } finally {
      inFlight = undefined;
    }
  })();
  return inFlight;
}

export function startTestAlertWorker(onError: (error: unknown) => void, intervalMs = 10_000) {
  reportError = onError;
  void deliverTestAlerts();
  const timer = setInterval(() => void deliverTestAlerts(), intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
