import { z } from "zod";
import { datasetQuerySchema } from "../modules/north/data/query-contract.js";
export const id = z.string().min(1).max(128);
export const date = z.string().datetime();
export const name = z.string().trim().min(2).max(100);
export const role = z.enum([
    "OWNER",
    "ADMIN",
    "BILLING_ADMIN",
    "MEMBER",
    "VIEWER",
]);
export const globalRole = z.enum(["USER", "DEVELOPER", "ADMIN", "SUPERADMIN"]);
export const accountStatus = z.enum(["ACTIVE", "SUSPENDED"]);
export const organizationStatus = z.enum(["ACTIVE", "SUSPENDED", "ARCHIVED"]);
export const orgParams = z.object({ organizationId: id }).strict();
export const memberParams = orgParams.extend({ userId: id });
export const org = z.object({
    id,
    name,
    slug: z.string(),
    status: organizationStatus,
    createdAt: date,
    updatedAt: date,
    homePanelId: id.nullable(),
    iconData: z.string().nullable().optional(),
    iconAssetId: id.nullable().optional(),
    description: z.string().nullable().optional(),
    brandPrimary: z.string().nullable().optional(),
    brandAccent: z.string().nullable().optional(),
});
export const user = z.object({
    id,
    name: z.string().nullable(),
    email: z.string().email(),
    role: globalRole,
    status: accountStatus,
    emailVerified: z.boolean(),
    passwordChangeRequired: z.boolean(),
    termsAcceptedAt: date.nullable(),
    termsVersion: z.string().nullable(),
    /** Organization that created this account (no real mailbox, no Personal Workspace); null for self-registered/invited accounts. */
    createdByOrganizationId: id.nullable().optional(),
    createdAt: date,
});
export const verificationEmailInput = z
    .object({ email: z.string().trim().email().max(254) })
    .strict();
export const verificationCodeInput = verificationEmailInput
    .extend({ code: z.string().regex(/^\d{6}$/) })
    .strict();
export const member = z.object({
    id,
    organizationId: id,
    userId: id,
    role,
    createdAt: date,
});
export const organizationMember = member.extend({
    email: z.string().email().max(254),
    name: z.string().nullable(),
    status: accountStatus,
});
export const organizationGroup = z.object({
    id,
    organizationId: id,
    name,
    description: z.string().nullable(),
    createdAt: date,
    updatedAt: date,
});
export const invitationKind = z.enum(["EMAIL", "CODE"]);
export const invitationStatus = z.enum([
    "PENDING",
    "ACCEPTED",
    "REVOKED",
    "EXPIRED",
]);
export const invitation = z.object({
    id,
    organizationId: id,
    kind: invitationKind,
    email: z.string().email().nullable(),
    role,
    status: invitationStatus,
    expiresAt: date,
    acceptedAt: date.nullable(),
    revokedAt: date.nullable(),
    archivedAt: date.nullable(),
    createdAt: date,
    groupIds: z.array(id),
    permissions: z.array(z.string()),
    maxUses: z.number().int(),
    useCount: z.number().int(),
    createdByUserId: id.nullable(),
    keyHint: z.string().nullable(),
});
export const groupParams = orgParams.extend({ groupId: id });
export const groupMemberParams = groupParams.extend({ userId: id });
export const localizedText = z.record(z.string().regex(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/), z.string().trim().min(1).max(500));
export const northResourceKind = z.enum(["SYSTEM", "CONTENT"]);
export const northCategoryClass = z.enum(["SYSTEM", "TEMPLATE", "CUSTOM"]);
export const northResourceStatus = z.enum(["ACTIVE", "ARCHIVED"]);
export const northPanelStatus = z.enum(["DRAFT", "PUBLISHED", "ARCHIVED"]);
export const northAudienceType = z.enum(["ALL_MEMBERS", "ROLES", "GROUPS", "PERMISSIONS", "SPECIFIC_USERS"]);
export const northPanelAccessPolicyMode = z.enum(["LEGACY_AUDIENCE", "ACL_V1"]);
export const northPermissionScope = z.enum(["PLATFORM", "ORGANIZATION", "CATEGORY", "SUBCATEGORY", "PANEL"]);
export const northMetadataInput = z.object({
    name: localizedText,
    description: localizedText.nullable().optional(),
    icon: z.string().trim().max(100).nullable().optional(),
    color: z.string().trim().regex(/^#[0-9a-fA-F]{6}$/).nullable().optional(),
    slug: z.string().trim().min(1).max(100).optional(),
    order: z.number().int().min(0).max(100000).optional(),
    navigationHidden: z.boolean().optional(),
}).strict();
const northMetadata = z.object({
    id, organizationId: id, resourceKind: northResourceKind, name: localizedText,
    description: localizedText.nullable(), icon: z.string().nullable(), color: z.string().nullable(),
    slug: z.string(), order: z.number().int(), navigationHidden: z.boolean(), createdAt: date, updatedAt: date,
});
export const northCategory = northMetadata.extend({
    scope: z.enum(["PLATFORM", "ORGANIZATION", "PERSONAL"]),
    categoryClass: northCategoryClass, status: northResourceStatus,
    sourceTemplateId: id.nullable(), sourceTemplateVersion: z.number().int().nullable(),
});
export const northSubcategory = northMetadata.extend({ categoryId: id, status: northResourceStatus });
export const northPanel = northMetadata.extend({
    subcategoryId: id, status: northPanelStatus, audienceType: northAudienceType,
    accessPolicyMode: northPanelAccessPolicyMode,
    publishedRevisionId: id.nullable(), draftRevisionId: id.nullable(),
});
export const northDatasetStatus = z.enum(["ACTIVE", "ARCHIVED"]);
export const northDatasetFieldType = z.enum(["TEXT", "INTEGER", "DECIMAL", "BOOLEAN", "DATE", "DATETIME", "TIME"]);
export const northDatasetFieldStatus = z.enum(["ACTIVE", "DEPRECATED"]);
export const northDatasetAclEffect = z.enum(["ALLOW", "DENY"]);
export const northDatasetAclPrincipalType = z.enum(["ALL_MEMBERS", "MEMBERSHIP", "GROUP", "ROLE", "CAPABILITY"]);
export const northDataset = z.object({
    id,
    organizationId: id,
    name: localizedText,
    description: localizedText.nullable(),
    slug: z.string(),
    status: northDatasetStatus,
    currentSchemaVersionId: id.nullable(),
    groupId: id.nullable(),
    periodStart: date.nullable(),
    periodEnd: date.nullable(),
    periodLabel: z.string().nullable(),
    createdBy: id,
    createdAt: date,
    updatedAt: date,
});
export const northDatasetGroupStatus = z.enum(["ACTIVE", "ARCHIVED"]);
export const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const northDatasetGroupSummary = z.object({
    datasetCount: z.number().int(), rowCount: z.number().int(), originalBytes: z.number(),
    periodStart: dateOnly.nullable(), periodEnd: dateOnly.nullable(), lastImportAt: date.nullable(),
    datasetsWithIssues: z.number().int(), health: z.enum(["EMPTY", "OK", "ISSUES"]),
});
export const northDatasetGroup = z.object({
    id, organizationId: id, slug: z.string(), name: localizedText, description: localizedText.nullable(),
    category: z.string().nullable(), tags: z.array(z.string()), metadata: z.record(z.unknown()),
    status: northDatasetGroupStatus, ownerId: id, createdAt: date, updatedAt: date, summary: northDatasetGroupSummary,
});
export const northDatasetGroupMember = z.object({
    id, slug: z.string(), name: localizedText, status: northDatasetStatus, groupId: id.nullable(),
    periodStart: dateOnly.nullable(), periodEnd: dateOnly.nullable(), periodLabel: z.string().nullable(),
    rowCount: z.number().int(), originalBytes: z.number(), updatedAt: date,
});
export const northDatasetGroupDetail = northDatasetGroup.extend({ datasets: z.array(northDatasetGroupMember) });
export const northDatasetField = z.object({
    id,
    organizationId: id,
    datasetId: id,
    key: z.string(),
    displayName: localizedText,
    description: localizedText.nullable(),
    canonicalType: northDatasetFieldType,
    semanticType: z.string().nullable(),
    nullable: z.boolean(),
    status: northDatasetFieldStatus,
    createdAt: date,
    updatedAt: date,
});
export const northDatasetSchemaVersionField = z.object({
    organizationId: id,
    datasetId: id,
    schemaVersionId: id,
    datasetFieldId: id,
    canonicalType: northDatasetFieldType,
    semanticType: z.string().nullable(),
    nullable: z.boolean(),
    status: northDatasetFieldStatus,
    ordinal: z.number().int().nonnegative(),
});
export const northDatasetSchemaVersion = z.object({
    id,
    organizationId: id,
    datasetId: id,
    version: z.number().int().min(1),
    createdBy: id,
    createdAt: date,
    fields: z.array(northDatasetSchemaVersionField),
});
export const northDatasetAcl = z.object({
    id,
    organizationId: id,
    datasetId: id,
    effect: northDatasetAclEffect,
    principalType: northDatasetAclPrincipalType,
    membershipId: id.nullable(),
    groupId: id.nullable(),
    role: role.nullable(),
    capability: z.string().nullable(),
    createdBy: id,
    createdAt: date,
});
export const northDatasetImportStatus = z.enum([
    "AWAITING_UPLOAD",
    "SECURITY_PENDING",
    "SECURITY_BLOCKED",
    "SECURITY_APPROVED",
    "ANALYZING",
    "ANALYSIS_BLOCKED",
    "AWAITING_MAPPING",
    "READY_TO_ACTIVATE",
    "ACTIVATING",
    "SUCCEEDED",
    "CANCEL_REQUESTED",
    "CANCELLED",
    "REJECTED",
    "FAILED",
]);
export const northDatasetImportScanStatus = z.enum([
    "PENDING", "SCANNING", "APPROVED", "REJECTED", "QUARANTINED", "UNAVAILABLE",
]);
export const northDatasetImport = z.object({
    id,
    organizationId: id,
    datasetId: id,
    requestedBy: id,
    filename: z.string().min(1).max(255),
    mime: z.string(),
    size: z.number().int().min(1),
    checksum: z.string().regex(/^[0-9a-f]{64}$/),
    status: northDatasetImportStatus,
    scanStatus: northDatasetImportScanStatus,
    progress: z.number().int().min(0).max(100),
    attempts: z.number().int().nonnegative(),
    maxAttempts: z.number().int().min(1),
    confirmedAt: date.nullable(),
    securityApprovedAt: date.nullable(),
    cancellationRequestedAt: date.nullable(),
    cancelledAt: date.nullable(),
    completedAt: date.nullable(),
    errorCode: z.string().nullable(),
    createdAt: date,
    updatedAt: date,
});
export const northDatasetImportColumnAnalysis = z.object({
    ordinal: z.number().int().nonnegative(),
    header: z.string().max(255).nullable(),
    inferredType: z.enum(["TEXT", "INTEGER", "DECIMAL", "BOOLEAN", "DATE", "DATETIME", "TIME", "EMPTY", "MIXED"]),
    nonEmptyCount: z.number().int().nonnegative(),
    nullable: z.boolean(),
});
export const northDatasetImportAnalysis = z.object({
    id,
    importId: id,
    parserVersion: z.string().min(1).max(128),
    workbook: z.object({
        sheets: z.array(z.object({
            ordinal: z.number().int().nonnegative(), name: z.string().max(255), rowCount: z.number().int().nonnegative(),
            columnCount: z.number().int().nonnegative(), columns: z.array(northDatasetImportColumnAnalysis).max(150),
        })).max(32),
    }),
    createdAt: date,
});
export const northDatasetImportMappingColumn = z.discriminatedUnion("action", [
    z.object({ sourceOrdinal: z.number().int().nonnegative().max(149), action: z.literal("MAP"), fieldId: id }).strict(),
    z.object({ sourceOrdinal: z.number().int().nonnegative().max(149), action: z.literal("CREATE"), key: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/), displayName: localizedText, canonicalType: northDatasetFieldType, nullable: z.boolean().optional() }).strict(),
    z.object({ sourceOrdinal: z.number().int().nonnegative().max(149), action: z.literal("IGNORE") }).strict(),
]);
export const northDatasetImportMapping = z.object({
    id,
    importId: id,
    version: z.number().int().min(1),
    sheetOrdinal: z.number().int().nonnegative(),
    headerRow: z.number().int().min(1),
    definition: z.object({ columns: z.array(northDatasetImportMappingColumn).max(150), duplicates: z.enum(["KEEP", "SKIP_EXACT"]).optional() }),
    createdBy: id,
    createdAt: date,
});
export const northDatasetQueryScalar = z.union([z.string().nullable(), z.number(), z.boolean()]);
export const northDatasetQueryColumn = z.object({
    key: z.string().min(1).max(128),
    fieldId: id.optional(),
    type: z.enum(["TEXT", "INTEGER", "DECIMAL", "BOOLEAN", "DATE", "DATETIME", "TIME"]),
});
export const northDatasetQueryResult = z.object({
    mode: z.enum(["ROWS", "AGGREGATE"]),
    datasetId: id,
    activeRevisionId: id,
    schemaVersionId: id,
    columns: z.array(northDatasetQueryColumn).max(20),
    rows: z.array(z.record(northDatasetQueryScalar)).max(1_000),
    rowCount: z.number().int().nonnegative().max(1_000),
    /** Present when the query asked for `includeTotal`: rows (ROWS) or groups (AGGREGATE) matching before paging. */
    totalRows: z.number().int().nonnegative().optional(),
    executedAt: date,
});
export const northAnalyticsBinding = z.object({
    id,
    organizationId: id,
    panelId: id,
    datasetId: id,
    name: z.string().min(1).max(100),
    query: datasetQuerySchema,
    allowedFilters: z.array(z.object({
        fieldId: id,
        operators: z.array(z.enum(["EQ", "NE", "GT", "GTE", "LT", "LTE", "CONTAINS", "IN"])).min(1).max(8),
    }).strict()).max(10),
    createdBy: id,
    createdAt: date,
    updatedAt: date,
});
export const northAnalyticsBindingFilterDefinition = z.object({
    fieldId: id,
    key: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
    displayName: localizedText,
    type: northDatasetFieldType,
    operators: z.array(z.enum(["EQ", "NE", "GT", "GTE", "LT", "LTE", "CONTAINS", "IN"])).min(1).max(8),
}).strict();
export const northAnalyticsFacetResult = z.object({
    bindingId: id,
    fieldId: id,
    // `.nullable()` on a union serializes as `anyOf + nullable`, which the response serializer rejects (500 on first use).
    values: z.array(z.object({ value: z.union([z.string().nullable(), z.number(), z.boolean()]), count: z.number().int().nonnegative() }).strict()).max(100),
    truncated: z.boolean(),
    /** Distinct values matching the search and the other filters (before paging). */
    total: z.number().int().nonnegative().optional(),
    executedAt: date,
}).strict();
export const northAnalyticsExportResult = z.object({
    format: z.enum(["csv", "xlsx"]), filename: z.string(), mime: z.string(),
    /** Rows matching the caller's selection before the export count was applied. */
    total: z.number().int().nonnegative(), rows: z.number().int().nonnegative(),
    contentBase64: z.string(),
}).strict();
const northComparisonPeriod = z.object({ from: z.string(), to: z.string() }).strict();
export const northAnalyticsBindingResult = northDatasetQueryResult.extend({
    bindingId: id,
    filterDefinitions: z.array(northAnalyticsBindingFilterDefinition).max(10),
    /** Same query over the immediately preceding period; only when the binding declares `compareBy` and the reader selected a closed date range. */
    comparison: z.object({
        period: northComparisonPeriod,
        previousPeriod: northComparisonPeriod,
        rows: z.array(z.record(northDatasetQueryScalar)).max(1_000),
    }).strict().optional(),
});
export const northAssetStatus = z.enum(["UPLOADING", "PROCESSING", "READY", "REJECTED", "QUARANTINED"]);
export const northAsset = z.object({
    id,
    organizationId: id,
    ownerId: id,
    filename: z.string().min(1).max(255),
    mime: z.string(),
    size: z.number().int().min(1),
    checksum: z.string().regex(/^[0-9a-f]{64}$/),
    status: northAssetStatus,
    confirmedAt: date.nullable(),
    deletedAt: date.nullable(),
    createdAt: date,
    updatedAt: date,
});
export const northSignedObjectRequest = z.object({
    url: z.string().url(),
    method: z.enum(["PUT", "GET"]),
    headers: z.record(z.string()),
    expiresAt: date,
});
export const plan = z.object({
    id,
    productId: id,
    code: z.string(),
    name,
    priceMinor: z.number().int().nonnegative(),
    currency: z.string(),
    interval: z.string(),
    features: z.array(z.string()),
    active: z.boolean(),
});
export const product = z.object({
    id,
    code: z.string(),
    name,
    active: z.boolean(),
    plans: z.array(plan).optional(),
});
export const invoice = z.object({
    id,
    subscriptionId: id,
    amountMinor: z.number().int(),
    currency: z.string(),
    status: z.string(),
    createdAt: date,
});
export const entitlement = z.object({
    id,
    organizationId: id,
    subscriptionId: id,
    productCode: z.string(),
    feature: z.string(),
    expiresAt: date,
    revokedAt: date.nullable(),
});
export const subscription = z.object({
    id,
    organizationId: id,
    planId: id,
    status: z.string(),
    startsAt: date,
    endsAt: date,
    createdAt: date,
    invoices: z.array(invoice).optional(),
    entitlements: z.array(entitlement).optional(),
});
export const auditEvent = z.object({
    id,
    actorId: id.nullable(),
    organizationId: id.nullable(),
    action: z.string(),
    targetType: z.string().nullable(),
    targetId: id.nullable(),
    requestId: z.string().nullable(),
    // Persisted audit metadata is arbitrary JSON written by internal callers.
    metadata: z.unknown().nullable(),
    createdAt: date,
});
export const error = z.object({
    error: z.object({
        code: z.string(),
        message: z.string(),
        requestId: z.string(),
        currentRevision: z.number().int().min(1).optional(),
        currentETag: z.string().optional(),
        // DATASET_IN_USE: what still reads the dataset.
        bindings: z.number().int().nonnegative().optional(),
        panels: z.number().int().nonnegative().optional(),
    }),
});
export const health = z.object({
    status: z.enum(["operational", "degraded"]),
    apiVersion: z.literal("v1"),
    uptimeSeconds: z.number().int().nonnegative(),
    checkedAt: date,
    modules: z.array(z.object({
        name: z.string(),
        status: z.enum(["available", "unavailable"]),
    })),
    emailDelivery: z.enum(["configured", "not_configured"]),
    emailTransport: z.enum(["available", "unavailable", "not_configured"]),
    commerceMode: z.literal("contract_provisioning"),
});
export const statusWindow = z.enum(["1h", "6h", "24h"]);
export const statusSummaryQuery = z
    .object({ window: statusWindow.default("24h") })
    .strict();
const statusBucket = z.object({
    startedAt: date,
    requests: z.number().int().nonnegative(),
    averageLatencyMs: z.number().nonnegative().nullable(),
    errors4xx: z.number().int().nonnegative(),
    errors5xx: z.number().int().nonnegative(),
});
export const statusSummary = z.object({
    window: statusWindow,
    bucketSeconds: z.number().int().min(1),
    generatedAt: date,
    observedSince: date,
    coverageSeconds: z.number().int().min(1),
    uptimeSeconds: z.number().int().nonnegative(),
    requests: z.number().int().nonnegative(),
    requestsPerSecond: z.number().nonnegative(),
    latencyMs: z.object({
        average: z.number().nonnegative().nullable(),
        p50: z.number().nonnegative().nullable(),
        p95: z.number().nonnegative().nullable(),
    }),
    errors: z.object({
        client: z.number().int().nonnegative(),
        server: z.number().int().nonnegative(),
    }),
    series: z.array(statusBucket),
});
export const contactInput = z
    .object({
    name,
    email: z.string().email().max(254),
    organization: z.string().trim().min(1).max(150),
    country: z.string().min(1).max(100),
    project: z.string().min(1).max(100),
    message: z.string().max(5000),
    locale: z.enum(["es-lat", "en-us"]),
    consent: z.literal(true),
})
    .strict();
