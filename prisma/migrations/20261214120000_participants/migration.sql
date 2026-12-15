-- ADR 036: device-bound pilot participants.
ALTER TABLE "DelegatedSession" ADD COLUMN "idleSeconds" INTEGER;

CREATE TABLE "ParticipantProfile" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "ageRange" TEXT,
    "gender" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ParticipantProfile_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ParticipantProfile_userId_key" ON "ParticipantProfile"("userId");
CREATE INDEX "ParticipantProfile_organizationId_createdAt_idx" ON "ParticipantProfile"("organizationId", "createdAt");

-- Tenant-matching foreign keys, like the records tables.
ALTER TABLE "ParticipantProfile" ADD CONSTRAINT "ParticipantProfile_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT;
ALTER TABLE "ParticipantProfile" ADD CONSTRAINT "ParticipantProfile_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT;
