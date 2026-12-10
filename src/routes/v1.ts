import type { FastifyInstance } from "fastify";
import { documentRoutes } from "./documents.js";
import { aiRoutes } from "./ai.js";
import { consentRoutes } from "./consents.js";
import { serviceAuthRoutes } from "./service-auth.js";
import { recordRoutes } from "./records.js";
import { evaluationRoutes } from "./evaluations.js";
import { evaluationCategoryRoutes } from "./evaluation-categories.js";
import { securityAccessRoutes } from "./security-access.js";
import { northDataRoutes } from "./v1/north-data.js";
import { northContentRoutes } from "./v1/north-content.js";
import { tenancyRoutes } from "./v1/tenancy.js";
import { accountRoutes } from "./v1/account.js";
import { platformRoutes } from "./v1/platform.js";
import { commerceRoutes } from "./v1/commerce.js";

/** Composes the /v1 area plugins; each area owns its schemas and contracts (RM-022). */
export async function v1Routes(app: FastifyInstance) {
  await app.register(documentRoutes);
  await app.register(aiRoutes);
  await app.register(consentRoutes);
  await app.register(serviceAuthRoutes);
  await app.register(recordRoutes);
  await app.register(evaluationRoutes);
  await app.register(evaluationCategoryRoutes);
  await app.register(securityAccessRoutes);
  await app.register(northDataRoutes);
  await app.register(northContentRoutes);
  await app.register(tenancyRoutes);
  await app.register(accountRoutes);
  await app.register(platformRoutes);
  await app.register(commerceRoutes);
}
