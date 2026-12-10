/**
 * Operator CLI for ADR 034 service registrations (no HTTP admin API in phase 1). Run with DATABASE_URL set:
 *   tsx scripts/service-admin.ts create <slug> <name> <local|staging|production> <scope,scope,...>
 *   tsx scripts/service-admin.ts add-key <serviceId> <kid> <public-jwk-file> <expires-ISO>    (PUBLIC key only; ES256)
 *   tsx scripts/service-admin.ts revoke-key <serviceId> <kid>
 *   tsx scripts/service-admin.ts set-scopes <serviceId> <scope,scope,...>                     (replaces the service ceiling)
 *   tsx scripts/service-admin.ts grant <serviceId> <organizationId> <scope,scope,...>
 *   tsx scripts/service-admin.ts revoke-grant <serviceId> <organizationId>
 *   tsx scripts/service-admin.ts status <serviceId> <ACTIVE|SUSPENDED|REVOKED>
 * The private key is generated and kept by the SERVICE; it never passes through here.
 */
import { readFileSync } from "node:fs";
import { prisma } from "../src/lib/database.js";
import { serviceAdmin } from "../src/modules/service-auth/admin.js";

const [command, ...a] = process.argv.slice(2);
const list = (value = "") => value.split(",").map((s) => s.trim()).filter(Boolean);
try {
  if (command === "create") console.log((await serviceAdmin.create({ slug: a[0]!, name: a[1]!, environment: a[2] as "local", scopes: list(a[3]) })).id);
  else if (command === "add-key") await serviceAdmin.addCredential({ serviceId: a[0]!, kid: a[1]!, alg: "ES256", publicJwk: JSON.parse(readFileSync(a[2]!, "utf8")), expiresAt: new Date(a[3]!) });
  else if (command === "revoke-key") await serviceAdmin.revokeCredential(a[0]!, a[1]!);
  else if (command === "set-scopes") await serviceAdmin.setScopes(a[0]!, list(a[1]));
  else if (command === "grant") await serviceAdmin.grant({ serviceId: a[0]!, organizationId: a[1]!, scopes: list(a[2]) });
  else if (command === "revoke-grant") await serviceAdmin.revokeGrant(a[0]!, a[1]!);
  else if (command === "status") await serviceAdmin.setStatus(a[0]!, a[1] as "ACTIVE");
  else throw new Error("usage: see the header of scripts/service-admin.ts");
} finally {
  await prisma.$disconnect();
}
