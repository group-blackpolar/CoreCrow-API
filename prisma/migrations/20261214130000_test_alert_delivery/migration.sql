-- ADR 037: test alert delivery. Alerts recorded before this change were rehearsals: they are marked "none" and never sent.
ALTER TABLE "SimulatedAlert" ADD COLUMN "deliveryStatus" TEXT NOT NULL DEFAULT 'none';
ALTER TABLE "SimulatedAlert" ALTER COLUMN "deliveryStatus" SET DEFAULT 'pending';
ALTER TABLE "SimulatedAlert" ADD COLUMN "deliveryChannel" TEXT;
ALTER TABLE "SimulatedAlert" ADD COLUMN "deliveryAttempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "SimulatedAlert" ADD COLUMN "deliveryNextAttemptAt" TIMESTAMP(3);
ALTER TABLE "SimulatedAlert" ALTER COLUMN "deliveryNextAttemptAt" SET DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "SimulatedAlert" ADD COLUMN "deliveryClaimedAt" TIMESTAMP(3);
ALTER TABLE "SimulatedAlert" ADD COLUMN "deliverySentAt" TIMESTAMP(3);
ALTER TABLE "SimulatedAlert" ADD COLUMN "deliveryErrorCode" TEXT;

CREATE INDEX "SimulatedAlert_deliveryStatus_deliveryNextAttemptAt_idx" ON "SimulatedAlert"("deliveryStatus", "deliveryNextAttemptAt");
