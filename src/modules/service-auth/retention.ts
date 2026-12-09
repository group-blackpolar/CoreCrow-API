import { prisma } from "../../lib/database.js";

/** Hygiene only (validity is always checked against the clock): ends expired delegated sessions and drops spent tokens and `jti`s. */
export async function purgeServiceAuth(now = new Date()) {
  const expired = await prisma.delegatedSession.findMany({ where: { OR: [{ idleExpiresAt: { lte: now } }, { absoluteExpiresAt: { lte: now } }] }, select: { sessionId: true }, take: 5000 });
  const sessions = await prisma.session.deleteMany({ where: { id: { in: expired.map((row) => row.sessionId) } } }); // cascades to DelegatedSession
  const tokens = await prisma.serviceAccessToken.deleteMany({ where: { expiresAt: { lte: new Date(now.getTime() - 86_400_000) } } });
  const jtis = await prisma.serviceAssertionJti.deleteMany({ where: { expiresAt: { lte: now } } });
  return { sessions: sessions.count, tokens: tokens.count, jtis: jtis.count };
}

export function startServiceAuthRetention(onError: (error: unknown) => void) {
  if (process.env.SERVICE_AUTH_ENABLED !== "true") return () => undefined;
  const timer = setInterval(() => { purgeServiceAuth().catch(onError); }, 600_000);
  return () => clearInterval(timer);
}
