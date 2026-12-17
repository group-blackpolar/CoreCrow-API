import { documentViewer, filterDocumentForViewer } from "../document-visibility.js";
import type { Prisma } from "../../../lib/database.js";
import { fail } from "../../../shared/errors.js";
import { transaction, type Transaction } from "../../../shared/transaction.js";
import { auditRepository as audit } from "../../audit/repository.js";
import { hasNorthCapability } from "../../authorization/north-capabilities.js";
import { northPanelAudienceAllows } from "../audience.js";
import type { NorthPanelDocument } from "../content-schema.js";
import { authorizeDataset } from "./authorization.js";
import { allowedBindingFilterSchema, datasetQuerySchema, type AllowedBindingFilter, type BindingRuntimeOptions, type DatasetQuery, type DatasetQueryFilter } from "./query-contract.js";
import { previousPeriod, selectedPeriod, withPeriod } from "./period.js";
import { effectiveQuery, facetQuery, outputKeys, referenced } from "./binding-queries.js";
import { executeDatasetQuery, gated, readTransaction } from "./query-service.js";
import { startExportJob, readExportJob, type ExportFile } from "./export-jobs.js";
import { toCsv, toXlsx, validateExportCount, XLSX_MAX_ROWS, type ExportColumn, type ExportValue } from "./export-format.js";

type BindingInput = { name: string; datasetId: string; query: DatasetQuery; allowedFilters?: AllowedBindingFilter[] };

function target(panel: { id: string; organizationId: string; subcategoryId: string; subcategory: { categoryId: string } }) {
  return { organizationId: panel.organizationId, scope: "PANEL" as const, categoryId: panel.subcategory.categoryId, subcategoryId: panel.subcategoryId, panelId: panel.id };
}

async function panelForManagement(tx: Transaction, userId: string, organizationId: string, panelId: string) {
  const membership = await tx.membership.findUnique({ where: { organizationId_userId: { organizationId, userId } } });
  if (!membership) fail(404, "NOT_FOUND", "Panel not found");
  const panel = await tx.northPanel.findFirst({ where: { id: panelId, organizationId }, include: { subcategory: true } });
  if (!panel) fail(404, "NOT_FOUND", "Panel not found");
  if (!(await hasNorthCapability(tx, userId, "north.panel.update", target(panel)))) fail(403, "FORBIDDEN", "Permission denied");
  return panel;
}

async function validateAllowedFilters(tx: Transaction, organizationId: string, datasetId: string, allowed: AllowedBindingFilter[]) {
  const parsed = allowed.map((item) => allowedBindingFilterSchema.parse(item));
  if (new Set(parsed.map((item) => item.fieldId)).size !== parsed.length)
    fail(422, "BINDING_FILTER_INVALID", "Allowed filter fields must be unique");
  if (!parsed.length) return parsed;
  const dataset = await tx.northDataset.findFirst({
    where: { id: datasetId, organizationId, status: "ACTIVE" },
    include: { activeRevision: { include: { schemaVersion: { include: { fields: true } } } } },
  });
  if (!dataset?.activeRevision) fail(409, "DATASET_REVISION_NOT_ACTIVE", "Dataset has no active revision");
  const activeFields = new Set(dataset.activeRevision.schemaVersion.fields.filter((field) => field.status === "ACTIVE").map((field) => field.datasetFieldId));
  if (parsed.some((item) => !activeFields.has(item.fieldId)))
    fail(422, "BINDING_FILTER_INVALID", "Allowed filters must reference fields in the active dataset schema");
  return parsed;
}

const exportsRunning = new Set<string>();
/** A request answered in the same call must finish before the proxy in front of the API gives up (Cloudflare: 100 s). */
const SYNC_EXPORT_TIMEOUT_MS = 90_000;
/** A background export has no such limit; this only bounds a runaway query. */
const BULK_EXPORT_TIMEOUT_MS = 240_000;

/** Declarations that only make sense against the dataset schema: the comparison date and the searchable text fields. */
async function validateQueryDeclarations(tx: Transaction, organizationId: string, datasetId: string, query: DatasetQuery, allowed: AllowedBindingFilter[]) {
  if (!query.compareBy && !query.searchFieldIds) return;
  const dataset = await tx.northDataset.findFirst({
    where: { id: datasetId, organizationId, status: "ACTIVE" },
    include: { activeRevision: { include: { schemaVersion: { include: { fields: true } } } } },
  });
  const fields = new Map((dataset?.activeRevision?.schemaVersion.fields ?? []).filter((field) => field.status === "ACTIVE").map((field) => [field.datasetFieldId, field]));
  if (query.compareBy) {
    const field = fields.get(query.compareBy);
    if (!field || !["DATE", "DATETIME"].includes(field.canonicalType) || !allowed.some((item) => item.fieldId === query.compareBy))
      fail(422, "BINDING_COMPARE_INVALID", "compareBy must be an allowed filter on a date field of the active schema");
  }
  if (query.searchFieldIds?.some((id) => fields.get(id)?.canonicalType !== "TEXT"))
    fail(422, "BINDING_SEARCH_INVALID", "searchFieldIds must be text fields of the active schema");
}

function bindingView(binding: { id: string; organizationId: string; panelId: string; datasetId: string; name: string; query: Prisma.JsonValue; allowedFilters: Prisma.JsonValue; createdBy: string; createdAt: Date; updatedAt: Date }) {
  return { ...binding, query: datasetQuerySchema.parse(binding.query), allowedFilters: allowedBindingFilterSchema.array().parse(binding.allowedFilters) };
}

/** Shared by results and facets: a published, audience-authorized panel that references this binding, plus the binding's
 *  runtime-filter allowlist. Every failure is the same generic 404/403 so nothing about other tenants or panels leaks. */
async function authorizedPublishedPanel(tx: Transaction, userId: string, organizationId: string, panelId: string) {
      const panel = await tx.northPanel.findFirst({
        where: { id: panelId, organizationId, status: "PUBLISHED" },
        include: { subcategory: true, publishedRevision: true, audienceRoles: true, audienceGroups: true, audiencePermissions: true, audienceMemberships: true },
      });
      if (!panel?.publishedRevision || panel.resourceKind !== "CONTENT") fail(404, "NOT_FOUND", "Published panel not found");
      const panelTarget = target(panel);
      if (!(await hasNorthCapability(tx, userId, "north.panel.read", panelTarget)) || !(await hasNorthCapability(tx, userId, "north.content.read", panelTarget)))
        fail(404, "NOT_FOUND", "Published panel not found");
      if (panel.accessPolicyMode === "ACL_V1") fail(403, "FORBIDDEN", "Permission denied");
      if (!(await northPanelAudienceAllows(tx, userId, panel, panel.subcategory.categoryId))) fail(404, "NOT_FOUND", "Published panel not found");
      return { panel, published: panel.publishedRevision };
}

async function authorizedPublishedBinding(tx: Transaction, userId: string, organizationId: string, panelId: string, bindingId: string, runtimeFilters: DatasetQueryFilter[]) {
      const { published } = await authorizedPublishedPanel(tx, userId, organizationId, panelId);
      const binding = await tx.northAnalyticsBinding.findFirst({ where: { id: bindingId, organizationId, panelId } });
      if (!binding || !referenced(filterDocumentForViewer(published.document as unknown as NorthPanelDocument, await documentViewer(tx, organizationId, userId)), binding)) fail(404, "NOT_FOUND", "Binding not found");
      await authorizeDataset(tx, userId, organizationId, binding.datasetId, "north.data.query");
      const query = datasetQuerySchema.parse(binding.query);
      const allowed = allowedBindingFilterSchema.array().parse(binding.allowedFilters);
      const policy = new Map(allowed.map((item) => [item.fieldId, new Set(item.operators)]));
      if (runtimeFilters.length > 10 || runtimeFilters.some((item) => !policy.get(item.fieldId)?.has(item.operator)))
        fail(422, "BINDING_FILTER_NOT_ALLOWED", "A runtime filter is not allowed by this binding");
      return { binding, query, allowed };
}

type ExportInput = { format: "csv" | "xlsx"; count: number; filters: DatasetQueryFilter[]; sort?: BindingRuntimeOptions["sort"]; search?: string; columns?: ExportColumn[] };

/** The whole export: authorize, ONE query for the rows and the total, write the file, audit it. Slots and transactions are released before the file is written. */
async function buildExport(userId: string, organizationId: string, panelId: string, bindingId: string, input: ExportInput, { bulk }: { bulk: boolean }): Promise<ExportFile> {
  if (input.format === "xlsx" && input.count > XLSX_MAX_ROWS) fail(422, "EXPORT_TOO_MANY_ROWS_FOR_XLSX", `An Excel sheet holds up to ${XLSX_MAX_ROWS} rows; export as CSV or narrow the filters`);
  const out = await gated(() => transaction(async (tx) => {
    const { binding, query } = await authorizedPublishedBinding(tx, userId, organizationId, panelId, bindingId, input.filters);
    const outputs = outputKeys(query);
    const columns = (input.columns?.length ? input.columns : outputs.map((key) => ({ key, label: key })));
    if (columns.some((column) => !outputs.includes(column.key)) || new Set(columns.map((column) => column.key)).size !== columns.length)
      fail(422, "EXPORT_COLUMN_NOT_ALLOWED", "Export columns must be distinct output columns of this binding");
    const base = effectiveQuery(query, input.filters, { ...(input.sort ? { sort: input.sort } : {}), ...(input.search ? { search: input.search } : {}) });
    // One query for the rows AND the total: paging with OFFSET would re-run the whole aggregate for every page.
    const result = await executeDatasetQuery(tx, organizationId, binding.datasetId, { ...base, offset: 0, limit: input.count, includeTotal: true } as DatasetQuery, bulk ? BULK_EXPORT_TIMEOUT_MS : SYNC_EXPORT_TIMEOUT_MS, bulk);
    const total = result.totalRows ?? result.rows.length;
    validateExportCount(total, input.count);
    return { binding, columns, total, exported: result.rows as Array<Record<string, ExportValue>> };
  }, { ...readTransaction, timeoutMilliseconds: (bulk ? BULK_EXPORT_TIMEOUT_MS : SYNC_EXPORT_TIMEOUT_MS) + 5_000 }), { label: "binding_export", ...(bulk ? { maxWaitMs: BULK_EXPORT_TIMEOUT_MS } : {}) });
  const { binding, columns, total, exported } = out;
  const data = input.format === "csv" ? Buffer.from(toCsv(columns, exported), "utf8") : toXlsx(columns, exported, binding.name);
  await transaction((tx) => audit.append(tx, { actorId: userId, organizationId, action: "ANALYTICS_BINDING_EXPORTED", targetType: "NorthAnalyticsBinding", targetId: bindingId, metadata: { panelId, datasetId: binding.datasetId, format: input.format, rows: exported.length, total, filters: input.filters.length, searched: Boolean(input.search) } }));
  const stamp = new Date().toISOString().slice(0, 10);
  const name = binding.name.replace(/[^\w.-]+/g, "_").slice(0, 60) || "export";
  return {
    format: input.format, filename: `${name}-${stamp}.${input.format}`, total, rows: exported.length, data,
    mime: input.format === "csv" ? "text/csv;charset=utf-8" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  };
}

export const northAnalyticsBindings = {
  list(userId: string, organizationId: string, panelId: string) {
    return transaction(async (tx) => {
      await panelForManagement(tx, userId, organizationId, panelId);
      return (await tx.northAnalyticsBinding.findMany({ where: { organizationId, panelId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] })).map(bindingView);
    });
  },
  create(userId: string, organizationId: string, panelId: string, input: BindingInput) {
    return transaction(async (tx) => {
      await panelForManagement(tx, userId, organizationId, panelId);
      await authorizeDataset(tx, userId, organizationId, input.datasetId, "north.data.query");
      const query = datasetQuerySchema.parse(input.query);
      const allowedFilters = await validateAllowedFilters(tx, organizationId, input.datasetId, input.allowedFilters ?? []);
      await validateQueryDeclarations(tx, organizationId, input.datasetId, query, allowedFilters);
      await executeDatasetQuery(tx, organizationId, input.datasetId, query);
      const binding = await tx.northAnalyticsBinding.create({ data: { organizationId, panelId, datasetId: input.datasetId, name: input.name, query, allowedFilters, createdBy: userId } });
      await audit.append(tx, { actorId: userId, organizationId, action: "ANALYTICS_BINDING_CREATED", targetType: "NorthAnalyticsBinding", targetId: binding.id, metadata: { panelId, datasetId: input.datasetId } });
      return bindingView(binding);
    }, readTransaction); // the validation runs the query for real: same time budget as a read, not the 5 s default
  },
  update(userId: string, organizationId: string, panelId: string, bindingId: string, input: BindingInput) {
    return transaction(async (tx) => {
      await panelForManagement(tx, userId, organizationId, panelId);
      const current = await tx.northAnalyticsBinding.findFirst({ where: { id: bindingId, organizationId, panelId } });
      if (!current) fail(404, "NOT_FOUND", "Binding not found");
      await authorizeDataset(tx, userId, organizationId, input.datasetId, "north.data.query");
      const query = datasetQuerySchema.parse(input.query);
      const allowedFilters = await validateAllowedFilters(tx, organizationId, input.datasetId, input.allowedFilters ?? []);
      await validateQueryDeclarations(tx, organizationId, input.datasetId, query, allowedFilters);
      await executeDatasetQuery(tx, organizationId, input.datasetId, query);
      const binding = await tx.northAnalyticsBinding.update({
        where: { id_panelId_organizationId: { id: bindingId, panelId, organizationId } },
        data: { datasetId: input.datasetId, name: input.name, query, allowedFilters },
      });
      await audit.append(tx, { actorId: userId, organizationId, action: "ANALYTICS_BINDING_UPDATED", targetType: "NorthAnalyticsBinding", targetId: binding.id, metadata: { panelId, datasetId: input.datasetId } });
      return bindingView(binding);
    }, readTransaction); // the validation runs the query for real: same time budget as a read, not the 5 s default
  },
  /** Removes a binding no live revision uses; a draft or published revision that still reads it blocks the removal. */
  remove(userId: string, organizationId: string, panelId: string, bindingId: string) {
    return transaction(async (tx) => {
      const panel = await panelForManagement(tx, userId, organizationId, panelId);
      const binding = await tx.northAnalyticsBinding.findFirst({ where: { id: bindingId, organizationId, panelId } });
      if (!binding) fail(404, "NOT_FOUND", "Binding not found");
      const live = [panel.draftRevisionId, panel.publishedRevisionId].filter((id): id is string => Boolean(id));
      const revisions = await tx.northPanelRevision.findMany({ where: { id: { in: live }, panelId, organizationId }, select: { id: true, document: true } });
      if (revisions.some((revision) => referenced(revision.document as unknown as NorthPanelDocument, binding)))
        fail(409, "BINDING_IN_USE", "A draft or published version of this view still uses this data source; remove it from the view first");
      await tx.northAnalyticsBinding.delete({ where: { id_panelId_organizationId: { id: bindingId, panelId, organizationId } } });
      await audit.append(tx, { actorId: userId, organizationId, action: "ANALYTICS_BINDING_DELETED", targetType: "NorthAnalyticsBinding", targetId: bindingId, metadata: { panelId, datasetId: binding.datasetId } });
      return null;
    });
  },
  async validateReference(organizationId: string, reference: { sourceType: "metric" | "dataset"; sourceId: string; datasetId?: string }, actorId: string, tx: Transaction | undefined, panelId?: string) {
    if (reference.sourceType !== "dataset" || !reference.datasetId || !panelId || !tx) return false;
    const binding = await tx.northAnalyticsBinding.findFirst({ where: { id: reference.sourceId, organizationId, panelId, datasetId: reference.datasetId } });
    if (!binding) return false;
    try { await authorizeDataset(tx, actorId, organizationId, binding.datasetId, "north.data.query"); } catch { return false; }
    return true;
  },
  results(userId: string, organizationId: string, panelId: string, bindingId: string, runtimeFilters: DatasetQueryFilter[], options: BindingRuntimeOptions = {}, signal?: AbortSignal) {
    return gated(() => transaction(async (tx) => {
      const { binding, query, allowed } = await authorizedPublishedBinding(tx, userId, organizationId, panelId, bindingId, runtimeFilters);
      // A page inside the binding's own limit is cut from the full result: the order is total (group columns break ties), so
      // every page size and page shares one computation, and the opening page of a table can be prepared in advance.
      const resultFor = async (filters: DatasetQueryFilter[]) => {
        const exact = effectiveQuery(query, filters, options);
        const offset = options.offset ?? 0;
        const ceiling = query.limit ?? 100;
        const size = exact.limit ?? ceiling;
        const paged = options.offset !== undefined || options.limit !== undefined;
        if (!paged || exact.mode !== "AGGREGATE" || query.offset !== undefined || offset + size > ceiling)
          return executeDatasetQuery(tx, organizationId, binding.datasetId, exact);
        const { offset: _offset, limit: _limit, ...unpaged } = options;
        const full = await executeDatasetQuery(tx, organizationId, binding.datasetId, effectiveQuery(query, filters, unpaged));
        const rows = full.rows.slice(offset, offset + size);
        return { ...full, rows, rowCount: rows.length } as typeof full;
      };
      const result = await resultFor(runtimeFilters);
      let comparison: { period: { from: string; to: string }; previousPeriod: { from: string; to: string }; rows: typeof result.rows } | undefined;
      if (options.compare && query.compareBy) {
        const period = selectedPeriod(runtimeFilters, query.compareBy);
        const previous = period && previousPeriod(period.from, period.to);
        if (period && previous) {
          const earlier = await resultFor(withPeriod(runtimeFilters, query.compareBy, previous));
          comparison = { period, previousPeriod: previous, rows: earlier.rows };
        }
      }
      const definitions = allowed.length
        ? await tx.northDatasetField.findMany({
          where: { organizationId, datasetId: binding.datasetId, id: { in: allowed.map((item) => item.fieldId) } },
          select: { id: true, key: true, displayName: true, canonicalType: true },
        })
        : [];
      const byId = new Map(definitions.map((field) => [field.id, field]));
      const filterDefinitions = allowed.map((policy) => {
        const field = byId.get(policy.fieldId);
        if (!field) fail(422, "BINDING_FILTER_INVALID", "An allowed filter field no longer exists");
        return { fieldId: field.id, key: field.key, displayName: field.displayName, type: field.canonicalType, operators: policy.operators };
      });
      return { bindingId, filterDefinitions, ...result, ...(comparison ? { comparison } : {}) };
    }, readTransaction), { signal, label: "binding_results" });
  },
  /**
   * Export the rows of ONE published binding for the caller's current selection: same authorization, allowlisted filters and sort
   * as `results`, but the count is chosen by the reader in [100, total] and the binding's own page limit does not
   * apply. Total and range are decided here from the real count, never from the client. One export per user at a time.
   * `export` answers in the same request (small files); `startExport` runs the same work in the background for any size.
   */
  async export(userId: string, organizationId: string, panelId: string, bindingId: string, input: ExportInput) {
    if (exportsRunning.has(userId)) fail(429, "EXPORT_IN_PROGRESS", "Another export is still running");
    exportsRunning.add(userId);
    try {
      const file = await buildExport(userId, organizationId, panelId, bindingId, input, { bulk: false });
      return { format: file.format, filename: file.filename, total: file.total, rows: file.rows, mime: file.mime, contentBase64: file.data.toString("base64") };
    } finally {
      exportsRunning.delete(userId);
    }
  },
  /** Starts an export in the background and returns its id at once; `readExport` reports progress and delivers the file. */
  async startExport(userId: string, organizationId: string, panelId: string, bindingId: string, input: ExportInput) {
    if (input.format === "xlsx" && input.count > XLSX_MAX_ROWS) fail(422, "EXPORT_TOO_MANY_ROWS_FOR_XLSX", `An Excel sheet holds up to ${XLSX_MAX_ROWS} rows; export as CSV or narrow the filters`);
    return { jobId: startExportJob(userId, organizationId, () => buildExport(userId, organizationId, panelId, bindingId, input, { bulk: true }).then((file) => file)) };
  },
  async readExport(userId: string, organizationId: string, jobId: string) {
    const job = readExportJob(userId, organizationId, jobId);
    const file = job.file;
    return {
      status: job.status, elapsedMs: Math.max(0, Date.now() - job.startedAt),
      ...(file ? { result: { format: file.format, filename: file.filename, total: file.total, rows: file.rows, mime: file.mime, contentBase64: file.data.toString("base64") } } : {}),
      ...(job.error ? { error: job.error } : {}),
    };
  },
  /**
   * What a READER may do with a published panel: its components and, for every binding the published document references and
   * the reader may query, the output columns and the allowed runtime filters (field key, label, type, operators). Same
   * authorization as results/facets; a dataset the reader cannot query is simply absent. Used by the assistant's tools.
   */
  describePublished(userId: string, organizationId: string, panelId: string) {
    return transaction(async (tx) => {
      const { panel, published } = await authorizedPublishedPanel(tx, userId, organizationId, panelId);
      const document = published.document as unknown as NorthPanelDocument;
      const components = document.sections.flatMap((section) => section.components);
      const referenced = new Set(components.flatMap((component) => Object.values(component.bindings).flatMap((reference) => (reference.sourceType === "dataset" ? [reference.sourceId] : []))));
      const found = await tx.northAnalyticsBinding.findMany({ where: { organizationId, panelId, id: { in: [...referenced] } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
      const bindings = [];
      for (const binding of found) {
        try { await authorizeDataset(tx, userId, organizationId, binding.datasetId, "north.data.query"); } catch { continue; }
        const query = datasetQuerySchema.parse(binding.query);
        const allowed = allowedBindingFilterSchema.array().parse(binding.allowedFilters);
        const fields = allowed.length ? await tx.northDatasetField.findMany({ where: { organizationId, datasetId: binding.datasetId, id: { in: allowed.map((item) => item.fieldId) } }, select: { id: true, key: true, displayName: true, canonicalType: true } }) : [];
        const byId = new Map(fields.map((field) => [field.id, field]));
        bindings.push({
          id: binding.id, name: binding.name, datasetId: binding.datasetId, mode: query.mode, outputs: outputKeys(query),
          paged: Boolean(query.mode === "AGGREGATE" ? query.includeTotal : query.includeTotal), limit: query.limit ?? 100,
          filters: allowed.flatMap((policy) => { const field = byId.get(policy.fieldId); return field ? [{ fieldId: field.id, key: field.key, displayName: field.displayName as Record<string, string>, type: field.canonicalType, operators: policy.operators }] : []; }),
        });
      }
      const titles = components.map((component) => ({ id: component.id, type: component.type, title: (component.props as { title?: Record<string, string> }).title ?? (component.props as { label?: Record<string, string> }).label ?? null }));
      return { panelId: panel.id, name: panel.name as Record<string, string>, slug: panel.slug, components: titles, bindings };
    }, readTransaction);
  },
  facets(userId: string, organizationId: string, panelId: string, bindingId: string, input: { fieldId: string; search?: string; filters: DatasetQueryFilter[]; limit: number; offset?: number; granularity?: "DAY" | "MONTH" | "QUARTER" | "YEAR" }, signal?: AbortSignal) {
    return gated(() => transaction(async (tx) => {
      const { binding, query, allowed } = await authorizedPublishedBinding(tx, userId, organizationId, panelId, bindingId, input.filters);
      if (!allowed.some((item) => item.fieldId === input.fieldId)) fail(422, "BINDING_FILTER_NOT_ALLOWED", "Facet values are only available for fields this binding allows as filters");
      // Standard faceting: the facet's own selection is excluded so the user can still see (and add) sibling values;
      // the binding's base filters and every OTHER runtime filter always apply, so counts never reveal excluded rows.
      const others = input.filters.filter((item) => item.fieldId !== input.fieldId);
      const result = await executeDatasetQuery(tx, organizationId, binding.datasetId, facetQuery(query, input.fieldId, others, input));
      const values = result.rows.map((row) => ({ value: (row[input.fieldId] ?? null) as string | number | boolean | null, count: Number(row.count) }));
      const total = result.totalRows ?? values.length;
      return { bindingId, fieldId: input.fieldId, values, truncated: (input.offset ?? 0) + values.length < total, total, executedAt: result.executedAt };
    }, readTransaction), { signal, label: "binding_facets" });
  },
};
