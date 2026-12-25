import { sql } from "drizzle-orm"
import { bigint, binary, boolean, check, customType, datetime, double, foreignKey, index, int, json, mediumtext, mysqlSchema, mysqlTable, primaryKey, text, tinyint, unique, uniqueIndex, varchar } from "drizzle-orm/mysql-core"
import { FRAMEWORK_SCHEMA_VERSION_TABLE } from "../../drizzle-shared/frameworkSchema"
import { resolveMySqlTableNames, type MySqlTableOptions } from "../mysqlIdentifiers"

/**
 * The MySQL reference migrations (`migrations/mysql/`), as migration ids (file names without `.sql`), in order.
 * `0007_schema_version` creates `xonava_schema_version` and records every id up to itself.
 */
export const MYSQL_FRAMEWORK_MIGRATIONS: readonly string[] = Object.freeze(["0001_framework", "0002_workflow_signal_buffering", "0003_schedule_next_run_nullable", "0004_job_partition_head_index", "0005_job_scope_key", "0006_byte_exact_identifiers", "0007_schema_version", "0008_schedule_failure_count", "0009_workflow_signal_scope", "0010_durable_execution_authority", "0011_utc_timestamp_defaults", "0012_quarantine_and_retention", "0013_idempotency_scope_width", "0014_workflow_children", "0015_indexes_and_retention", "0016_dispatch_indexes", "0017_audit_chain", "0018_tenant_fairness", "0019_audit_reason", "0020_approvals", "0021_machine_identity", "0022_webhooks", "0023_data_governance", "0024_trace_context", "0025_audit_coverage", "0026_notifications", "0027_quotas"])

/**
 * Default physical names of the MySQL framework tables, as the reference migrations create them (the keys match the stores'
 * `tables` options). The reference migrations' sample `records` table is not part of the framework schema.
 */
export const MYSQL_FRAMEWORK_TABLES = Object.freeze({
  temporalHeads: "temporal_heads",
  temporalRevisions: "temporal_revisions",
  temporalSnapshots: "temporal_snapshots",
  sequences: "sequences",
  quotaWindows: "quota_windows",
  quotaReceipts: "quota_receipts",
  serviceAccounts: "service_accounts",
  apiKeys: "api_keys",
  machineIdentityClaims: "machine_identity_claims",
  audit: "audit",
  auditChainMarkers: "audit_chain_markers",
  auditChainHeads: "audit_chain_heads",
  outbox: "outbox",
  cacheGenerations: "cache_generations",
  idempotency: "idempotency",
  atomicRecords: "atomic_records",
  leases: "leases",
  workflows: "workflows",
  workflowSignals: "workflow_signals",
  jobs: "jobs",
  jobExecutions: "job_executions",
  jobProgress: "job_progress",
  schedules: "schedules",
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

export type MySqlFrameworkTableKey = keyof typeof MYSQL_FRAMEWORK_TABLES

/** `database` qualifies every table (default: the connection's database); `tables` renames tables, as the stores' options do. */
export type MySqlFrameworkSchemaOptions = MySqlTableOptions<MySqlFrameworkTableKey>

/** VARCHAR with an explicit character set and collation (drizzle's `varchar` has no collation option). */
const collatedVarchar = (charset: string, collation: string) => (name: string, length: number) => customType<{ data: string; driverData: string }>({ dataType: () => `varchar(${length}) CHARACTER SET ${charset} COLLATE ${collation}` })(name)
/** Byte-exact identifier column (0006): NO PAD binary collation. */
const id = collatedVarchar("utf8mb4", "utf8mb4_0900_bin")
/** Key-pattern identifiers (`[A-Za-z0-9._:-]`), already exact under ascii_bin. */
const ascii = collatedVarchar("ascii", "ascii_bin")
/** A SHA-256 as 64 hexadecimal characters. */
const asciiHash = customType<{ data: string; driverData: string }>({ dataType: () => "char(64) CHARACTER SET ascii COLLATE ascii_bin" })
const ms = (name: string) => datetime(name, { mode: "date", fsp: 3 })
const unsigned = (name: string) => bigint(name, { mode: "number", unsigned: true })
const bigintNumber = (name: string) => bigint(name, { mode: "number" })
const NOW = sql.raw("(UTC_TIMESTAMP(3))")
const SCOPE_HASH = sql.raw("UNHEX(SHA2(scope_id,256))")
const KINDS = sql.raw("kind IN ('created','updated','deleted','restored')")
/** Scope id up to 1024 characters; keys use `scope_hash`, its SHA-256 (0006). */
const scopeColumns = () => ({
  scopeId: id("scope_id", 1024).notNull(),
  entityType: ascii("entity_type", 256).notNull(),
  entityId: ascii("entity_id", 256).notNull(),
  revision: unsigned("revision").notNull(),
  occurredAt: ms("occurred_at").notNull(),
})

/**
 * Drizzle definitions of the MySQL framework tables, matching the reference migrations after `0008` column for column (names,
 * types, character sets and collations, nullability, defaults, generated columns, keys, indexes and checks). Include the tables in
 * your drizzle-kit schema to have drizzle-kit manage them. drizzle-kit creates a new database directly in its final shape; an
 * existing database must still be brought there with the reference migrations (MySQL `0002` and `0006` rebuild tables).
 */
export function createMySqlFrameworkSchema(options: MySqlFrameworkSchemaOptions = {}) {
  const { database, tables: names } = resolveMySqlTableNames(MYSQL_FRAMEWORK_TABLES, options)
  const table = database === undefined ? mysqlTable : mysqlSchema(database).table as unknown as typeof mysqlTable

  const temporalHeads = table(names.temporalHeads, {
    ...scopeColumns(),
    kind: ascii("kind", 16).notNull(),
    scopeHash: binary("scope_hash", { length: 32 }).generatedAlwaysAs(SCOPE_HASH, { mode: "stored" }).notNull(),
  }, (t) => [
    primaryKey({ columns: [t.scopeHash, t.entityType, t.entityId] }),
    check(`${names.temporalHeads}_chk_1`, sql.raw("revision > 0")),
    check(`${names.temporalHeads}_chk_2`, KINDS),
    check(`${names.temporalHeads}_chk_3`, sql.raw("revision > 1 OR kind = 'created'")),
  ])

  const temporalRevisions = table(names.temporalRevisions, {
    ...scopeColumns(),
    kind: ascii("kind", 16).notNull(),
    state: json("state"),
    entityVersion: unsigned("entity_version"),
    eventId: ascii("event_id", 256),
    auditId: ascii("audit_id", 256),
    scopeHash: binary("scope_hash", { length: 32 }).generatedAlwaysAs(SCOPE_HASH, { mode: "stored" }).notNull(),
  }, (t) => [
    primaryKey({ columns: [t.scopeHash, t.entityType, t.entityId, t.revision] }),
    index(`${names.temporalRevisions}_time_idx`).on(t.scopeHash, t.entityType, t.entityId, t.occurredAt, t.revision),
    check(`${names.temporalRevisions}_chk_1`, KINDS),
    check(`${names.temporalRevisions}_chk_2`, sql.raw("(kind = 'deleted' AND state IS NULL) OR (kind <> 'deleted' AND state IS NOT NULL)")),
  ])

  const temporalSnapshots = table(names.temporalSnapshots, {
    ...scopeColumns(),
    state: json("state"),
    scopeHash: binary("scope_hash", { length: 32 }).generatedAlwaysAs(SCOPE_HASH, { mode: "stored" }).notNull(),
  }, (t) => [primaryKey({ columns: [t.scopeHash, t.entityType, t.entityId, t.revision] }), index(`${names.temporalSnapshots}_occurred_idx`).on(t.occurredAt)])

  const quotaWindows = table(names.quotaWindows, {
    bucket: asciiHash("bucket").notNull(),
    scopeId: id("scope_id", 1024).notNull(),
    quotaKey: id("quota_key", 200).notNull(),
    used: bigintNumber("used").notNull(),
    resetAtMs: bigintNumber("reset_at_ms").notNull(),
  }, (t) => [primaryKey({ columns: [t.bucket] }), check(`${names.quotaWindows}_chk_1`, sql.raw("used >= 0")), index(`${names.quotaWindows}_reset_idx`).on(t.resetAtMs)])

  const quotaReceipts = table(names.quotaReceipts, {
    receiptKey: asciiHash("receipt_key").notNull(),
    scopeId: id("scope_id", 1024).notNull(),
    bucket: asciiHash("bucket").notNull(),
    amount: bigintNumber("amount").notNull(),
    quotaLimit: bigintNumber("quota_limit").notNull(),
    used: bigintNumber("used").notNull(),
    resetAtMs: bigintNumber("reset_at_ms").notNull(),
    released: int("released").notNull(),
  }, (t) => [primaryKey({ columns: [t.receiptKey] }), index(`${names.quotaReceipts}_reset_idx`).on(t.resetAtMs)])

  const sequences = table(names.sequences, {
    scopeId: id("scope_id", 1024).notNull(),
    name: ascii("name", 128).notNull(),
    period: ascii("period", 10).notNull(),
    value: unsigned("value").notNull(),
    scopeHash: binary("scope_hash", { length: 32 }).generatedAlwaysAs(SCOPE_HASH, { mode: "stored" }).notNull(),
  }, (t) => [
    primaryKey({ columns: [t.scopeHash, t.name, t.period] }),
    check(`${names.sequences}_chk_1`, sql.raw("value > 0")),
    index(`${names.sequences}_name_period_idx`).on(t.name, t.period),
  ])

  const governanceHolds = table(names.governanceHolds, {
    id: id("id", 64).notNull(),
    tenantId: id("tenant_id", 255).notNull(),
    scopeId: id("scope_id", 1024).notNull(),
    kind: id("kind", 16).notNull(),
    targetType: id("target_type", 255),
    targetId: id("target_id", 255),
    reason: text("reason").notNull(),
    placedBy: id("placed_by", 255).notNull(),
    placedAt: ms("placed_at").notNull(),
    releasedAt: ms("released_at"),
    releasedBy: id("released_by", 255),
    releaseReason: text("release_reason"),
  }, (t) => [
    primaryKey({ columns: [t.id] }),
    index(`${names.governanceHolds}_active_idx`).on(t.releasedAt, t.tenantId, t.id),
  ])
  const governanceGate = table(names.governanceGate, { id: int("id").notNull() }, (t) => [primaryKey({ columns: [t.id] })])

  const audit = table(names.audit, {
    id: id("id", 100).primaryKey(),
    createdAt: ms("created_at").notNull(),
    tenantId: id("tenant_id", 100),
    action: id("action", 100).notNull(),
    resourceType: id("resource_type", 100).notNull(),
    resourceId: id("resource_id", 100).notNull(),
    actorId: id("actor_id", 100).notNull(),
    actorType: id("actor_type", 50).notNull(),
    oldValue: json("old_value"),
    newValue: json("new_value"),
    metadata: json("metadata"),
    // Tamper-evident chain (0017, opt-in): all null on a record written without protection. See docs/spec/audit-chain.md.
    seal: id("seal", 64),
    sealKid: id("seal_kid", 64),
    fieldDigests: text("field_digests"),
    erased: text("erased"),
    chainScope: id("chain_scope", 110),
    chainSeq: bigintNumber("chain_seq"),
    chainPrev: id("chain_prev", 64),
    chainMac: id("chain_mac", 64),
    chainKid: id("chain_kid", 64),
    reason: text("reason"),
  }, (t) => [
    index(`${names.audit}_created_idx`).on(t.createdAt),
    uniqueIndex(`${names.audit}_chain_uq`).on(t.chainScope, t.chainSeq),
    index(`${names.audit}_pending_idx`).on(t.chainSeq, t.createdAt, t.id),
  ])

  const auditChainMarkers = table(names.auditChainMarkers, {
    scope: id("scope", 110).notNull(),
    throughSeq: bigintNumber("through_seq").notNull(),
    throughMac: id("through_mac", 64).notNull(),
    at: bigintNumber("at_ms").notNull(),
    kid: id("kid", 64).notNull(),
    mac: id("mac", 64).notNull(),
  }, (t) => [primaryKey({ columns: [t.scope, t.throughSeq] })])

  // One row per chain, taken by writers that link in their transaction and by the chainer (0025, opt-in).
  const auditChainHeads = table(names.auditChainHeads, {
    scope: id("scope", 110).primaryKey(),
    seq: bigintNumber("seq").notNull(),
    mac: id("mac", 64).notNull(),
  })

  const outbox = table(names.outbox, {
    id: id("id", 100).primaryKey(),
    tenantId: id("tenant_id", 100),
    idempotencyScope: id("idempotency_scope", 512).notNull(),
    idempotencyKey: id("idempotency_key", 255).notNull(),
    eventFingerprint: id("event_fingerprint", 128).notNull(),
    eventType: id("event_type", 100).notNull(),
    eventVersion: int("event_version").notNull(),
    aggregateType: id("aggregate_type", 100).notNull(),
    aggregateId: id("aggregate_id", 100).notNull(),
    payload: json("payload").notNull(),
    // Sealed outbox rows (0025, opt-in): null on a row written without a sealer. A sealed row keeps the provenance its seal covers.
    seal: id("seal", 70),
    sealKid: id("seal_kid", 64),
    sealedProvenance: json("sealed_provenance"),
    occurredAt: ms("occurred_at").notNull(),
    createdAt: ms("created_at").notNull().default(NOW),
  }, (t) => [
    unique(`${names.outbox}_scope_key_uq`).on(t.idempotencyScope, t.idempotencyKey),
    index(`${names.outbox}_created_idx`).on(t.createdAt, t.id),
  ])

  const cacheGenerations = table(names.cacheGenerations, {
    scope: id("scope", 256).primaryKey(),
    generation: bigintNumber("generation").notNull(),
  })

  const idempotency = table(names.idempotency, {
    id: id("id", 100).notNull(),
    scope: id("scope", 512).notNull(),
    key: id("key", 255).notNull(),
    fingerprint: id("fingerprint", 128).notNull(),
    token: id("token", 100).notNull(),
    status: id("status", 30).notNull(),
    result: json("result"),
    resourceEntity: id("resource_entity", 255),
    resourceId: id("resource_id", 255),
    resourceVersion: id("resource_version", 100),
    pendingInvalidations: json("pending_invalidations"),
    finalizerClaimOwner: id("finalizer_claim_owner", 100),
    finalizerClaimToken: id("finalizer_claim_token", 100),
    finalizerClaimExpiresAt: ms("finalizer_claim_expires_at"),
    createdAt: ms("created_at").notNull().default(NOW),
    completedAt: ms("completed_at"),
  }, (t) => [
    primaryKey({ columns: [t.scope, t.key] }),
    unique(`${names.idempotency}_id_uq`).on(t.id),
    index(`${names.idempotency}_completed_idx`).on(t.status, t.completedAt),
    index(`${names.idempotency}_abandoned_idx`).on(t.status, t.createdAt),
    index(`${names.idempotency}_finalizer_idx`).on(t.status, t.finalizerClaimExpiresAt),
  ])

  // The delivery prune reads these three virtual columns over the JSON record instead of evaluating JSON_EXTRACT per row.
  const recordField = (name: string, field: string) => id(name, 64).generatedAlwaysAs(sql.raw(`JSON_UNQUOTE(JSON_EXTRACT(record, '$.${field}'))`), { mode: "virtual" })
  const atomicRecords = table(names.atomicRecords, {
    recordKey: id("record_key", 512).primaryKey(),
    record: json("record"),
    revision: bigintNumber("revision").notNull().default(0),
    recordState: recordField("record_state", "state"),
    recordPublishedAt: recordField("record_published_at", "publishedAt"),
    recordProcessedAt: recordField("record_processed_at", "processedAt"),
    recordNextAttemptAt: id("record_next_attempt_at", 64).generatedAlwaysAs(sql.raw("COALESCE(JSON_UNQUOTE(JSON_EXTRACT(record, '$.nextAttemptAt')), '')"), { mode: "virtual" }),
  }, (t) => [
    index(`${names.atomicRecords}_due_idx`).on(t.recordState, t.recordNextAttemptAt, t.recordKey),
    index(`${names.atomicRecords}_published_idx`).on(t.recordState, t.recordPublishedAt),
    index(`${names.atomicRecords}_processed_idx`).on(t.recordState, t.recordProcessedAt),
  ])

  const leases = table(names.leases, {
    resourceKey: id("resource_key", 512).primaryKey(),
    lease: json("lease"),
    revision: bigintNumber("revision").notNull().default(0),
  })

  const workflows = table(names.workflows, {
    id: id("id", 100).primaryKey(),
    workflowType: id("workflow_type", 100).notNull(),
    workflowVersion: int("workflow_version").notNull(),
    executionScope: json("execution_scope").notNull(),
    status: id("status", 30).notNull(),
    currentStep: id("current_step", 100).notNull(),
    variables: json("variables").notNull(),
    stepAttempt: int("step_attempt").notNull().default(0),
    compensationStack: json("compensation_stack").notNull(),
    waitingSignal: id("waiting_signal", 100),
    wakeAt: ms("wake_at"),
    outcome: id("outcome", 30),
    failure: json("failure"),
    revision: bigintNumber("revision").notNull().default(0),
    leaseOwner: id("lease_owner", 100),
    claimToken: id("claim_token", 100),
    leaseExpiresAt: ms("lease_expires_at"),
    createdAt: ms("created_at").notNull().default(NOW),
    updatedAt: ms("updated_at").notNull().default(NOW),
    resumeSignalId: id("resume_signal_id", 100),
    traceContext: text("trace_context"),
    authority: mediumtext("authority"),
    parentId: id("parent_id", 100),
    childKey: id("child_key", 64),
    depth: int("depth").notNull().default(0),
    settlePendingAt: ms("settle_pending_at"),
    hasChildren: boolean("has_children").notNull().default(false),
    rootId: id("root_id", 100),
    treeSize: int("tree_size").notNull().default(0),
  }, (t) => [
    unique(`${names.workflows}_parent_key_uq`).on(t.parentId, t.childKey),
    index(`${names.workflows}_due_idx`).on(t.status, t.wakeAt, t.leaseExpiresAt, t.updatedAt),
    index(`${names.workflows}_status_id_idx`).on(t.status, t.id),
    index(`${names.workflows}_type_id_idx`).on(t.workflowType, t.id),
    index(`${names.workflows}_status_updated_idx`).on(t.status, t.updatedAt),
    index(`${names.workflows}_settle_idx`).on(t.settlePendingAt),
  ])

  const workflowSignals = table(names.workflowSignals, {
    id: id("id", 100).notNull(),
    instanceId: id("instance_id", 100).notNull(),
    name: id("name", 100).notNull(),
    payload: json("payload").notNull(),
    deliveredAt: ms("delivered_at").notNull().default(NOW),
    seq: bigintNumber("seq").notNull().autoincrement(),
    consumedAt: ms("consumed_at"),
    consumedRevision: bigintNumber("consumed_revision"),
    closedAt: ms("closed_at"),
    closedReason: id("closed_reason", 16),
  }, (t) => [
    unique(`${names.workflowSignals}_seq_uq`).on(t.seq),
    primaryKey({ columns: [t.instanceId, t.id] }),
    index(`${names.workflowSignals}_id_idx`).on(t.id),
    index(`${names.workflowSignals}_pending_idx`).on(t.instanceId, t.name, t.consumedAt, t.closedAt, t.seq),
    index(`${names.workflowSignals}_closed_idx`).on(t.closedAt),
    index(`${names.workflowSignals}_consumed_idx`).on(t.consumedAt),
  ])

  const jobs = table(names.jobs, {
    id: id("id", 100).primaryKey(),
    jobType: id("job_type", 100).notNull(),
    jobVersion: int("job_version").notNull(),
    tenantId: id("tenant_id", 100),
    scope: id("scope", 10).notNull(),
    scopeKey: id("scope_key", 100),
    payload: json("payload").notNull(),
    status: id("status", 30).notNull(),
    priority: int("priority").notNull().default(0),
    attempt: int("attempt").notNull().default(0),
    maxAttempts: int("max_attempts").notNull().default(3),
    runAt: ms("run_at").notNull(),
    nextAttemptAt: ms("next_attempt_at"),
    workerId: id("worker_id", 100),
    leaseExpiresAt: ms("lease_expires_at"),
    claimToken: id("claim_token", 100),
    idempotencyKey: id("idempotency_key", 255),
    idempotencyScope: id("idempotency_scope", 512).notNull(),
    fingerprint: id("fingerprint", 128).notNull(),
    correlationId: id("correlation_id", 100),
    lastError: text("last_error"),
    resultPayload: json("result_payload"),
    metadata: json("metadata"),
    partitionKey: id("partition_key", 255),
    traceContext: text("trace_context"),
    authority: mediumtext("authority"),
    createdAt: ms("created_at").notNull().default(NOW),
    startedAt: ms("started_at"),
    completedAt: ms("completed_at"),
    activePartition: id("active_partition", 255).generatedAlwaysAs(sql.raw("CASE WHEN status='running' THEN partition_key ELSE NULL END"), { mode: "stored" }),
    activePartitionTenant: id("active_partition_tenant", 100).generatedAlwaysAs(sql.raw("CASE WHEN status='running' AND partition_key IS NOT NULL THEN COALESCE(tenant_id,scope_key,'') ELSE NULL END"), { mode: "stored" }),
    claimable: tinyint("claimable").generatedAlwaysAs(sql.raw("status IN ('pending', 'retrying', 'running')"), { mode: "virtual" }),
  }, (t) => [
    index(`${names.jobs}_claim_idx`).on(t.claimable, t.priority, t.runAt, t.id),
    index(`${names.jobs}_tenant_claim_idx`).on(t.claimable, t.tenantId, t.priority, t.runAt, t.id),
    unique(`${names.jobs}_idempotency_uq`).on(t.idempotencyScope, t.idempotencyKey),
    unique(`${names.jobs}_active_partition_uq`).on(t.activePartition, t.scope, t.activePartitionTenant),
    index(`${names.jobs}_due_idx`).on(t.status, t.nextAttemptAt, t.priority),
    index(`${names.jobs}_waiting_idx`).on(t.status, sql`(COALESCE(next_attempt_at, run_at))`),
    index(`${names.jobs}_correlation_idx`).on(t.correlationId, t.runAt),
    index(`${names.jobs}_completed_idx`).on(t.status, t.completedAt),
    index(`${names.jobs}_list_idx`).on(t.scope, t.tenantId, t.id),
    index(`${names.jobs}_list_status_idx`).on(t.scope, t.tenantId, t.status, t.id),
    index(`${names.jobs}_partition_head_idx`).on(t.partitionKey, t.scope, t.tenantId, t.status),
  ])

  const jobExecutions = table(names.jobExecutions, {
    id: id("id", 100).primaryKey(),
    jobId: id("job_id", 100).notNull(),
    attempt: int("attempt").notNull(),
    workerId: id("worker_id", 100).notNull(),
    status: id("status", 30).notNull(),
    errorMessage: text("error_message"),
    startedAt: ms("started_at").notNull(),
    finishedAt: ms("finished_at").notNull(),
  }, (t) => [index(`${names.jobExecutions}_job_idx`).on(t.jobId)])

  const jobProgress = table(names.jobProgress, {
    jobId: id("job_id", 100).primaryKey(),
    attempt: int("attempt").notNull(),
    sequence: bigintNumber("sequence").notNull(),
    percent: double("percent"),
    checkpoint: json("checkpoint"),
    updatedAt: ms("updated_at").notNull(),
  })

  const schedules = table(names.schedules, {
    id: id("id", 100).primaryKey(),
    scope: id("scope", 10).notNull(),
    scopeKey: id("scope_key", 100),
    jobType: id("job_type", 100).notNull(),
    jobVersion: int("job_version").notNull(),
    tenantId: id("tenant_id", 100),
    payload: json("payload").notNull(),
    cronExpression: varchar("cron_expression", { length: 100 }).notNull(),
    timezone: id("timezone", 100).notNull(),
    enabled: boolean("enabled").notNull().default(true),
    overlapPolicy: id("overlap_policy", 20).notNull(),
    misfirePolicy: id("misfire_policy", 20).notNull(),
    nextRunAt: ms("next_run_at"),
    lastRunAt: ms("last_run_at"),
    lastStatus: id("last_status", 30),
    lastError: text("last_error"),
    workerId: id("worker_id", 100),
    leaseExpiresAt: ms("lease_expires_at"),
    claimToken: id("claim_token", 100),
    paused: boolean("paused").notNull().default(false),
    effectiveFrom: ms("effective_from"),
    effectiveUntil: ms("effective_until"),
    remainingOccurrences: int("remaining_occurrences"),
    calendarExclusionKey: id("calendar_exclusion_key", 100),
    owner: id("owner", 100),
    description: varchar("description", { length: 255 }),
    failureCount: int("failure_count").notNull().default(0),
    authority: mediumtext("authority"),
    quarantinedAt: ms("quarantined_at"),
    quarantineReason: id("quarantine_reason", 32),
  }, (t) => [index(`${names.schedules}_due_idx`).on(t.enabled, t.nextRunAt)])

  const serviceAccounts = table(names.serviceAccounts, {
    id: id("id", 64).notNull(),
    scopeId: id("scope_id", 512).notNull(),
    name: id("name", 200).notNull(),
    status: id("status", 16).notNull(),
    owner: id("owner", 200).notNull(),
    attributes: json("attributes").notNull(),
    createdBy: id("created_by", 512).notNull(),
    createdAt: ms("created_at").notNull(),
    updatedAt: ms("updated_at").notNull(),
    revision: int("revision").notNull(),
  }, (t) => [
    primaryKey({ columns: [t.id] }),
    index(`${names.serviceAccounts}_scope_idx`).on(t.scopeId, t.id),
    check(`${names.serviceAccounts}_status_check`, sql.raw("status IN ('active','disabled')")),
  ])

  const apiKeys = table(names.apiKeys, {
    id: id("id", 64).notNull(),
    scopeId: id("scope_id", 512).notNull(),
    accountId: id("account_id", 64).notNull(),
    secretHash: id("secret_hash", 64).notNull(),
    lastFour: id("last_four", 4).notNull(),
    scopes: json("scopes").notNull(),
    createdBy: id("created_by", 512).notNull(),
    createdAt: ms("created_at").notNull(),
    expiresAt: ms("expires_at"),
    revokedAt: ms("revoked_at"),
    revokedBy: id("revoked_by", 512),
    lastUsedAt: ms("last_used_at"),
    successorKeyId: id("successor_key_id", 64),
    revision: int("revision").notNull(),
  }, (t) => [
    primaryKey({ columns: [t.id] }),
    index(`${names.apiKeys}_account_idx`).on(t.scopeId, t.accountId, t.id),
    index(`${names.apiKeys}_expires_idx`).on(t.expiresAt),
    index(`${names.apiKeys}_revoked_idx`).on(t.revokedAt),
  ])

  const machineIdentityClaims = table(names.machineIdentityClaims, {
    id: id("id", 64).notNull(),
    fingerprint: id("fingerprint", 64).notNull(),
    targetId: id("target_id", 64).notNull(),
  }, (t) => [primaryKey({ columns: [t.id] }), index(`${names.machineIdentityClaims}_target_idx`).on(t.targetId)])

  const webhookEndpoints = table(names.webhookEndpoints, {
    id: id("id", 255).primaryKey(),
    tenantId: id("tenant_id", 255).notNull(),
    url: text("url").notNull(),
    description: text("description").notNull(),
    eventTypes: text("event_types").notNull(),
    status: id("status", 255).notNull(),
    statusReason: text("status_reason"),
    secrets: text("secrets").notNull(),
    consecutiveFailures: int("consecutive_failures").notNull().default(0),
    version: int("version").notNull(),
    createdAt: id("created_at", 255).notNull(),
    updatedAt: id("updated_at", 255).notNull(),
  }, (t) => [index(`${names.webhookEndpoints}_tenant_idx`).on(t.tenantId, t.id)])

  const webhookDeliveries = table(names.webhookDeliveries, {
    id: id("id", 255).primaryKey(),
    tenantId: id("tenant_id", 255).notNull(),
    endpointId: id("endpoint_id", 255).notNull(),
    eventId: id("event_id", 255).notNull(),
    eventType: id("event_type", 255).notNull(),
    body: mediumtext("body").notNull(),
    status: id("status", 255).notNull(),
    attempts: int("attempts").notNull(),
    generation: int("generation").notNull(),
    history: text("history").notNull(),
    createdAt: id("created_at", 255).notNull(),
    updatedAt: id("updated_at", 255).notNull(),
  }, (t) => [
    uniqueIndex(`${names.webhookDeliveries}_event_uq`).on(t.endpointId, t.eventId),
    index(`${names.webhookDeliveries}_endpoint_idx`).on(t.tenantId, t.endpointId, t.id),
    index(`${names.webhookDeliveries}_prune_idx`).on(t.status, t.updatedAt),
  ])

  const notifications = table(names.notifications, {
    id: id("id", 64).primaryKey(),
    scopeId: ascii("scope_id", 512).notNull(),
    tenantId: id("tenant_id", 255),
    recipientId: id("recipient_id", 255).notNull(),
    type: id("type", 100).notNull(),
    payloadVersion: int("payload_version").notNull(),
    payload: text("payload").notNull(),
    subjectType: id("subject_type", 128),
    subjectId: id("subject_id", 255),
    dedupeKey: id("dedupe_key", 255).notNull(),
    folder: id("folder", 16).notNull(),
    unread: int("unread").notNull(),
    createdAt: id("created_at", 32).notNull(),
    readAt: id("read_at", 32),
    expiresAt: id("expires_at", 32).notNull(),
  }, (t) => [
    uniqueIndex(`${names.notifications}_dedupe_uq`).on(t.scopeId, t.recipientId, t.type, t.dedupeKey),
    index(`${names.notifications}_folder_idx`).on(t.scopeId, t.recipientId, t.folder, t.id),
    index(`${names.notifications}_unread_idx`).on(t.scopeId, t.recipientId, t.folder, t.unread, t.id),
    index(`${names.notifications}_expiry_idx`).on(t.expiresAt),
  ])

  const notificationPreferences = table(names.notificationPreferences, {
    scopeId: ascii("scope_id", 512).notNull(),
    tenantId: id("tenant_id", 255),
    recipientId: id("recipient_id", 255).notNull(),
    type: id("type", 100).notNull(),
    channel: id("channel", 50).notNull(),
    enabled: int("enabled").notNull(),
    updatedAt: id("updated_at", 32).notNull(),
  }, (t) => [primaryKey({ columns: [t.scopeId, t.recipientId, t.type, t.channel] })])

  const approvals = table(names.approvals, {
    id: id("id", 100).primaryKey(),
    tenantId: id("tenant_id", 100).notNull(),
    operationKey: id("operation_key", 255).notNull(),
    definitionVersion: int("definition_version").notNull(),
    status: id("status", 16).notNull(),
    revision: int("revision").notNull(),
    payload: mediumtext("payload").notNull(),
    inputDigest: id("input_digest", 100).notNull(),
    proposerId: id("proposer_id", 255).notNull(),
    proposerAuthority: text("proposer_authority").notNull(),
    resourceType: id("resource_type", 128).notNull(),
    resourceId: id("resource_id", 255).notNull(),
    resourceVersion: text("resource_version").notNull(),
    requiredApprovals: int("required_approvals").notNull(),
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
    id: id("id", 100).primaryKey(),
    tenantId: id("tenant_id", 100).notNull(),
    approvalId: id("approval_id", 100).notNull(),
    approverId: id("approver_id", 255).notNull(),
    approver: text("approver").notNull(),
    decision: id("decision", 8).notNull(),
    inputDigest: id("input_digest", 100).notNull(),
    reason: text("reason"),
    decidedAtMs: bigintNumber("decided_at_ms").notNull(),
  }, (t) => [
    uniqueIndex(`${names.approvalDecisions}_approver_uq`).on(t.approvalId, t.approverId),
    check(`${names.approvalDecisions}_decision_chk`, sql.raw("decision IN ('approve','reject')")),
    foreignKey({ name: `${names.approvalDecisions}_approval_fk`, columns: [t.approvalId], foreignColumns: [approvals.id] }).onDelete("cascade"),
  ])

  const schemaVersion = table(names.schemaVersion, {
    migrationId: id("migration_id", 100).primaryKey(),
    appliedAt: ms("applied_at").notNull().default(NOW),
  })

  const governanceRequests = table(names.governanceRequests, {
    id: id("id", 64).notNull(),
    tenantId: id("tenant_id", 255).notNull(),
    kind: id("kind", 16).notNull(),
    subjectType: id("subject_type", 255).notNull(),
    subjectId: id("subject_id", 255).notNull(),
    state: id("state", 16).notNull(),
    revision: int("revision").notNull(),
    reason: text("reason").notNull(),
    requestedBy: id("requested_by", 255).notNull(),
    progress: mediumtext("progress").notNull(),
    createdAt: ms("created_at").notNull(),
    updatedAt: ms("updated_at").notNull(),
    expiresAt: ms("expires_at"),
  }, (t) => [primaryKey({ columns: [t.id] }), index("governance_requests_subject_idx").on(t.tenantId, t.subjectType, t.subjectId)])
  const governanceSubjectKeys = table(names.governanceSubjectKeys, {
    tenantId: id("tenant_id", 255).notNull(),
    subjectType: id("subject_type", 191).notNull(),
    subjectId: id("subject_id", 255).notNull(),
    wrappedBy: id("wrapped_by", 255),
    wrapped: text("wrapped"),
  }, (t) => [primaryKey({ columns: [t.tenantId, t.subjectType, t.subjectId] })])

  return { temporalHeads, temporalRevisions, temporalSnapshots, sequences, quotaWindows, quotaReceipts, serviceAccounts, apiKeys, machineIdentityClaims, audit, auditChainMarkers, auditChainHeads, outbox, cacheGenerations, idempotency, atomicRecords, leases, workflows, workflowSignals, jobs, jobExecutions, jobProgress, schedules, webhookEndpoints, webhookDeliveries, notifications, notificationPreferences, approvals, approvalDecisions, schemaVersion, governanceHolds, governanceGate, governanceRequests, governanceSubjectKeys }
}

export type MySqlFrameworkSchema = ReturnType<typeof createMySqlFrameworkSchema>

const defaults: MySqlFrameworkSchema = createMySqlFrameworkSchema()
/** The framework tables under their default names; `export * from "@xonava/adapters/drizzle-mysql/schema"` in a drizzle-kit schema file picks them up. */
export const xonavaTemporalHeads: MySqlFrameworkSchema["temporalHeads"] = defaults.temporalHeads
export const xonavaTemporalRevisions: MySqlFrameworkSchema["temporalRevisions"] = defaults.temporalRevisions
export const xonavaTemporalSnapshots: MySqlFrameworkSchema["temporalSnapshots"] = defaults.temporalSnapshots
export const xonavaSequences: MySqlFrameworkSchema["sequences"] = defaults.sequences
export const xonavaQuotaWindows: MySqlFrameworkSchema["quotaWindows"] = defaults.quotaWindows
export const xonavaQuotaReceipts: MySqlFrameworkSchema["quotaReceipts"] = defaults.quotaReceipts
export const xonavaServiceAccounts: MySqlFrameworkSchema["serviceAccounts"] = defaults.serviceAccounts
export const xonavaApiKeys: MySqlFrameworkSchema["apiKeys"] = defaults.apiKeys
export const xonavaMachineIdentityClaims: MySqlFrameworkSchema["machineIdentityClaims"] = defaults.machineIdentityClaims
export const xonavaAudit: MySqlFrameworkSchema["audit"] = defaults.audit
export const xonavaAuditChainMarkers: MySqlFrameworkSchema["auditChainMarkers"] = defaults.auditChainMarkers
export const xonavaAuditChainHeads: MySqlFrameworkSchema["auditChainHeads"] = defaults.auditChainHeads
export const xonavaOutbox: MySqlFrameworkSchema["outbox"] = defaults.outbox
export const xonavaCacheGenerations: MySqlFrameworkSchema["cacheGenerations"] = defaults.cacheGenerations
export const xonavaIdempotency: MySqlFrameworkSchema["idempotency"] = defaults.idempotency
export const xonavaAtomicRecords: MySqlFrameworkSchema["atomicRecords"] = defaults.atomicRecords
export const xonavaLeases: MySqlFrameworkSchema["leases"] = defaults.leases
export const xonavaWorkflows: MySqlFrameworkSchema["workflows"] = defaults.workflows
export const xonavaWorkflowSignals: MySqlFrameworkSchema["workflowSignals"] = defaults.workflowSignals
export const xonavaJobs: MySqlFrameworkSchema["jobs"] = defaults.jobs
export const xonavaJobExecutions: MySqlFrameworkSchema["jobExecutions"] = defaults.jobExecutions
export const xonavaJobProgress: MySqlFrameworkSchema["jobProgress"] = defaults.jobProgress
export const xonavaSchedules: MySqlFrameworkSchema["schedules"] = defaults.schedules
export const xonavaWebhookEndpoints: MySqlFrameworkSchema["webhookEndpoints"] = defaults.webhookEndpoints
export const xonavaWebhookDeliveries: MySqlFrameworkSchema["webhookDeliveries"] = defaults.webhookDeliveries
export const xonavaNotifications: MySqlFrameworkSchema["notifications"] = defaults.notifications
export const xonavaNotificationPreferences: MySqlFrameworkSchema["notificationPreferences"] = defaults.notificationPreferences
export const xonavaApprovals: MySqlFrameworkSchema["approvals"] = defaults.approvals
export const xonavaApprovalDecisions: MySqlFrameworkSchema["approvalDecisions"] = defaults.approvalDecisions
export const xonavaSchemaVersion: MySqlFrameworkSchema["schemaVersion"] = defaults.schemaVersion
export const xonavaGovernanceHolds: MySqlFrameworkSchema["governanceHolds"] = defaults.governanceHolds
export const xonavaGovernanceGate: MySqlFrameworkSchema["governanceGate"] = defaults.governanceGate
export const xonavaGovernanceRequests: MySqlFrameworkSchema["governanceRequests"] = defaults.governanceRequests
export const xonavaGovernanceSubjectKeys: MySqlFrameworkSchema["governanceSubjectKeys"] = defaults.governanceSubjectKeys
