import { prisma } from "../../lib/database.js";
export const adminSecrets = {
    findByEmail(email) {
        return prisma.user.findUnique({
            where: { email },
            select: {
                id: true,
                email: true,
                name: true,
                role: true,
                status: true,
                emailVerified: true,
                passwordChangeRequired: true,
                termsAcceptedAt: true,
                termsVersion: true,
                createdAt: true,
                adminSecretHash: true,
            },
        });
    },
    authenticationState(tx, userId) {
        return tx.user.findUnique({
            where: { id: userId },
            select: {
                role: true,
                status: true,
                emailVerified: true,
                adminSecretHash: true,
            },
        });
    },
    stateFor(userId) {
        return prisma.user.findUnique({ where: { id: userId }, select: { role: true, adminSecretHash: true, adminSecretCiphertext: true, adminSecretEncryptionVersion: true } });
    },
    stateIn(tx, userId) {
        return tx.user.findUnique({ where: { id: userId }, select: { role: true, adminSecretHash: true, adminSecretCiphertext: true, adminSecretEncryptionVersion: true } });
    },
    /** Hash and ciphertext are always written together; a null ciphertext clears any stale one. */
    setCredential(tx, userId, adminSecretHash, sealed) {
        return tx.user.update({
            where: { id: userId },
            data: {
                adminSecretHash,
                adminSecretCiphertext: sealed?.ciphertext ?? null,
                adminSecretEncryptionVersion: sealed?.version ?? null,
            },
            select: { id: true },
        });
    },
    createSession(tx, userId, token, ipAddress, expiresAt) {
        return tx.session.create({
            data: { userId, token, ipAddress, userAgent: "", expiresAt },
        });
    },
};
