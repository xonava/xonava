import { sql } from "drizzle-orm"
import { bigint, boolean, check, doublePrecision, foreignKey, index, integer, jsonb, pgSchema, pgTable, primaryKey, text, timestamp, unique, uniqueIndex } from "drizzle-orm/pg-core"
import { FRAMEWORK_SCHEMA_VERSION_TABLE, frameworkIdentifier, resolveFrameworkTableNames } from "../../drizzle-shared/frameworkSchema"

/**
 * The PostgreSQL reference migrations (`migrations/postgres/`), as migration ids (file names without `.sql`), in order.
 * `0006_schema_version` creates `xonava_schema_version` and records every id up to itself.
 */
export const PG_FRAMEWORK_MIGRATIONS: readonly string[] = Object.freeze(["0001_framework", "0002_workflow_signal_buffering", "0003_job_partition_head_index", "0004_lease_records", "0005_job_scope_key", "0006_schema_version", "0007_schedule_failure_count", "0008_workflow_signal_scope", "0009_durable_execution_authority", "0010_remaining_framework_tables", "0011_quarantine_and_retention", "0012_workflow_children", "0013_indexes_and_retention", "0014_dispatch_indexes", "0015_audit_chain", "0016_tenant_fairness", "0017_audit_reason", "0018_approvals", "0019_machine_identity", "0020_webhooks", "0021_data_governance", "0022_trace_context", "0023_audit_coverage", "0024_notifications", "0025_quotas"])

/**
 * Default physical names of the PostgreSQL framework tables, as the reference migrations create them. The stores that read and
 * write with their own SQL use the names of the workflow, progress, record, lease, temporal and sequence tables; the job, schedule,
 * idempotency, audit, outbox and tag generation stores take these tables as Drizzle objects (`getTableColumns(table)` is their column
 * map). The reference migrations' fixture-only tables (`records`, `idempotency`, `outbox`, `audit`, `cache_generations`, `leases`,
 * `finalizers`, `ev1_business_effects`, `j1_jobs`) are not part of the framework schema; the framework tables of the same purpose
 * (`idempotency_receipts`, `outbox_events`, `audit_records`, `tag_generations`) have other names so the two sets never collide.
 */
export const PG_FRAMEWORK_TABLES = Object.freeze({
  workflows: "workflows",
  workflowSignals: "workflow_signals",
  jobs: "jobs",
  jobExecutions: "job_executions",
  jobProgress: "job_progress",
  schedules: "schedules",
  idempotencyReceipts: "idempotency_receipts",
  auditRecords: "audit_records",
  auditChainMarkers: "audit_chain_markers",
  auditChainHeads: "audit_chain_heads",
  outboxEvents: "outbox_events",
  tagGenerations: "tag_generations",
  inboxRecords: "inbox_records",
  outboxDeliveryRecords: "outbox_delivery_records",
  leaseRecords: "lease_records",
  temporalHeads: "temporal_heads",
  temporalRevisions: "temporal_revisions",
  temporalSnapshots: "temporal_snapshots",
  sequences: "sequences",
  quotaWindows: "quota_windows",
  quotaReceipts: "quota_receipts",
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
  governanceHolds: "governance_holds",
  governanceGate: "governance_gate",
  governanceRequests: "governance_requests",
  governanceSubjectKeys: "governance_subject_keys",
})

export type PgFrameworkTableKey = keyof typeof PG_FRAMEWORK_TABLES

export interface PgFrameworkSchemaOptions {
  /** PostgreSQL schema holding the tables (default `public`, the stores' default; the reference migration files use `framework_test`). */
  readonly schema?: string
  /**
   * Per-table physical name overrides. The job, schedule, idempotency, audit, outbox and tag generation stores take the Drizzle table,
   * so any name works; of the others only the lease and atomic record backends take a table name, and the workflow, temporal,
   * sequence and job progress stores use the default names.
   */
  readonly tables?: Partial<Record<PgFrameworkTableKey, string>>
}

const bigintNumber = (name: string) => bigint(name, { mode: "number" })
const timestamptz = (name: string) => timestamp(name, { withTimezone: true, mode: "date" })
const KINDS = sql.raw("kind IN ('created','updated','deleted','restored')")

/**
 * Drizzle definitions of the PostgreSQL framework tables, matching the reference migrations column for column (names, types,
 * nullability, defaults, keys, indexes and checks). Index and constraint names are derived from the table names, so the defaults
 * reproduce the names the reference migrations create. Include the tables in your drizzle-kit schema to have drizzle-kit manage them.
 */
export function createPgFrameworkSchema(options: PgFrameworkSchemaOptions = {}) {
  const schema = frameworkIdentifier("PostgreSQL", options.schema ?? "public", "schema name")
  const names = resolveFrameworkTableNames("PostgreSQL", PG_FRAMEWORK_TABLES, options.tables)
  // drizzle refuses pgSchema("public"); unqualified tables live in the public schema.
  const table = schema === "public" ? pgTable : pgSchema(schema).table as unknown as typeof pgTable

  const workflows = table(names.workflows, {
    id: text("id").primaryKey(),
    workflowType: text("workflow_type").notNull(),
    workflowVersion: integer("workflow_version").notNull(),
    executionScope: jsonb("execution_scope").notNull(),
    status: text("status").notNull(),
    currentStep: text("current_step").notNull(),
    variables: jsonb("variables").notNull(),
    stepAttempt: integer("step_attempt").notNull().default(0),
    compensationStack: jsonb("compensation_stack").notNull().default(sql`'[]'::jsonb`),
    waitingSignal: text("waiting_signal"),
    wakeAt: timestamptz("wake_at"),
    outcome: text("outcome"),
    failure: jsonb("failure"),
    revision: bigintNumber("revision").notNull().default(0),
    leaseOwner: text("lease_owner"),
    claimToken: text("claim_token"),
    leaseExpiresAt: timestamptz("lease_expires_at"),
    createdAt: timestamptz("created_at").notNull().default(sql`clock_timestamp()`),
    updatedAt: timestamptz("updated_at").notNull().default(sql`clock_timestamp()`),
    resumeSignalId: text("resume_signal_id"),
    traceContext: text("trace_context"),
    authority: text("authority"),
    parentId: text("parent_id"),
    childKey: text("child_key"),
    depth: integer("depth").notNull().default(0),
    settlePendingAt: timestamptz("settle_pending_at"),
    rootId: text("root_id"),
  }, (t) => [
    index(`${names.workflows}_due_idx`).on(t.status, t.wakeAt, t.leaseExpiresAt, t.updatedAt),
    index(`${names.workflows}_status_id_idx`).on(t.status, t.id),
    index(`${names.workflows}_type_id_idx`).on(t.workflowType, t.id),
    index(`${names.workflows}_status_updated_idx`).on(t.status, t.updatedAt),
    uniqueIndex(`${names.workflows}_parent_key_uq`).on(t.parentId, t.childKey).where(sql.raw("parent_id IS NOT NULL")),
    index(`${names.workflows}_root_idx`).on(t.rootId).where(sql.raw("root_id IS NOT NULL")),
    index(`${names.workflows}_settle_idx`).on(t.settlePendingAt).where(sql.raw("settle_pending_at IS NOT NULL")),
    check(`${names.workflows}_child_chk`, sql.raw("(parent_id IS NULL AND child_key IS NULL AND root_id IS NULL AND settle_pending_at IS NULL AND depth = 0) OR (parent_id IS NOT NULL AND child_key IS NOT NULL AND root_id IS NOT NULL AND depth >= 1)")),
  ])

  const workflowSignals = table(names.workflowSignals, {
    id: text("id").notNull(),
    instanceId: text("instance_id").notNull(),
    name: text("name").notNull(),
    payload: jsonb("payload").notNull(),
    deliveredAt: timestamptz("delivered_at").notNull().default(sql`clock_timestamp()`),
    seq: bigintNumber("seq").notNull().generatedAlwaysAsIdentity(),
    consumedAt: timestamptz("consumed_at"),
    consumedRevision: bigintNumber("consumed_revision"),
    closedAt: timestamptz("closed_at"),
    closedReason: text("closed_reason"),
  }, (t) => [
    foreignKey({ name: `${names.workflowSignals}_instance_id_fkey`, columns: [t.instanceId], foreignColumns: [workflows.id] }).onDelete("cascade"),
    unique(`${names.workflowSignals}_seq_uq`).on(t.seq),
    primaryKey({ name: `${names.workflowSignals}_pkey`, columns: [t.instanceId, t.id] }),
    index(`${names.workflowSignals}_id_idx`).on(t.id),
    index(`${names.workflowSignals}_pending_idx`).on(t.instanceId, t.name, t.seq).where(sql.raw("consumed_at IS NULL AND closed_at IS NULL")),
    index(`${names.workflowSignals}_closed_idx`).on(t.closedAt).where(sql.raw("closed_at IS NOT NULL")),
    index(`${names.workflowSignals}_consumed_idx`).on(t.consumedAt).where(sql.raw("consumed_at IS NOT NULL")),
    check(`${names.workflowSignals}_closed_chk`, sql.raw("(closed_at IS NULL AND closed_reason IS NULL) OR (closed_at IS NOT NULL AND closed_reason IN ('terminal', 'cancelled') AND consumed_at IS NULL)")),
  ])

  const jobs = table(names.jobs, {
    id: text("id").primaryKey(),
    jobType: text("job_type").notNull(),
    jobVersion: integer("job_version").notNull(),
    tenantId: text("tenant_id"),
    scope: text("scope").notNull(),
    scopeKey: text("scope_key"),
    payload: text("payload").notNull(),
    status: text("status").notNull(),
    priority: integer("priority").notNull().default(0),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(3),
    runAt: timestamptz("run_at").notNull(),
    nextAttemptAt: timestamptz("next_attempt_at"),
    leaseOwner: text("lease_owner"),
    leaseExpiresAt: timestamptz("lease_expires_at"),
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
    createdAt: timestamptz("created_at").notNull().default(sql`clock_timestamp()`),
    startedAt: timestamptz("started_at"),
    completedAt: timestamptz("completed_at"),
  }, (t) => [
    unique(`${names.jobs}_idempotency_uq`).on(t.idempotencyScope, t.idempotencyKey),
    index(`${names.jobs}_due_idx`).on(t.status, t.nextAttemptAt, t.priority),
    index(`${names.jobs}_waiting_idx`).on(sql`COALESCE(next_attempt_at, run_at)`).where(sql.raw("status = ANY (ARRAY['pending', 'retrying'])")),
    index(`${names.jobs}_correlation_idx`).on(t.correlationId, t.runAt),
    index(`${names.jobs}_completed_idx`).on(t.status, t.completedAt),
    index(`${names.jobs}_list_idx`).on(t.scope, t.tenantId, t.id),
    index(`${names.jobs}_list_status_idx`).on(t.scope, t.tenantId, t.status, t.id),
    index(`${names.jobs}_partition_head_idx`).on(t.partitionKey, t.scope, t.tenantId, t.status).where(sql.raw("partition_key IS NOT NULL")),
    index(`${names.jobs}_claim_idx`).on(t.priority, t.runAt, t.id).where(sql.raw("status = ANY (ARRAY['pending', 'retrying', 'running'])")),
    index(`${names.jobs}_tenant_claim_idx`).on(t.tenantId, t.priority, t.runAt, t.id).where(sql.raw("status = ANY (ARRAY['pending', 'retrying', 'running'])")),
  ])

  const jobExecutions = table(names.jobExecutions, {
    id: text("id").primaryKey(),
    jobId: text("job_id").notNull(),
    attempt: integer("attempt").notNull(),
    workerId: text("worker_id").notNull(),
    status: text("status").notNull(),
    errorMessage: text("error_message"),
    startedAt: timestamptz("started_at").notNull(),
    finishedAt: timestamptz("finished_at").notNull(),
  }, (t) => [index(`${names.jobExecutions}_job_idx`).on(t.jobId)])

  const schedules = table(names.schedules, {
    id: text("id").primaryKey(),
    scope: text("scope").notNull(),
    scopeKey: text("scope_key"),
    jobType: text("job_type").notNull(),
    jobVersion: integer("job_version").notNull(),
    tenantId: text("tenant_id"),
    payload: text("payload").notNull(),
    cronExpression: text("cron_expression").notNull(),
    timezone: text("timezone").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    overlapPolicy: text("overlap_policy").notNull(),
    misfirePolicy: text("misfire_policy").notNull(),
    nextRunAt: timestamptz("next_run_at"),
    lastRunAt: timestamptz("last_run_at"),
    lastStatus: text("last_status"),
    lastError: text("last_error"),
    leaseOwner: text("lease_owner"),
    leaseExpiresAt: timestamptz("lease_expires_at"),
    claimToken: text("claim_token"),
    paused: boolean("paused").notNull().default(false),
    effectiveFrom: timestamptz("effective_from"),
    effectiveUntil: timestamptz("effective_until"),
    remainingOccurrences: integer("remaining_occurrences"),
    calendarExclusionKey: text("calendar_exclusion_key"),
    owner: text("owner"),
    description: text("description"),
    failureCount: integer("failure_count").notNull().default(0),
    authority: text("authority"),
    quarantinedAt: timestamptz("quarantined_at"),
    quarantineReason: text("quarantine_reason"),
  }, (t) => [index(`${names.schedules}_due_idx`).on(t.enabled, t.nextRunAt)])

  const idempotencyReceipts = table(names.idempotencyReceipts, {
    id: text("id").notNull(),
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
    finalizerClaimExpiresAt: timestamptz("finalizer_claim_expires_at"),
    createdAt: timestamptz("created_at").notNull().default(sql`now()`),
    completedAt: timestamptz("completed_at"),
  }, (t) => [
    primaryKey({ name: `${names.idempotencyReceipts}_pkey`, columns: [t.scope, t.key] }),
    unique(`${names.idempotencyReceipts}_id_uq`).on(t.id),
    index(`${names.idempotencyReceipts}_completed_idx`).on(t.completedAt).where(sql.raw("status = 'completed'")),
    index(`${names.idempotencyReceipts}_abandoned_idx`).on(t.createdAt).where(sql.raw("status = 'in-progress'")),
    index(`${names.idempotencyReceipts}_finalizer_idx`).on(t.finalizerClaimExpiresAt).where(sql.raw("status = 'business-committed' AND pending_invalidations IS NOT NULL")),
  ])

  const auditRecords = table(names.auditRecords, {
    id: text("id").primaryKey(),
    createdAt: timestamptz("created_at").notNull(),
    tenantId: text("tenant_id"),
    action: text("action").notNull(),
    resourceType: text("resource_type").notNull(),
    resourceId: text("resource_id").notNull(),
    actorId: text("actor_id").notNull(),
    actorType: text("actor_type").notNull(),
    oldValue: text("old_value"),
    newValue: text("new_value"),
    metadata: text("metadata"),
    // Tamper-evident chain (0015, opt-in): all null on a record written without protection. See docs/spec/audit-chain.md.
    seal: text("seal"),
    sealKid: text("seal_kid"),
    fieldDigests: text("field_digests"),
    erased: text("erased"),
    chainScope: text("chain_scope"),
    chainSeq: bigintNumber("chain_seq"),
    chainPrev: text("chain_prev"),
    chainMac: text("chain_mac"),
    chainKid: text("chain_kid"),
    reason: text("reason"),
  }, (t) => [
    index(`${names.auditRecords}_created_idx`).on(t.createdAt),
    uniqueIndex(`${names.auditRecords}_chain_uq`).on(t.chainScope, t.chainSeq),
    index(`${names.auditRecords}_pending_idx`).on(t.createdAt, t.id).where(sql.raw("seal IS NOT NULL AND chain_seq IS NULL")),
  ])

  const auditChainMarkers = table(names.auditChainMarkers, {
    scope: text("scope").notNull(),
    throughSeq: bigintNumber("through_seq").notNull(),
    throughMac: text("through_mac").notNull(),
    at: bigintNumber("at_ms").notNull(),
    kid: text("kid").notNull(),
    mac: text("mac").notNull(),
  }, (t) => [primaryKey({ name: `${names.auditChainMarkers}_pkey`, columns: [t.scope, t.throughSeq] })])

  // One row per chain, taken by writers that link in their transaction and by the chainer (0023, opt-in).
  const auditChainHeads = table(names.auditChainHeads, {
    scope: text("scope").primaryKey(),
    seq: bigintNumber("seq").notNull(),
    mac: text("mac").notNull(),
  })

  const outboxEvents = table(names.outboxEvents, {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id"),
    idempotencyScope: text("idempotency_scope").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    eventFingerprint: text("event_fingerprint").notNull(),
    eventType: text("event_type").notNull(),
    eventVersion: integer("event_version").notNull(),
    aggregateType: text("aggregate_type").notNull(),
    aggregateId: text("aggregate_id").notNull(),
    payload: jsonb("payload").notNull(),
    provenance: jsonb("provenance"),
    // Sealed outbox rows (0023, opt-in): null on a row written without a sealer.
    seal: text("seal"),
    sealKid: text("seal_kid"),
    occurredAt: timestamptz("occurred_at").notNull(),
    createdAt: timestamptz("created_at").notNull().default(sql`now()`),
  }, (t) => [
    unique(`${names.outboxEvents}_scope_key_uq`).on(t.idempotencyScope, t.idempotencyKey),
    index(`${names.outboxEvents}_created_idx`).on(t.createdAt, t.id),
  ])

  const tagGenerations = table(names.tagGenerations, {
    tag: text("tag").primaryKey(),
    generation: integer("generation").notNull(),
  })

  const jobProgress = table(names.jobProgress, {
    jobId: text("job_id").primaryKey(),
    attempt: integer("attempt").notNull(),
    sequence: bigintNumber("sequence").notNull(),
    percent: doublePrecision("percent"),
    checkpoint: jsonb("checkpoint"),
    updatedAt: timestamptz("updated_at").notNull(),
  })

  // The delivery prune reads `state` and one time field of the JSON record; the index spells the expressions the prune spells.
  const recordTable = (name: string, timeField: "processedAt" | "publishedAt") => table(name, {
    recordKey: text("record_key").primaryKey(),
    record: jsonb("record").notNull(),
    revision: bigintNumber("revision").notNull().default(0),
  }, (t) => [
    index(`${name}_${timeField === "processedAt" ? "processed" : "published"}_idx`).on(sql`(record->>'state')`, sql.raw(`(record->>'${timeField}')`)),
    // Due discovery: oldest-due first among the not-yet-terminal states.
    index(`${name}_due_idx`).on(sql`(COALESCE(record->>'nextAttemptAt', ''))`, t.recordKey).where(sql.raw("record->>'state' = ANY (ARRAY['pending', 'retry_scheduled'])")),
  ])
  const inboxRecords = recordTable(names.inboxRecords, "processedAt")
  const outboxDeliveryRecords = recordTable(names.outboxDeliveryRecords, "publishedAt")

  const leaseRecords = table(names.leaseRecords, {
    resourceKey: text("resource_key").primaryKey(),
    lease: jsonb("lease"),
    revision: bigintNumber("revision").notNull().default(0),
  })

  const temporalHeads = table(names.temporalHeads, {
    scopeId: text("scope_id").notNull(),
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id").notNull(),
    revision: bigintNumber("revision").notNull(),
    occurredAt: timestamptz("occurred_at").notNull(),
    kind: text("kind").notNull(),
  }, (t) => [
    primaryKey({ name: `${names.temporalHeads}_pkey`, columns: [t.scopeId, t.entityType, t.entityId] }),
    check(`${names.temporalHeads}_revision_check`, sql.raw("revision > 0")),
    check(`${names.temporalHeads}_kind_check`, KINDS),
    check(`${names.temporalHeads}_check`, sql.raw("revision > 1 OR kind = 'created'")),
  ])

  const temporalRevisions = table(names.temporalRevisions, {
    scopeId: text("scope_id").notNull(),
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id").notNull(),
    revision: bigintNumber("revision").notNull(),
    occurredAt: timestamptz("occurred_at").notNull(),
    kind: text("kind").notNull(),
    state: jsonb("state"),
    entityVersion: bigintNumber("entity_version"),
    eventId: text("event_id"),
    auditId: text("audit_id"),
  }, (t) => [
    primaryKey({ name: `${names.temporalRevisions}_pkey`, columns: [t.scopeId, t.entityType, t.entityId, t.revision] }),
    index(`${names.temporalRevisions}_time_idx`).on(t.scopeId, t.entityType, t.entityId, t.occurredAt, t.revision),
    check(`${names.temporalRevisions}_revision_check`, sql.raw("revision > 0")),
    check(`${names.temporalRevisions}_kind_check`, KINDS),
    check(`${names.temporalRevisions}_check`, sql.raw("(kind = 'deleted' AND state IS NULL) OR (kind <> 'deleted' AND state IS NOT NULL)")),
  ])

  const temporalSnapshots = table(names.temporalSnapshots, {
    scopeId: text("scope_id").notNull(),
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id").notNull(),
    revision: bigintNumber("revision").notNull(),
    occurredAt: timestamptz("occurred_at").notNull(),
    state: jsonb("state"),
  }, (t) => [
    primaryKey({ name: `${names.temporalSnapshots}_pkey`, columns: [t.scopeId, t.entityType, t.entityId, t.revision] }),
    check(`${names.temporalSnapshots}_revision_check`, sql.raw("revision >= 0")),
    index(`${names.temporalSnapshots}_occurred_idx`).on(t.occurredAt),
  ])

  const quotaWindows = table(names.quotaWindows, {
    bucket: text("bucket").primaryKey(),
    scopeId: text("scope_id").notNull(),
    quotaKey: text("quota_key").notNull(),
    used: bigintNumber("used").notNull(),
    resetAtMs: bigintNumber("reset_at_ms").notNull(),
  }, (t) => [check(`${names.quotaWindows}_used_check`, sql.raw("used >= 0")), index(`${names.quotaWindows}_reset_idx`).on(t.resetAtMs)])

  const quotaReceipts = table(names.quotaReceipts, {
    receiptKey: text("receipt_key").primaryKey(),
    scopeId: text("scope_id").notNull(),
    bucket: text("bucket").notNull(),
    amount: bigintNumber("amount").notNull(),
    quotaLimit: bigintNumber("quota_limit").notNull(),
    used: bigintNumber("used").notNull(),
    resetAtMs: bigintNumber("reset_at_ms").notNull(),
    released: integer("released").notNull(),
  }, (t) => [index(`${names.quotaReceipts}_reset_idx`).on(t.resetAtMs)])

  const sequences = table(names.sequences, {
    scopeId: text("scope_id").notNull(),
    name: text("name").notNull(),
    period: text("period").notNull(),
    value: bigintNumber("value").notNull(),
  }, (t) => [
    primaryKey({ name: `${names.sequences}_pkey`, columns: [t.scopeId, t.name, t.period] }),
    check(`${names.sequences}_value_check`, sql.raw("value > 0")),
    index(`${names.sequences}_name_period_idx`).on(t.name, t.period),
  ])

  const serviceAccounts = table(names.serviceAccounts, {
    id: text("id").primaryKey(),
    scopeId: text("scope_id").notNull(),
    name: text("name").notNull(),
    status: text("status").notNull(),
    owner: text("owner").notNull(),
    attributes: jsonb("attributes").notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: timestamptz("created_at").notNull(),
    updatedAt: timestamptz("updated_at").notNull(),
    revision: integer("revision").notNull(),
  }, (t) => [
    check(`${names.serviceAccounts}_status_check`, sql.raw("status IN ('active','disabled')")),
    index(`${names.serviceAccounts}_scope_idx`).on(t.scopeId, t.id),
  ])

  const apiKeys = table(names.apiKeys, {
    id: text("id").primaryKey(),
    scopeId: text("scope_id").notNull(),
    accountId: text("account_id").notNull(),
    secretHash: text("secret_hash").notNull(),
    lastFour: text("last_four").notNull(),
    scopes: jsonb("scopes").notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: timestamptz("created_at").notNull(),
    expiresAt: timestamptz("expires_at"),
    revokedAt: timestamptz("revoked_at"),
    revokedBy: text("revoked_by"),
    lastUsedAt: timestamptz("last_used_at"),
    successorKeyId: text("successor_key_id"),
    revision: integer("revision").notNull(),
  }, (t) => [
    index(`${names.apiKeys}_account_idx`).on(t.scopeId, t.accountId, t.id),
    index(`${names.apiKeys}_expires_idx`).on(t.expiresAt),
    index(`${names.apiKeys}_revoked_idx`).on(t.revokedAt),
  ])

  const machineIdentityClaims = table(names.machineIdentityClaims, {
    id: text("id").primaryKey(),
    fingerprint: text("fingerprint").notNull(),
    targetId: text("target_id").notNull(),
  }, (t) => [index(`${names.machineIdentityClaims}_target_idx`).on(t.targetId)])

  const webhookEndpoints = table(names.webhookEndpoints, {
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

  const webhookDeliveries = table(names.webhookDeliveries, {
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

  const notifications = table(names.notifications, {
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

  const notificationPreferences = table(names.notificationPreferences, {
    scopeId: text("scope_id").notNull(),
    tenantId: text("tenant_id"),
    recipientId: text("recipient_id").notNull(),
    type: text("type").notNull(),
    channel: text("channel").notNull(),
    enabled: integer("enabled").notNull(),
    updatedAt: text("updated_at").notNull(),
  }, (t) => [primaryKey({ columns: [t.scopeId, t.recipientId, t.type, t.channel] })])

  const approvals = table(names.approvals, {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    operationKey: text("operation_key").notNull(),
    definitionVersion: integer("definition_version").notNull(),
    status: text("status").notNull(),
    revision: integer("revision").notNull(),
    payload: text("payload").notNull(),
    inputDigest: text("input_digest").notNull(),
    proposerId: text("proposer_id").notNull(),
    proposerAuthority: text("proposer_authority").notNull(),
    resourceType: text("resource_type").notNull(),
    resourceId: text("resource_id").notNull(),
    resourceVersion: text("resource_version").notNull(),
    requiredApprovals: integer("required_approvals").notNull(),
    createdAtMs: bigintNumber("created_at_ms").notNull(),
    expiresAtMs: bigintNumber("expires_at_ms").notNull(),
    closedAtMs: bigintNumber("closed_at_ms"),
  }, (t) => [
    index(`${names.approvals}_tenant_idx`).on(t.tenantId, t.createdAtMs),
    index(`${names.approvals}_status_idx`).on(t.tenantId, t.status, t.createdAtMs),
    index(`${names.approvals}_resource_idx`).on(t.tenantId, t.resourceType, t.resourceId, t.createdAtMs),
    index(`${names.approvals}_closed_idx`).on(t.status, t.closedAtMs),
    index(`${names.approvals}_expiry_idx`).on(t.status, t.expiresAtMs),
    check(`${names.approvals}_status_chk`, sql.raw("status IN ('pending','approved','rejected','withdrawn','applied') AND (closed_at_ms IS NULL) = (status IN ('pending','approved'))")),
    check(`${names.approvals}_required_chk`, sql.raw("required_approvals BETWEEN 1 AND 10")),
  ])

  const approvalDecisions = table(names.approvalDecisions, {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    approvalId: text("approval_id").notNull(),
    approverId: text("approver_id").notNull(),
    approver: text("approver").notNull(),
    decision: text("decision").notNull(),
    inputDigest: text("input_digest").notNull(),
    reason: text("reason"),
    decidedAtMs: bigintNumber("decided_at_ms").notNull(),
  }, (t) => [
    uniqueIndex(`${names.approvalDecisions}_approver_uq`).on(t.approvalId, t.approverId),
    check(`${names.approvalDecisions}_decision_chk`, sql.raw("decision IN ('approve','reject')")),
    foreignKey({ name: `${names.approvalDecisions}_approval_fkey`, columns: [t.approvalId], foreignColumns: [approvals.id] }).onDelete("cascade"),
  ])

  const schemaVersion = table(names.schemaVersion, {
    migrationId: text("migration_id").primaryKey(),
    appliedAt: timestamptz("applied_at").notNull().default(sql`now()`),
  })

  const governanceGate = table(names.governanceGate, { id: integer("id").primaryKey() })

  const governanceHolds = table(names.governanceHolds, {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    scopeId: text("scope_id").notNull(),
    kind: text("kind").notNull(),
    targetType: text("target_type"),
    targetId: text("target_id"),
    reason: text("reason").notNull(),
    placedBy: text("placed_by").notNull(),
    placedAt: timestamptz("placed_at").notNull(),
    releasedAt: timestamptz("released_at"),
    releasedBy: text("released_by"),
    releaseReason: text("release_reason"),
  }, (t) => [
    check(`${names.governanceHolds}_kind_check`, sql.raw("kind IN ('tenant','entity','resource','subject')")),
    index(`${names.governanceHolds}_active_idx`).on(t.tenantId, t.id).where(sql.raw("released_at IS NULL")),
    index(`${names.governanceHolds}_scope_idx`).on(t.scopeId).where(sql.raw("released_at IS NULL")),
  ])

  const governanceRequests = table(names.governanceRequests, {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    kind: text("kind").notNull(),
    subjectType: text("subject_type").notNull(),
    subjectId: text("subject_id").notNull(),
    state: text("state").notNull(),
    revision: integer("revision").notNull(),
    reason: text("reason").notNull(),
    requestedBy: text("requested_by").notNull(),
    progress: text("progress").notNull(),
    createdAt: timestamptz("created_at").notNull(),
    updatedAt: timestamptz("updated_at").notNull(),
    expiresAt: timestamptz("expires_at"),
  }, (t) => [index(`${names.governanceRequests}_subject_idx`).on(t.tenantId, t.subjectType, t.subjectId)])
  const governanceSubjectKeys = table(names.governanceSubjectKeys, {
    tenantId: text("tenant_id").notNull(),
    subjectType: text("subject_type").notNull(),
    subjectId: text("subject_id").notNull(),
    wrappedBy: text("wrapped_by"),
    wrapped: text("wrapped"),
  }, (t) => [primaryKey({ columns: [t.tenantId, t.subjectType, t.subjectId] })])

  return { workflows, workflowSignals, jobs, jobExecutions, jobProgress, schedules, idempotencyReceipts, auditRecords, auditChainMarkers, auditChainHeads, outboxEvents, tagGenerations, inboxRecords, outboxDeliveryRecords, leaseRecords, temporalHeads, temporalRevisions, temporalSnapshots, sequences, quotaWindows, quotaReceipts, serviceAccounts, apiKeys, machineIdentityClaims, webhookEndpoints, webhookDeliveries, notifications, notificationPreferences, approvals, approvalDecisions, schemaVersion, governanceHolds, governanceGate, governanceRequests, governanceSubjectKeys }
}

export type PgFrameworkSchema = ReturnType<typeof createPgFrameworkSchema>

const defaults: PgFrameworkSchema = createPgFrameworkSchema()
/** The framework tables under their default names in the `public` schema; `export * from "@xonava/adapters/drizzle-pg/schema"` in a drizzle-kit schema file picks them up. */
export const xonavaWorkflows: PgFrameworkSchema["workflows"] = defaults.workflows
export const xonavaWorkflowSignals: PgFrameworkSchema["workflowSignals"] = defaults.workflowSignals
export const xonavaJobs: PgFrameworkSchema["jobs"] = defaults.jobs
export const xonavaJobExecutions: PgFrameworkSchema["jobExecutions"] = defaults.jobExecutions
export const xonavaJobProgress: PgFrameworkSchema["jobProgress"] = defaults.jobProgress
export const xonavaSchedules: PgFrameworkSchema["schedules"] = defaults.schedules
export const xonavaIdempotencyReceipts: PgFrameworkSchema["idempotencyReceipts"] = defaults.idempotencyReceipts
export const xonavaAuditRecords: PgFrameworkSchema["auditRecords"] = defaults.auditRecords
export const xonavaAuditChainMarkers: PgFrameworkSchema["auditChainMarkers"] = defaults.auditChainMarkers
export const xonavaAuditChainHeads: PgFrameworkSchema["auditChainHeads"] = defaults.auditChainHeads
export const xonavaOutboxEvents: PgFrameworkSchema["outboxEvents"] = defaults.outboxEvents
export const xonavaTagGenerations: PgFrameworkSchema["tagGenerations"] = defaults.tagGenerations
export const xonavaInboxRecords: PgFrameworkSchema["inboxRecords"] = defaults.inboxRecords
export const xonavaOutboxDeliveryRecords: PgFrameworkSchema["outboxDeliveryRecords"] = defaults.outboxDeliveryRecords
export const xonavaLeaseRecords: PgFrameworkSchema["leaseRecords"] = defaults.leaseRecords
export const xonavaTemporalHeads: PgFrameworkSchema["temporalHeads"] = defaults.temporalHeads
export const xonavaTemporalRevisions: PgFrameworkSchema["temporalRevisions"] = defaults.temporalRevisions
export const xonavaTemporalSnapshots: PgFrameworkSchema["temporalSnapshots"] = defaults.temporalSnapshots
export const xonavaSequences: PgFrameworkSchema["sequences"] = defaults.sequences
export const xonavaQuotaWindows: PgFrameworkSchema["quotaWindows"] = defaults.quotaWindows
export const xonavaQuotaReceipts: PgFrameworkSchema["quotaReceipts"] = defaults.quotaReceipts
export const xonavaServiceAccounts: PgFrameworkSchema["serviceAccounts"] = defaults.serviceAccounts
export const xonavaApiKeys: PgFrameworkSchema["apiKeys"] = defaults.apiKeys
export const xonavaMachineIdentityClaims: PgFrameworkSchema["machineIdentityClaims"] = defaults.machineIdentityClaims
export const xonavaWebhookEndpoints: PgFrameworkSchema["webhookEndpoints"] = defaults.webhookEndpoints
export const xonavaWebhookDeliveries: PgFrameworkSchema["webhookDeliveries"] = defaults.webhookDeliveries
export const xonavaNotifications: PgFrameworkSchema["notifications"] = defaults.notifications
export const xonavaNotificationPreferences: PgFrameworkSchema["notificationPreferences"] = defaults.notificationPreferences
export const xonavaApprovals: PgFrameworkSchema["approvals"] = defaults.approvals
export const xonavaApprovalDecisions: PgFrameworkSchema["approvalDecisions"] = defaults.approvalDecisions
export const xonavaSchemaVersion: PgFrameworkSchema["schemaVersion"] = defaults.schemaVersion
export const xonavaGovernanceHolds: PgFrameworkSchema["governanceHolds"] = defaults.governanceHolds
export const xonavaGovernanceGate: PgFrameworkSchema["governanceGate"] = defaults.governanceGate
export const xonavaGovernanceRequests: PgFrameworkSchema["governanceRequests"] = defaults.governanceRequests
export const xonavaGovernanceSubjectKeys: PgFrameworkSchema["governanceSubjectKeys"] = defaults.governanceSubjectKeys
