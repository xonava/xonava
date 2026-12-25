import { sql } from "drizzle-orm"
import { D1_IDEMPOTENCY_ASSERTION_CAPABILITY } from "../d1IdempotencyAssertionCapability"
import { check, foreignKey, index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core"
import { FRAMEWORK_SCHEMA_VERSION_TABLE, resolveFrameworkTableNames } from "../../drizzle-shared/frameworkSchema"

/**
 * The D1 reference migrations (`migrations/d1/`), as migration ids (file names without `.sql`), in order.
 * `0006_schema_version` creates `xonava_schema_version` and records every id up to itself.
 */
export const D1_FRAMEWORK_MIGRATIONS: readonly string[] = Object.freeze(["0001_framework", "0002_workflow_signal_buffering", "0003_job_partition_head_index", "0004_lease_records", "0005_job_scope_key", "0006_schema_version", "0007_schedule_failure_count", "0008_workflow_signal_scope", "0009_durable_execution_authority", "0010_remaining_framework_tables", "0011_quarantine_and_retention", "0012_assertion_retention", "0013_workflow_children", "0014_indexes_and_retention", "0015_dispatch_indexes", "0016_audit_chain", "0017_tenant_fairness", "0018_audit_reason", "0019_approvals", "0020_machine_identity", "0021_webhooks", "0022_data_governance", "0023_trace_context", "0024_audit_coverage", "0025_notifications", "0026_quotas"])

/**
 * Default physical names of the D1 framework tables, as the reference migrations create them. The workflow, progress, record,
 * lease, temporal and sequence stores use their names in their own SQL; the job, schedule, idempotency, audit, outbox and tag
 * generation stores take the `jobs`, `job_executions`, `schedules`, `idempotency_receipts`, `audit_records`, `outbox_events` and
 * `tag_generations` tables as Drizzle objects (`getTableColumns(table)` is their column map). The reference migrations' fixture-only
 * tables (`framework_records`, `framework_idempotency`, `framework_outbox`, `framework_audit`, `framework_cache_generations`,
 * `framework_leases`, `framework_finalizers`, `framework_ev1_business_effects`) are not part of the framework schema.
 * The job progress table is `job_progress` (migration `0011`): the progress store fences its writes on the live claim of the `jobs` table.
 * The reference migration 0001 still creates the fixture tables `framework_j1_jobs` and `framework_job_progress` (a published migration never
 * drops a table); no store reads them any more, so the schema does not declare them.
 */
export const D1_FRAMEWORK_TABLES = Object.freeze({
  workflows: "framework_workflows",
  workflowSignals: "framework_workflow_signals",
  jobs: "jobs",
  jobExecutions: "job_executions",
  schedules: "schedules",
  idempotencyReceipts: "idempotency_receipts",
  idempotencyAssertions: "idempotency_assertions",
  auditRecords: "audit_records",
  auditChainMarkers: "audit_chain_markers",
  outboxEvents: "outbox_events",
  tagGenerations: "tag_generations",
  jobProgress: "job_progress",
  inboxRecords: "framework_inbox_records",
  outboxDeliveryRecords: "framework_outbox_delivery_records",
  leaseRecords: "framework_lease_records",
  temporalHeads: "framework_temporal_heads",
  temporalRevisions: "framework_temporal_revisions",
  temporalSnapshots: "framework_temporal_snapshots",
  sequences: "framework_sequences",
  quotaWindows: "framework_quota_windows",
  quotaReceipts: "framework_quota_receipts",
  serviceAccounts: "service_accounts",
  apiKeys: "api_keys",
  machineIdentityClaims: "machine_identity_claims",
  webhookEndpoints: "webhook_endpoints",
  webhookDeliveries: "webhook_deliveries",
  notifications: "framework_notifications",
  notificationPreferences: "framework_notification_preferences",
  approvals: "approval_proposals",
  approvalDecisions: "approval_decisions",
  schemaVersion: FRAMEWORK_SCHEMA_VERSION_TABLE,
  governanceHolds: "framework_governance_holds",
  governanceRequests: "framework_governance_requests",
  governanceSubjectKeys: "framework_governance_subject_keys",
})

export type D1FrameworkTableKey = keyof typeof D1_FRAMEWORK_TABLES

export interface D1FrameworkSchemaOptions {
  /**
   * Per-table physical name overrides. The job, schedule, idempotency, audit, outbox and tag generation stores take the Drizzle table,
   * so any name works (an assertion table must keep its ownership-fence trigger, which names the tables); of the others only the lease
   * and atomic record backends take a table name, and the workflow, temporal, sequence and job progress stores use the default names.
   */
  readonly tables?: Partial<Record<D1FrameworkTableKey, string>>
}

const number = (name: string) => integer(name, { mode: "number" })
const ms = (name: string) => integer(name, { mode: "timestamp_ms" })
const KINDS = sql.raw("kind IN ('created','updated','deleted','restored')")

/**
 * Drizzle definitions of the D1 framework tables, matching the reference migrations column for column (names, types, nullability,
 * defaults, keys, indexes, foreign keys and checks). Include the tables in your drizzle-kit schema to have drizzle-kit manage them.
 * Drizzle cannot declare triggers: the `framework_temporal_heads_initial` and `framework_temporal_heads_transition` triggers of
 * reference migration `0001` must be added with a custom drizzle-kit migration (copy them from the file).
 */
export function createD1FrameworkSchema(options: D1FrameworkSchemaOptions = {}) {
  const names = resolveFrameworkTableNames("D1", D1_FRAMEWORK_TABLES, options.tables)

  const workflows = sqliteTable(names.workflows, {
    id: text("id").primaryKey(),
    workflowType: text("workflow_type").notNull(),
    workflowVersion: number("workflow_version").notNull(),
    executionScope: text("execution_scope").notNull(),
    status: text("status").notNull(),
    currentStep: text("current_step").notNull(),
    variables: text("variables").notNull(),
    stepAttempt: number("step_attempt").notNull().default(0),
    compensationStack: text("compensation_stack").notNull().default("[]"),
    waitingSignal: text("waiting_signal"),
    wakeAtMs: number("wake_at_ms"),
    outcome: text("outcome"),
    failure: text("failure"),
    revision: number("revision").notNull().default(0),
    leaseOwner: text("lease_owner"),
    claimToken: text("claim_token"),
    leaseExpiresAtMs: number("lease_expires_at_ms"),
    createdAtMs: number("created_at_ms").notNull(),
    updatedAtMs: number("updated_at_ms").notNull(),
    resumeSignalId: text("resume_signal_id"),
    traceContext: text("trace_context"),
    authority: text("authority"),
    parentId: text("parent_id"),
    childKey: text("child_key"),
    depth: number("depth").notNull().default(0),
    settlePendingAtMs: number("settle_pending_at_ms"),
    rootId: text("root_id"),
  }, (t) => [
    index(`${names.workflows}_due_idx`).on(t.status, t.wakeAtMs, t.leaseExpiresAtMs, t.updatedAtMs),
    index(`${names.workflows}_status_id_idx`).on(t.status, t.id),
    index(`${names.workflows}_type_id_idx`).on(t.workflowType, t.id),
    index(`${names.workflows}_status_updated_idx`).on(t.status, t.updatedAtMs),
    uniqueIndex(`${names.workflows}_parent_key_uq`).on(t.parentId, t.childKey).where(sql.raw("parent_id IS NOT NULL")),
    index(`${names.workflows}_root_idx`).on(t.rootId).where(sql.raw("root_id IS NOT NULL")),
    index(`${names.workflows}_settle_idx`).on(t.settlePendingAtMs).where(sql.raw("settle_pending_at_ms IS NOT NULL")),
  ])

  const workflowSignals = sqliteTable(names.workflowSignals, {
    id: text("id").notNull(),
    instanceId: text("instance_id").notNull(),
    name: text("name").notNull(),
    payload: text("payload").notNull(),
    deliveredAtMs: number("delivered_at_ms").notNull(),
    seq: number("seq"),
    consumedAtMs: number("consumed_at_ms"),
    consumedRevision: number("consumed_revision"),
    closedAtMs: number("closed_at_ms"),
    closedReason: text("closed_reason"),
  }, (t) => [
    foreignKey({ name: `${names.workflowSignals}_instance_id_fk`, columns: [t.instanceId], foreignColumns: [workflows.id] }).onDelete("cascade"),
    uniqueIndex(`${names.workflowSignals}_seq_uq`).on(t.seq),
    primaryKey({ columns: [t.instanceId, t.id] }),
    index(`${names.workflowSignals}_id_idx`).on(t.id),
    index(`${names.workflowSignals}_pending_idx`).on(t.instanceId, t.name, t.seq).where(sql.raw("consumed_at_ms IS NULL AND closed_at_ms IS NULL")),
    index(`${names.workflowSignals}_closed_idx`).on(t.closedAtMs).where(sql.raw("closed_at_ms IS NOT NULL")),
    index(`${names.workflowSignals}_consumed_idx`).on(t.consumedAtMs).where(sql.raw("consumed_at_ms IS NOT NULL")),
  ])

  const jobs = sqliteTable(names.jobs, {
    id: text("id").primaryKey(),
    jobType: text("job_type").notNull(),
    jobVersion: number("job_version").notNull(),
    tenantId: text("tenant_id"),
    scope: text("scope").notNull(),
    scopeKey: text("scope_key"),
    payload: text("payload").notNull(),
    status: text("status").notNull(),
    priority: number("priority").notNull().default(0),
    attempts: number("attempts").notNull().default(0),
    maxAttempts: number("max_attempts").notNull().default(3),
    runAt: ms("run_at").notNull(),
    nextAttemptAt: ms("next_attempt_at"),
    leaseOwner: text("lease_owner"),
    leaseExpiresAt: number("lease_expires_at"),
    claimToken: text("claim_token"),
    idempotencyKey: text("idempotency_key"),
    idempotencyScope: text("idempotency_scope").notNull(),
    fingerprint: text("fingerprint").notNull(),
    correlationId: text("correlation_id"),
    lastError: text("last_error"),
    resultPayload: text("result_payload"),
    metadata: text("metadata"),
    partitionKey: text("partition_key"),
    traceContext: text("trace_context"),
    authority: text("authority"),
    createdAt: ms("created_at").notNull(),
    startedAt: ms("started_at"),
    completedAt: ms("completed_at"),
  }, (t) => [
    uniqueIndex(`${names.jobs}_idempotency_uq`).on(t.idempotencyScope, t.idempotencyKey),
    index(`${names.jobs}_due_idx`).on(t.status, t.nextAttemptAt, t.priority),
    index(`${names.jobs}_waiting_idx`).on(sql`COALESCE(next_attempt_at, run_at)`).where(sql.raw("status IN ('pending', 'retrying')")),
    index(`${names.jobs}_correlation_idx`).on(t.correlationId, t.runAt),
    index(`${names.jobs}_completed_idx`).on(t.status, t.completedAt),
    index(`${names.jobs}_list_idx`).on(t.scope, t.tenantId, t.id),
    index(`${names.jobs}_list_status_idx`).on(t.scope, t.tenantId, t.status, t.id),
    index(`${names.jobs}_partition_head_idx`).on(t.partitionKey, t.scope, t.tenantId, t.status).where(sql.raw("partition_key IS NOT NULL")),
    index(`${names.jobs}_claim_idx`).on(t.priority, t.runAt, t.id).where(sql.raw("status IN ('pending', 'retrying', 'running')")),
    index(`${names.jobs}_tenant_claim_idx`).on(t.tenantId, t.priority, t.runAt, t.id).where(sql.raw("status IN ('pending', 'retrying', 'running')")),
  ])

  const jobExecutions = sqliteTable(names.jobExecutions, {
    id: text("id").primaryKey(),
    jobId: text("job_id").notNull(),
    attempt: number("attempt").notNull(),
    workerId: text("worker_id").notNull(),
    status: text("status").notNull(),
    errorMessage: text("error_message"),
    startedAt: ms("started_at").notNull(),
    finishedAt: ms("finished_at").notNull(),
  }, (t) => [index(`${names.jobExecutions}_job_idx`).on(t.jobId)])

  const schedules = sqliteTable(names.schedules, {
    id: text("id").primaryKey(),
    scope: text("scope").notNull(),
    scopeKey: text("scope_key"),
    jobType: text("job_type").notNull(),
    jobVersion: number("job_version").notNull(),
    tenantId: text("tenant_id"),
    payload: text("payload").notNull(),
    cronExpression: text("cron_expression").notNull(),
    timezone: text("timezone").notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(sql`1` as unknown as boolean),
    overlapPolicy: text("overlap_policy").notNull(),
    misfirePolicy: text("misfire_policy").notNull(),
    nextRunAt: ms("next_run_at"),
    lastRunAt: ms("last_run_at"),
    lastStatus: text("last_status"),
    lastError: text("last_error"),
    leaseOwner: text("lease_owner"),
    leaseExpiresAt: number("lease_expires_at"),
    claimToken: text("claim_token"),
    paused: integer("paused", { mode: "boolean" }).notNull().default(sql`0` as unknown as boolean),
    effectiveFrom: ms("effective_from"),
    effectiveUntil: ms("effective_until"),
    remainingOccurrences: number("remaining_occurrences"),
    calendarExclusionKey: text("calendar_exclusion_key"),
    owner: text("owner"),
    description: text("description"),
    failureCount: number("failure_count").notNull().default(0),
    authority: text("authority"),
    quarantinedAt: ms("quarantined_at"),
    quarantineReason: text("quarantine_reason"),
  }, (t) => [index(`${names.schedules}_due_idx`).on(t.enabled, t.nextRunAt)])

  const idempotencyReceipts = sqliteTable(names.idempotencyReceipts, {
    id: text("id").primaryKey(),
    scope: text("scope").notNull(),
    key: text("key").notNull(),
    fingerprint: text("fingerprint").notNull(),
    token: text("token").notNull(),
    status: text("status").notNull(),
    result: text("result"),
    resourceEntity: text("resource_entity"),
    resourceId: text("resource_id"),
    resourceVersion: text("resource_version"),
    pendingInvalidations: text("pending_invalidations"),
    finalizerClaimOwner: text("finalizer_claim_owner"),
    finalizerClaimToken: text("finalizer_claim_token"),
    finalizerClaimExpiresAt: number("finalizer_claim_expires_at"),
    createdAt: number("created_at").notNull(),
    completedAt: number("completed_at"),
  }, (t) => [
    uniqueIndex(`${names.idempotencyReceipts}_scope_key_uq`).on(t.scope, t.key),
    index(`${names.idempotencyReceipts}_completed_idx`).on(t.completedAt).where(sql.raw("status = 'completed'")),
    index(`${names.idempotencyReceipts}_abandoned_idx`).on(t.createdAt).where(sql.raw("status = 'in-progress'")),
    index(`${names.idempotencyReceipts}_finalizer_idx`).on(t.finalizerClaimExpiresAt).where(sql.raw("status = 'business-committed' AND pending_invalidations IS NOT NULL")),
  ])

  // Carries the adapter-owned capability token: the `idempotency_assertions_ownership_fence` trigger of the reference migration is installed.
  // Guard rows (idempotency commits and `__mutation__` guards) are written with createdAtMs (0012) and pruned by the assertion retention.
  const idempotencyAssertions = Object.assign(sqliteTable(names.idempotencyAssertions, {
    scope: text("scope"),
    key: text("key"),
    fingerprint: text("fingerprint"),
    token: text("token"),
    expectedAffectedRows: number("expected_affected_rows"),
    actualAffectedRows: number("actual_affected_rows"),
    createdAtMs: number("created_at_ms"),
  }, (t) => [
    check(`${names.idempotencyAssertions}_check`, sql.raw("expected_affected_rows IS NULL OR expected_affected_rows = actual_affected_rows")),
    index(`${names.idempotencyAssertions}_created_idx`).on(t.createdAtMs),
  ]), { idempotencyAssertionCapability: D1_IDEMPOTENCY_ASSERTION_CAPABILITY })

  const auditRecords = sqliteTable(names.auditRecords, {
    id: text("id").primaryKey(),
    createdAt: ms("created_at").notNull(),
    tenantId: text("tenant_id"),
    action: text("action").notNull(),
    resourceType: text("resource_type").notNull(),
    resourceId: text("resource_id").notNull(),
    actorId: text("actor_id").notNull(),
    actorType: text("actor_type").notNull(),
    oldValue: text("old_value"),
    newValue: text("new_value"),
    metadata: text("metadata"),
    // Tamper-evident chain (0016, opt-in): all null on a record written without protection. See docs/spec/audit-chain.md.
    seal: text("seal"),
    sealKid: text("seal_kid"),
    fieldDigests: text("field_digests"),
    erased: text("erased"),
    chainScope: text("chain_scope"),
    chainSeq: integer("chain_seq"),
    chainPrev: text("chain_prev"),
    chainMac: text("chain_mac"),
    chainKid: text("chain_kid"),
    reason: text("reason"),
  }, (t) => [
    index(`${names.auditRecords}_created_idx`).on(t.createdAt),
    uniqueIndex(`${names.auditRecords}_chain_uq`).on(t.chainScope, t.chainSeq),
    index(`${names.auditRecords}_pending_idx`).on(t.createdAt, t.id).where(sql.raw("seal IS NOT NULL AND chain_seq IS NULL")),
  ])

  const auditChainMarkers = sqliteTable(names.auditChainMarkers, {
    scope: text("scope").notNull(),
    throughSeq: integer("through_seq").notNull(),
    throughMac: text("through_mac").notNull(),
    at: integer("at_ms").notNull(),
    kid: text("kid").notNull(),
    mac: text("mac").notNull(),
  }, (t) => [primaryKey({ name: `${names.auditChainMarkers}_pkey`, columns: [t.scope, t.throughSeq] })])

  const outboxEvents = sqliteTable(names.outboxEvents, {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id"),
    idempotencyScope: text("idempotency_scope").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    eventFingerprint: text("event_fingerprint").notNull(),
    eventType: text("event_type").notNull(),
    eventVersion: number("event_version").notNull(),
    aggregateType: text("aggregate_type").notNull(),
    aggregateId: text("aggregate_id").notNull(),
    payload: text("payload", { mode: "json" }).notNull(),
    provenance: text("provenance", { mode: "json" }),
    // Sealed outbox rows (0024, opt-in): null on a row written without a sealer.
    seal: text("seal"),
    sealKid: text("seal_kid"),
    occurredAt: ms("occurred_at").notNull(),
    createdAt: ms("created_at").notNull().default(sql`CAST(unixepoch('subsec')*1000 AS INTEGER)`),
  }, (t) => [uniqueIndex(`${names.outboxEvents}_scope_key_uq`).on(t.idempotencyScope, t.idempotencyKey), index(`${names.outboxEvents}_created_idx`).on(t.createdAt, t.id)])

  const governanceHolds = sqliteTable(names.governanceHolds, {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    scopeId: text("scope_id").notNull(),
    kind: text("kind").notNull(),
    targetType: text("target_type"),
    targetId: text("target_id"),
    reason: text("reason").notNull(),
    placedBy: text("placed_by").notNull(),
    placedAt: integer("placed_at_ms", { mode: "timestamp_ms" }).notNull(),
    releasedAt: integer("released_at", { mode: "timestamp_ms" }),
    releasedBy: text("released_by"),
    releaseReason: text("release_reason"),
  }, (t) => [
    check(`${names.governanceHolds}_kind_check`, sql.raw("kind IN ('tenant','entity','resource','subject')")),
    index(`${names.governanceHolds}_active_idx`).on(t.tenantId, t.id).where(sql.raw("released_at IS NULL")),
    index(`${names.governanceHolds}_scope_idx`).on(t.scopeId).where(sql.raw("released_at IS NULL")),
  ])

  const tagGenerations = sqliteTable(names.tagGenerations, {
    tag: text("tag").primaryKey(),
    generation: number("generation").notNull(),
  })

  const jobProgress = sqliteTable(names.jobProgress, {
    jobId: text("job_id").primaryKey(),
    attempt: number("attempt").notNull(),
    sequence: number("sequence").notNull(),
    percent: real("percent"),
    checkpoint: text("checkpoint"),
    updatedAtMs: number("updated_at_ms").notNull(),
  })

  // The delivery prune reads `state` and one time field of the JSON record; the index spells the expressions the prune spells.
  const recordTable = (name: string, timeField: "processedAt" | "publishedAt") => sqliteTable(name, {
    recordKey: text("record_key").primaryKey(),
    record: text("record").notNull(),
    revision: number("revision").notNull().default(0),
  }, (t) => [
    index(`${name}_${timeField === "processedAt" ? "processed" : "published"}_idx`).on(sql`json_extract(record, '$.state')`, sql.raw(`json_extract(record, '$.${timeField}')`)),
    // Due discovery: oldest-due first among the not-yet-terminal states.
    index(`${name}_due_idx`).on(sql`COALESCE(json_extract(record, '$.nextAttemptAt'), '')`, t.recordKey).where(sql.raw("json_extract(record, '$.state') IN ('pending', 'retry_scheduled')")),
  ])
  const inboxRecords = recordTable(names.inboxRecords, "processedAt")
  const outboxDeliveryRecords = recordTable(names.outboxDeliveryRecords, "publishedAt")

  const leaseRecords = sqliteTable(names.leaseRecords, {
    resourceKey: text("resource_key").primaryKey(),
    lease: text("lease"),
    revision: number("revision").notNull().default(0),
  })

  const temporalHeads = sqliteTable(names.temporalHeads, {
    scopeId: text("scope_id").notNull(),
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id").notNull(),
    revision: number("revision").notNull(),
    occurredAtMs: number("occurred_at_ms").notNull(),
    kind: text("kind").notNull(),
  }, (t) => [
    primaryKey({ columns: [t.scopeId, t.entityType, t.entityId] }),
    check(`${names.temporalHeads}_revision_check`, sql.raw("revision > 0")),
    check(`${names.temporalHeads}_kind_check`, KINDS),
  ])

  const temporalRevisions = sqliteTable(names.temporalRevisions, {
    scopeId: text("scope_id").notNull(),
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id").notNull(),
    revision: number("revision").notNull(),
    occurredAtMs: number("occurred_at_ms").notNull(),
    kind: text("kind").notNull(),
    state: text("state"),
    entityVersion: number("entity_version"),
    eventId: text("event_id"),
    auditId: text("audit_id"),
  }, (t) => [
    primaryKey({ columns: [t.scopeId, t.entityType, t.entityId, t.revision] }),
    index(`${names.temporalRevisions}_time_idx`).on(t.scopeId, t.entityType, t.entityId, t.occurredAtMs, t.revision),
    check(`${names.temporalRevisions}_revision_check`, sql.raw("revision > 0")),
    check(`${names.temporalRevisions}_kind_check`, KINDS),
    check(`${names.temporalRevisions}_check`, sql.raw("(kind = 'deleted' AND state IS NULL) OR (kind <> 'deleted' AND state IS NOT NULL)")),
  ])

  const temporalSnapshots = sqliteTable(names.temporalSnapshots, {
    scopeId: text("scope_id").notNull(),
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id").notNull(),
    revision: number("revision").notNull(),
    occurredAtMs: number("occurred_at_ms").notNull(),
    state: text("state"),
  }, (t) => [
    primaryKey({ columns: [t.scopeId, t.entityType, t.entityId, t.revision] }),
    check(`${names.temporalSnapshots}_revision_check`, sql.raw("revision >= 0")),
    index(`${names.temporalSnapshots}_occurred_idx`).on(t.occurredAtMs),
  ])

  const quotaWindows = sqliteTable(names.quotaWindows, {
    bucket: text("bucket").primaryKey(),
    scopeId: text("scope_id").notNull(),
    quotaKey: text("quota_key").notNull(),
    used: number("used").notNull(),
    resetAtMs: number("reset_at_ms").notNull(),
  }, (t) => [check(`${names.quotaWindows}_used_check`, sql.raw("used >= 0")), index(`${names.quotaWindows}_reset_idx`).on(t.resetAtMs)])

  const quotaReceipts = sqliteTable(names.quotaReceipts, {
    receiptKey: text("receipt_key").primaryKey(),
    scopeId: text("scope_id").notNull(),
    bucket: text("bucket").notNull(),
    amount: number("amount").notNull(),
    quotaLimit: number("quota_limit").notNull(),
    used: number("used").notNull(),
    resetAtMs: number("reset_at_ms").notNull(),
    released: integer("released").notNull(),
  }, (t) => [index(`${names.quotaReceipts}_reset_idx`).on(t.resetAtMs)])

  const sequences = sqliteTable(names.sequences, {
    scopeId: text("scope_id").notNull(),
    name: text("name").notNull(),
    period: text("period").notNull(),
    value: number("value").notNull(),
  }, (t) => [
    primaryKey({ columns: [t.scopeId, t.name, t.period] }),
    check(`${names.sequences}_value_check`, sql.raw("value > 0")),
    index(`${names.sequences}_name_period_idx`).on(t.name, t.period),
  ])

  const serviceAccounts = sqliteTable(names.serviceAccounts, {
    id: text("id").primaryKey(),
    scopeId: text("scope_id").notNull(),
    name: text("name").notNull(),
    status: text("status").notNull(),
    owner: text("owner").notNull(),
    attributes: text("attributes", { mode: "json" }).notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: ms("created_at").notNull(),
    updatedAt: ms("updated_at").notNull(),
    revision: number("revision").notNull(),
  }, (t) => [
    check(`${names.serviceAccounts}_status_check`, sql.raw("status IN ('active','disabled')")),
    index(`${names.serviceAccounts}_scope_idx`).on(t.scopeId, t.id),
  ])

  const apiKeys = sqliteTable(names.apiKeys, {
    id: text("id").primaryKey(),
    scopeId: text("scope_id").notNull(),
    accountId: text("account_id").notNull(),
    secretHash: text("secret_hash").notNull(),
    lastFour: text("last_four").notNull(),
    scopes: text("scopes", { mode: "json" }).notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: ms("created_at").notNull(),
    expiresAt: ms("expires_at"),
    revokedAt: ms("revoked_at"),
    revokedBy: text("revoked_by"),
    lastUsedAt: ms("last_used_at"),
    successorKeyId: text("successor_key_id"),
    revision: number("revision").notNull(),
  }, (t) => [
    index(`${names.apiKeys}_account_idx`).on(t.scopeId, t.accountId, t.id),
    index(`${names.apiKeys}_expires_idx`).on(t.expiresAt),
    index(`${names.apiKeys}_revoked_idx`).on(t.revokedAt),
  ])

  const machineIdentityClaims = sqliteTable(names.machineIdentityClaims, {
    id: text("id").primaryKey(),
    fingerprint: text("fingerprint").notNull(),
    targetId: text("target_id").notNull(),
  }, (t) => [index(`${names.machineIdentityClaims}_target_idx`).on(t.targetId)])

  const webhookEndpoints = sqliteTable(names.webhookEndpoints, {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    url: text("url").notNull(),
    description: text("description").notNull(),
    eventTypes: text("event_types").notNull(),
    status: text("status").notNull(),
    statusReason: text("status_reason"),
    secrets: text("secrets").notNull(),
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    version: integer("version").notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  }, (t) => [index(`${names.webhookEndpoints}_tenant_idx`).on(t.tenantId, t.id)])

  const webhookDeliveries = sqliteTable(names.webhookDeliveries, {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    endpointId: text("endpoint_id").notNull(),
    eventId: text("event_id").notNull(),
    eventType: text("event_type").notNull(),
    body: text("body").notNull(),
    status: text("status").notNull(),
    attempts: integer("attempts").notNull(),
    generation: integer("generation").notNull(),
    history: text("history").notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  }, (t) => [
    uniqueIndex(`${names.webhookDeliveries}_event_uq`).on(t.endpointId, t.eventId),
    index(`${names.webhookDeliveries}_endpoint_idx`).on(t.tenantId, t.endpointId, t.id),
    index(`${names.webhookDeliveries}_prune_idx`).on(t.status, t.updatedAt),
  ])

  const notifications = sqliteTable(names.notifications, {
    id: text("id").primaryKey(),
    scopeId: text("scope_id").notNull(),
    tenantId: text("tenant_id"),
    recipientId: text("recipient_id").notNull(),
    type: text("type").notNull(),
    payloadVersion: integer("payload_version").notNull(),
    payload: text("payload").notNull(),
    subjectType: text("subject_type"),
    subjectId: text("subject_id"),
    dedupeKey: text("dedupe_key").notNull(),
    folder: text("folder").notNull(),
    unread: integer("unread").notNull(),
    createdAt: text("created_at").notNull(),
    readAt: text("read_at"),
    expiresAt: text("expires_at").notNull(),
  }, (t) => [
    uniqueIndex(`${names.notifications}_dedupe_uq`).on(t.scopeId, t.recipientId, t.type, t.dedupeKey),
    index(`${names.notifications}_folder_idx`).on(t.scopeId, t.recipientId, t.folder, t.id),
    index(`${names.notifications}_unread_idx`).on(t.scopeId, t.recipientId, t.folder, t.unread, t.id),
    index(`${names.notifications}_expiry_idx`).on(t.expiresAt),
  ])

  const notificationPreferences = sqliteTable(names.notificationPreferences, {
    scopeId: text("scope_id").notNull(),
    tenantId: text("tenant_id"),
    recipientId: text("recipient_id").notNull(),
    type: text("type").notNull(),
    channel: text("channel").notNull(),
    enabled: integer("enabled").notNull(),
    updatedAt: text("updated_at").notNull(),
  }, (t) => [primaryKey({ columns: [t.scopeId, t.recipientId, t.type, t.channel] })])

  const approvals = sqliteTable(names.approvals, {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    operationKey: text("operation_key").notNull(),
    definitionVersion: number("definition_version").notNull(),
    status: text("status").notNull(),
    revision: number("revision").notNull(),
    payload: text("payload").notNull(),
    inputDigest: text("input_digest").notNull(),
    proposerId: text("proposer_id").notNull(),
    proposerAuthority: text("proposer_authority").notNull(),
    resourceType: text("resource_type").notNull(),
    resourceId: text("resource_id").notNull(),
    resourceVersion: text("resource_version").notNull(),
    requiredApprovals: number("required_approvals").notNull(),
    createdAtMs: number("created_at_ms").notNull(),
    expiresAtMs: number("expires_at_ms").notNull(),
    closedAtMs: number("closed_at_ms"),
  }, (t) => [
    index(`${names.approvals}_tenant_idx`).on(t.tenantId, t.createdAtMs),
    index(`${names.approvals}_status_idx`).on(t.tenantId, t.status, t.createdAtMs),
    index(`${names.approvals}_resource_idx`).on(t.tenantId, t.resourceType, t.resourceId, t.createdAtMs),
    index(`${names.approvals}_closed_idx`).on(t.status, t.closedAtMs),
    index(`${names.approvals}_expiry_idx`).on(t.status, t.expiresAtMs),
    check(`${names.approvals}_status_chk`, sql.raw("status IN ('pending','approved','rejected','withdrawn','applied') AND (closed_at_ms IS NULL) = (status IN ('pending','approved'))")),
    check(`${names.approvals}_required_chk`, sql.raw("required_approvals BETWEEN 1 AND 10")),
  ])

  const approvalDecisions = sqliteTable(names.approvalDecisions, {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    approvalId: text("approval_id").notNull(),
    approverId: text("approver_id").notNull(),
    approver: text("approver").notNull(),
    decision: text("decision").notNull(),
    inputDigest: text("input_digest").notNull(),
    reason: text("reason"),
    decidedAtMs: number("decided_at_ms").notNull(),
  }, (t) => [
    uniqueIndex(`${names.approvalDecisions}_approver_uq`).on(t.approvalId, t.approverId),
    check(`${names.approvalDecisions}_decision_chk`, sql.raw("decision IN ('approve','reject')")),
    foreignKey({ name: `${names.approvalDecisions}_approval_fk`, columns: [t.approvalId], foreignColumns: [approvals.id] }).onDelete("cascade"),
  ])

  const schemaVersion = sqliteTable(names.schemaVersion, {
    migrationId: text("migration_id").primaryKey(),
    appliedAtMs: number("applied_at_ms").notNull(),
  })

  const governanceRequests = sqliteTable(names.governanceRequests, {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    kind: text("kind").notNull(),
    subjectType: text("subject_type").notNull(),
    subjectId: text("subject_id").notNull(),
    state: text("state").notNull(),
    revision: number("revision").notNull(),
    reason: text("reason").notNull(),
    requestedBy: text("requested_by").notNull(),
    progress: text("progress").notNull(),
    createdAt: integer("created_at_ms", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at_ms", { mode: "timestamp_ms" }).notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
  }, (t) => [index(`${names.governanceRequests}_subject_idx`).on(t.tenantId, t.subjectType, t.subjectId)])
  const governanceSubjectKeys = sqliteTable(names.governanceSubjectKeys, {
    tenantId: text("tenant_id").notNull(),
    subjectType: text("subject_type").notNull(),
    subjectId: text("subject_id").notNull(),
    wrappedBy: text("wrapped_by"),
    wrapped: text("wrapped"),
  }, (t) => [primaryKey({ columns: [t.tenantId, t.subjectType, t.subjectId] })])

  return { workflows, workflowSignals, jobs, jobExecutions, schedules, idempotencyReceipts, idempotencyAssertions, auditRecords, auditChainMarkers, outboxEvents, tagGenerations, jobProgress, inboxRecords, outboxDeliveryRecords, leaseRecords, temporalHeads, temporalRevisions, temporalSnapshots, sequences, quotaWindows, quotaReceipts, serviceAccounts, apiKeys, machineIdentityClaims, webhookEndpoints, webhookDeliveries, notifications, notificationPreferences, approvals, approvalDecisions, schemaVersion, governanceHolds, governanceRequests, governanceSubjectKeys }
}

export type D1FrameworkSchema = ReturnType<typeof createD1FrameworkSchema>

const defaults: D1FrameworkSchema = createD1FrameworkSchema()
/** The framework tables under their default names; `export * from "@xonava/adapters/drizzle-d1/schema"` in a drizzle-kit schema file picks them up. */
export const xonavaWorkflows: D1FrameworkSchema["workflows"] = defaults.workflows
export const xonavaWorkflowSignals: D1FrameworkSchema["workflowSignals"] = defaults.workflowSignals
export const xonavaJobs: D1FrameworkSchema["jobs"] = defaults.jobs
export const xonavaJobExecutions: D1FrameworkSchema["jobExecutions"] = defaults.jobExecutions
export const xonavaSchedules: D1FrameworkSchema["schedules"] = defaults.schedules
export const xonavaIdempotencyReceipts: D1FrameworkSchema["idempotencyReceipts"] = defaults.idempotencyReceipts
export const xonavaIdempotencyAssertions: D1FrameworkSchema["idempotencyAssertions"] = defaults.idempotencyAssertions
export const xonavaAuditRecords: D1FrameworkSchema["auditRecords"] = defaults.auditRecords
export const xonavaAuditChainMarkers: D1FrameworkSchema["auditChainMarkers"] = defaults.auditChainMarkers
export const xonavaOutboxEvents: D1FrameworkSchema["outboxEvents"] = defaults.outboxEvents
export const xonavaTagGenerations: D1FrameworkSchema["tagGenerations"] = defaults.tagGenerations
export const xonavaJobProgress: D1FrameworkSchema["jobProgress"] = defaults.jobProgress
export const xonavaInboxRecords: D1FrameworkSchema["inboxRecords"] = defaults.inboxRecords
export const xonavaOutboxDeliveryRecords: D1FrameworkSchema["outboxDeliveryRecords"] = defaults.outboxDeliveryRecords
export const xonavaLeaseRecords: D1FrameworkSchema["leaseRecords"] = defaults.leaseRecords
export const xonavaTemporalHeads: D1FrameworkSchema["temporalHeads"] = defaults.temporalHeads
export const xonavaTemporalRevisions: D1FrameworkSchema["temporalRevisions"] = defaults.temporalRevisions
export const xonavaTemporalSnapshots: D1FrameworkSchema["temporalSnapshots"] = defaults.temporalSnapshots
export const xonavaSequences: D1FrameworkSchema["sequences"] = defaults.sequences
export const xonavaQuotaWindows: D1FrameworkSchema["quotaWindows"] = defaults.quotaWindows
export const xonavaQuotaReceipts: D1FrameworkSchema["quotaReceipts"] = defaults.quotaReceipts
export const xonavaServiceAccounts: D1FrameworkSchema["serviceAccounts"] = defaults.serviceAccounts
export const xonavaApiKeys: D1FrameworkSchema["apiKeys"] = defaults.apiKeys
export const xonavaMachineIdentityClaims: D1FrameworkSchema["machineIdentityClaims"] = defaults.machineIdentityClaims
export const xonavaWebhookEndpoints: D1FrameworkSchema["webhookEndpoints"] = defaults.webhookEndpoints
export const xonavaWebhookDeliveries: D1FrameworkSchema["webhookDeliveries"] = defaults.webhookDeliveries
export const xonavaNotifications: D1FrameworkSchema["notifications"] = defaults.notifications
export const xonavaNotificationPreferences: D1FrameworkSchema["notificationPreferences"] = defaults.notificationPreferences
export const xonavaApprovals: D1FrameworkSchema["approvals"] = defaults.approvals
export const xonavaApprovalDecisions: D1FrameworkSchema["approvalDecisions"] = defaults.approvalDecisions
export const xonavaSchemaVersion: D1FrameworkSchema["schemaVersion"] = defaults.schemaVersion
export const xonavaGovernanceHolds: D1FrameworkSchema["governanceHolds"] = defaults.governanceHolds
export const xonavaGovernanceRequests: D1FrameworkSchema["governanceRequests"] = defaults.governanceRequests
export const xonavaGovernanceSubjectKeys: D1FrameworkSchema["governanceSubjectKeys"] = defaults.governanceSubjectKeys
