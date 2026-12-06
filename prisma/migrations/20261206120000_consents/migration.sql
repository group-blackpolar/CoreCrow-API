-- ADR 033: consent management. Additive (1 enum, 4 tables, 2 functions, triggers). No existing object is altered.
-- Rollback (data in these tables is lost; run only before real use):
--   DROP TABLE "ConsentRevocation","ConsentGrant","ConsentVersion","ConsentDocument";
--   DROP FUNCTION reject_consent_record_mutation(); DROP FUNCTION guard_consent_document();
--   DROP TYPE "ConsentDocumentStatus";
CREATE TYPE "ConsentDocumentStatus" AS ENUM ('ACTIVE', 'ARCHIVED');

CREATE TABLE "ConsentDocument" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "status" "ConsentDocumentStatus" NOT NULL DEFAULT 'ACTIVE',
    "draftTitle" TEXT NOT NULL,
    "draftBody" TEXT NOT NULL DEFAULT '',
    "draftRevision" INTEGER NOT NULL DEFAULT 1,
    "currentVersionId" TEXT,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ConsentDocument_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ConsentDocument_purpose_format" CHECK ("purpose" ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length("purpose") <= 64),
    CONSTRAINT "ConsentDocument_draft_limits" CHECK (char_length("draftTitle") BETWEEN 1 AND 200 AND char_length("draftBody") <= 20000),
    CONSTRAINT "ConsentDocument_revision_positive" CHECK ("draftRevision" >= 1)
);
CREATE UNIQUE INDEX "ConsentDocument_organizationId_purpose_key" ON "ConsentDocument"("organizationId", "purpose");
CREATE UNIQUE INDEX "ConsentDocument_id_organizationId_key" ON "ConsentDocument"("id", "organizationId");

CREATE TABLE "ConsentVersion" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "documentId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "contentHash" TEXT NOT NULL,
    "materialChange" BOOLEAN NOT NULL,
    "materialReason" TEXT NOT NULL,
    "publishedBy" TEXT NOT NULL,
    "publishedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ConsentVersion_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ConsentVersion_version_positive" CHECK ("version" >= 1),
    CONSTRAINT "ConsentVersion_first_is_material" CHECK ("version" > 1 OR "materialChange"),
    CONSTRAINT "ConsentVersion_hash_format" CHECK ("contentHash" ~ '^[a-f0-9]{64}$'),
    CONSTRAINT "ConsentVersion_text_limits" CHECK (char_length("title") BETWEEN 1 AND 200 AND char_length("body") BETWEEN 1 AND 20000 AND char_length("materialReason") BETWEEN 1 AND 500)
);
CREATE UNIQUE INDEX "ConsentVersion_documentId_version_key" ON "ConsentVersion"("documentId", "version");
CREATE UNIQUE INDEX "ConsentVersion_id_documentId_organizationId_key" ON "ConsentVersion"("id", "documentId", "organizationId");

CREATE TABLE "ConsentGrant" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "documentId" TEXT NOT NULL,
    "versionId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "grantedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ConsentGrant_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ConsentGrant_seq_positive" CHECK ("seq" >= 1)
);
CREATE UNIQUE INDEX "ConsentGrant_organizationId_userId_documentId_seq_key" ON "ConsentGrant"("organizationId", "userId", "documentId", "seq");
CREATE UNIQUE INDEX "ConsentGrant_id_organizationId_key" ON "ConsentGrant"("id", "organizationId");
CREATE INDEX "ConsentGrant_organizationId_documentId_idx" ON "ConsentGrant"("organizationId", "documentId");
CREATE INDEX "ConsentGrant_userId_organizationId_grantedAt_idx" ON "ConsentGrant"("userId", "organizationId", "grantedAt");

CREATE TABLE "ConsentRevocation" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "grantId" TEXT NOT NULL,
    "revokedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ConsentRevocation_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ConsentRevocation_grantId_key" ON "ConsentRevocation"("grantId");
CREATE INDEX "ConsentRevocation_organizationId_idx" ON "ConsentRevocation"("organizationId");

-- Tenant-matching foreign keys (every reference carries the organization).
ALTER TABLE "ConsentDocument" ADD CONSTRAINT "ConsentDocument_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT;
ALTER TABLE "ConsentDocument" ADD CONSTRAINT "ConsentDocument_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "users"("id") ON DELETE RESTRICT;
ALTER TABLE "ConsentVersion" ADD CONSTRAINT "ConsentVersion_document_fkey" FOREIGN KEY ("documentId", "organizationId") REFERENCES "ConsentDocument"("id", "organizationId") ON DELETE RESTRICT;
ALTER TABLE "ConsentVersion" ADD CONSTRAINT "ConsentVersion_publishedBy_fkey" FOREIGN KEY ("publishedBy") REFERENCES "users"("id") ON DELETE RESTRICT;
ALTER TABLE "ConsentDocument" ADD CONSTRAINT "ConsentDocument_currentVersion_fkey" FOREIGN KEY ("currentVersionId", "id", "organizationId") REFERENCES "ConsentVersion"("id", "documentId", "organizationId") ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE "ConsentGrant" ADD CONSTRAINT "ConsentGrant_version_fkey" FOREIGN KEY ("versionId", "documentId", "organizationId") REFERENCES "ConsentVersion"("id", "documentId", "organizationId") ON DELETE RESTRICT;
ALTER TABLE "ConsentGrant" ADD CONSTRAINT "ConsentGrant_user_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT;
ALTER TABLE "ConsentRevocation" ADD CONSTRAINT "ConsentRevocation_grant_fkey" FOREIGN KEY ("grantId", "organizationId") REFERENCES "ConsentGrant"("id", "organizationId") ON DELETE RESTRICT;

-- Published versions, grants and revocations are append-only at the persistence boundary.
CREATE FUNCTION reject_consent_record_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "ConsentVersion_reject_mutation" BEFORE UPDATE OR DELETE ON "ConsentVersion" FOR EACH ROW EXECUTE FUNCTION reject_consent_record_mutation();
CREATE TRIGGER "ConsentVersion_reject_truncate" BEFORE TRUNCATE ON "ConsentVersion" FOR EACH STATEMENT EXECUTE FUNCTION reject_consent_record_mutation();
CREATE TRIGGER "ConsentGrant_reject_mutation" BEFORE UPDATE OR DELETE ON "ConsentGrant" FOR EACH ROW EXECUTE FUNCTION reject_consent_record_mutation();
CREATE TRIGGER "ConsentGrant_reject_truncate" BEFORE TRUNCATE ON "ConsentGrant" FOR EACH STATEMENT EXECUTE FUNCTION reject_consent_record_mutation();
CREATE TRIGGER "ConsentRevocation_reject_mutation" BEFORE UPDATE OR DELETE ON "ConsentRevocation" FOR EACH ROW EXECUTE FUNCTION reject_consent_record_mutation();
CREATE TRIGGER "ConsentRevocation_reject_truncate" BEFORE TRUNCATE ON "ConsentRevocation" FOR EACH STATEMENT EXECUTE FUNCTION reject_consent_record_mutation();

-- Documents are never deleted; identity columns never change; `purpose` is frozen once a version exists.
CREATE FUNCTION guard_consent_document() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' OR TG_OP = 'TRUNCATE' THEN RAISE EXCEPTION 'ConsentDocument cannot be deleted'; END IF;
  IF NEW."id" <> OLD."id" OR NEW."organizationId" <> OLD."organizationId" OR NEW."createdBy" <> OLD."createdBy" THEN
    RAISE EXCEPTION 'ConsentDocument identity is immutable';
  END IF;
  IF NEW."purpose" <> OLD."purpose" AND OLD."currentVersionId" IS NOT NULL THEN
    RAISE EXCEPTION 'ConsentDocument purpose is frozen after the first publication';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "ConsentDocument_guard_update" BEFORE UPDATE ON "ConsentDocument" FOR EACH ROW EXECUTE FUNCTION guard_consent_document();
CREATE TRIGGER "ConsentDocument_guard_delete" BEFORE DELETE ON "ConsentDocument" FOR EACH ROW EXECUTE FUNCTION guard_consent_document();
CREATE TRIGGER "ConsentDocument_guard_truncate" BEFORE TRUNCATE ON "ConsentDocument" FOR EACH STATEMENT EXECUTE FUNCTION guard_consent_document();
