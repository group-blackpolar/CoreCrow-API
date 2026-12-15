import { buildApp } from "./app.js";
import { prisma } from "./lib/database.js";
import { startContactNotificationWorker } from "./modules/business/contact-notifications.js";
import { ai } from "./modules/ai/service.js";
import { startSecurityRetention } from "./modules/security-access/retention.js";
import { startImportRetention } from "./modules/north/data/retention.js";
import { startViewWarmup } from "./modules/north/data/view-warmup.js";
import { startServiceAuthRetention } from "./modules/service-auth/retention.js";
import { startTestAlertWorker } from "./modules/records/alert-delivery.js";
if (process.env.NODE_ENV === "production") {
  if (
    !process.env.BETTER_AUTH_SECRET ||
    process.env.BETTER_AUTH_SECRET.length < 32
  )
    throw new Error("A strong BETTER_AUTH_SECRET is required");
  if (!process.env.BETTER_AUTH_URL?.startsWith("https://"))
    throw new Error("An HTTPS BETTER_AUTH_URL is required");
  if (!process.env.TRUSTED_ORIGINS)
    throw new Error("Explicit TRUSTED_ORIGINS are required");
  if (
    process.env.CONTACT_NOTIFICATIONS_ENABLED === "true" &&
    !process.env.CONTACT_NOTIFICATION_TO
  )
    throw new Error("CONTACT_NOTIFICATION_TO is required for notifications");
}
const app = await buildApp();
let stopContactNotifications: (() => void) | undefined;
let stopRetention: (() => void) | undefined;
let stopSecurityRetention: (() => void) | undefined;
let stopViewWarmup: (() => void) | undefined;
let stopServiceAuthRetention: (() => void) | undefined;
let stopTestAlerts: (() => void) | undefined;
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, async () => {
    stopContactNotifications?.();
    stopRetention?.();
    stopSecurityRetention?.();
    stopViewWarmup?.();
    stopServiceAuthRetention?.();
    stopTestAlerts?.();
    await app.close();
    await prisma.$disconnect();
  });
try {
  await app.listen({ port: Number(process.env.PORT ?? 4000), host: "0.0.0.0" });
  await ai.resumePendingRuns();
  stopRetention = startImportRetention((error) => app.log.error({ error }, "Import retention sweep failed"));
  stopSecurityRetention = startSecurityRetention((error) => app.log.error({ error }, "Security retention sweep failed"));
  stopServiceAuthRetention = startServiceAuthRetention((error) => app.log.error({ error }, "Service auth retention sweep failed"));
  stopTestAlerts = startTestAlertWorker((error) => app.log.error({ error }, "Test alert delivery failed"));
  stopViewWarmup = startViewWarmup(
    (error) => app.log.error({ error }, "View warm-up failed"),
    (summary) => app.log.error(summary, "View warm-up could not prepare some queries"),
  );
  if (process.env.CONTACT_NOTIFICATIONS_ENABLED === "true")
    stopContactNotifications = startContactNotificationWorker((error) =>
      app.log.error({ error }, "Contact notification worker failed"),
    );
} catch {
  app.log.error("API failed to start");
  await prisma.$disconnect();
  process.exitCode = 1;
}
