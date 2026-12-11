-- CreateTable
CREATE TABLE "TaskTiming" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "task" TEXT NOT NULL,
    "seconds" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TaskTiming_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "TaskTiming_organizationId_task_idx" ON "TaskTiming"("organizationId", "task");


-- Tenant-matching foreign keys, like the other records tables.
ALTER TABLE "TaskTiming" ADD CONSTRAINT "TaskTiming_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT;
ALTER TABLE "TaskTiming" ADD CONSTRAINT "TaskTiming_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT;
