-- ADR 034: service authentication and delegated sessions. Additive (1 enum, 6 tables). No existing object is altered.
-- Rollback (all service registrations, tokens and delegated sessions are lost; people's own sessions are untouched):
--   DROP TABLE "DelegatedSession","ServiceAssertionJti","ServiceAccessToken","ServiceOrganizationGrant","ServiceCredential","ServiceIdentity";
--   DROP TYPE "ServiceStatus";
CREATE TYPE "ServiceStatus" AS ENUM ('ACTIVE', 'SUSPENDED', 'REVOKED');

CREATE TABLE "ServiceIdentity" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "environment" TEXT NOT NULL,
    "status" "ServiceStatus" NOT NULL DEFAULT 'ACTIVE',
    "maxScopes" TEXT[],
    "sessionIdleSeconds" INTEGER NOT NULL DEFAULT 1800,
    "sessionAbsoluteSeconds" INTEGER NOT NULL DEFAULT 43200,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ServiceIdentity_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ServiceIdentity_environment" CHECK ("environment" IN ('local', 'staging', 'production')),
    CONSTRAINT "ServiceIdentity_slug_format" CHECK ("slug" ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length("slug") <= 64),
    CONSTRAINT "ServiceIdentity_session_limits" CHECK ("sessionIdleSeconds" BETWEEN 60 AND 86400 AND "sessionAbsoluteSeconds" BETWEEN "sessionIdleSeconds" AND 604800)
);
CREATE UNIQUE INDEX "ServiceIdentity_slug_key" ON "ServiceIdentity"("slug");

CREATE TABLE "ServiceCredential" (
    "id" TEXT NOT NULL,
    "serviceId" TEXT NOT NULL,
    "kid" TEXT NOT NULL,
    "alg" TEXT NOT NULL,
    "publicJwk" JSONB NOT NULL,
    "notBefore" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "lastUsedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ServiceCredential_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ServiceCredential_alg" CHECK ("alg" IN ('ES256', 'EdDSA')),
    CONSTRAINT "ServiceCredential_public_only" CHECK (NOT ("publicJwk" ? 'd')),
    CONSTRAINT "ServiceCredential_serviceId_fkey" FOREIGN KEY ("serviceId") REFERENCES "ServiceIdentity"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "ServiceCredential_serviceId_kid_key" ON "ServiceCredential"("serviceId", "kid");

CREATE TABLE "ServiceOrganizationGrant" (
    "serviceId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "scopes" TEXT[],
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ServiceOrganizationGrant_pkey" PRIMARY KEY ("serviceId", "organizationId"),
    CONSTRAINT "ServiceOrganizationGrant_serviceId_fkey" FOREIGN KEY ("serviceId") REFERENCES "ServiceIdentity"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ServiceOrganizationGrant_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "ServiceOrganizationGrant_organizationId_idx" ON "ServiceOrganizationGrant"("organizationId");

CREATE TABLE "ServiceAccessToken" (
    "id" TEXT NOT NULL,
    "serviceId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "scopes" TEXT[],
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ServiceAccessToken_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ServiceAccessToken_tokenHash_format" CHECK ("tokenHash" ~ '^[a-f0-9]{64}$'),
    CONSTRAINT "ServiceAccessToken_serviceId_fkey" FOREIGN KEY ("serviceId") REFERENCES "ServiceIdentity"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "ServiceAccessToken_tokenHash_key" ON "ServiceAccessToken"("tokenHash");
CREATE INDEX "ServiceAccessToken_serviceId_idx" ON "ServiceAccessToken"("serviceId");
CREATE INDEX "ServiceAccessToken_expiresAt_idx" ON "ServiceAccessToken"("expiresAt");

CREATE TABLE "ServiceAssertionJti" (
    "serviceId" TEXT NOT NULL,
    "jti" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ServiceAssertionJti_pkey" PRIMARY KEY ("serviceId", "jti"),
    CONSTRAINT "ServiceAssertionJti_serviceId_fkey" FOREIGN KEY ("serviceId") REFERENCES "ServiceIdentity"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "ServiceAssertionJti_expiresAt_idx" ON "ServiceAssertionJti"("expiresAt");

CREATE TABLE "DelegatedSession" (
    "id" TEXT NOT NULL,
    "serviceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "handleHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "idleExpiresAt" TIMESTAMP(3) NOT NULL,
    "absoluteExpiresAt" TIMESTAMP(3) NOT NULL,
    "clientIp" TEXT,
    CONSTRAINT "DelegatedSession_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "DelegatedSession_handleHash_format" CHECK ("handleHash" ~ '^[a-f0-9]{64}$'),
    CONSTRAINT "DelegatedSession_serviceId_fkey" FOREIGN KEY ("serviceId") REFERENCES "ServiceIdentity"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "DelegatedSession_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "DelegatedSession_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "DelegatedSession_sessionId_key" ON "DelegatedSession"("sessionId");
CREATE UNIQUE INDEX "DelegatedSession_handleHash_key" ON "DelegatedSession"("handleHash");
CREATE INDEX "DelegatedSession_serviceId_userId_createdAt_idx" ON "DelegatedSession"("serviceId", "userId", "createdAt");
CREATE INDEX "DelegatedSession_idleExpiresAt_idx" ON "DelegatedSession"("idleExpiresAt");
