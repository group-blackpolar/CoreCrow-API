-- CreateTable
CREATE TABLE "Incident" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "occurredAt" TIMESTAMP(3),
    "channel" TEXT,
    "description" TEXT,
    "captureSeconds" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Incident_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "IncidentEvidence" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "incidentId" TEXT,
    "objectKey" TEXT NOT NULL,
    "mime" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "IncidentEvidence_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SimulatedAlert" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SimulatedAlert_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupportResource" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "contact" TEXT,
    "url" TEXT,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupportResource_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SusResponse" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "answers" INTEGER[],
    "score" DOUBLE PRECISION NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SusResponse_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Incident_organizationId_userId_createdAt_idx" ON "Incident"("organizationId", "userId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "Incident_id_organizationId_userId_key" ON "Incident"("id", "organizationId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "IncidentEvidence_objectKey_key" ON "IncidentEvidence"("objectKey");

-- CreateIndex
CREATE INDEX "IncidentEvidence_organizationId_userId_createdAt_idx" ON "IncidentEvidence"("organizationId", "userId", "createdAt");

-- CreateIndex
CREATE INDEX "IncidentEvidence_incidentId_idx" ON "IncidentEvidence"("incidentId");

-- CreateIndex
CREATE INDEX "SimulatedAlert_organizationId_userId_createdAt_idx" ON "SimulatedAlert"("organizationId", "userId", "createdAt");

-- CreateIndex
CREATE INDEX "SupportResource_organizationId_createdAt_idx" ON "SupportResource"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "SusResponse_organizationId_userId_createdAt_idx" ON "SusResponse"("organizationId", "userId", "createdAt");

-- Tenant-matching foreign keys. Evidence can only hang from an incident of the same person and organization.
ALTER TABLE "Incident" ADD CONSTRAINT "Incident_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT;
ALTER TABLE "Incident" ADD CONSTRAINT "Incident_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT;
ALTER TABLE "IncidentEvidence" ADD CONSTRAINT "IncidentEvidence_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT;
ALTER TABLE "IncidentEvidence" ADD CONSTRAINT "IncidentEvidence_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT;
ALTER TABLE "SimulatedAlert" ADD CONSTRAINT "SimulatedAlert_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT;
ALTER TABLE "SimulatedAlert" ADD CONSTRAINT "SimulatedAlert_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT;
ALTER TABLE "SupportResource" ADD CONSTRAINT "SupportResource_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT;
ALTER TABLE "SupportResource" ADD CONSTRAINT "SupportResource_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "users"("id") ON DELETE RESTRICT;
ALTER TABLE "SusResponse" ADD CONSTRAINT "SusResponse_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT;
ALTER TABLE "SusResponse" ADD CONSTRAINT "SusResponse_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT;
ALTER TABLE "IncidentEvidence" ADD CONSTRAINT "IncidentEvidence_incident_fkey" FOREIGN KEY ("incidentId", "organizationId", "userId") REFERENCES "Incident"("id", "organizationId", "userId") ON DELETE RESTRICT;
