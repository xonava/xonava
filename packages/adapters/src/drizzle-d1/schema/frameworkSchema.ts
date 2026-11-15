import { sql } from "drizzle-orm"
import { check, foreignKey, index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core"
import { FRAMEWORK_SCHEMA_VERSION_TABLE, resolveFrameworkTableNames } from "../../drizzle-shared/frameworkSchema"

/**
 * The D1 reference migrations (`migrations/d1/`), as migration ids (file names without `.sql`), in order.
 * `0006_schema_version` creates `xonava_schema_version` and records every id up to itself.
 */
export const D1_FRAMEWORK_MIGRATIONS: readonly string[] = Object.freeze(["0001_framework", "0002_workflow_signal_buffering", "0003_job_partition_head_index", "0004_lease_records", "0005_job_scope_key", "0006_schema_version", "0007_schedule_failure_count", "0008_workflow_signal_scope", "0009_durable_execution_authority"])

/**
 * Default physical names of the framework tables the D1 stores read and write with their own SQL, as the reference migrations
 * create them. The jobs, job execution, schedule, idempotency, outbox and audit tables are not here: those stores take your own
 * Drizzle tables. The reference migrations' fixture-only tables (`framework_records`, `framework_idempotency`, `framework_outbox`,
 * `framework_audit`, `framework_cache_generations`, `framework_leases`, `framework_finalizers`, `framework_ev1_business_effects`)
 * are not part of the framework schema. `framework_j1_jobs` is: the D1 job progress store fences its writes on it.
 */
export const D1_FRAMEWORK_TABLES = Object.freeze({
  workflows: "framework_workflows",
  workflowSignals: "framework_workflow_signals",
  jobFences: "framework_j1_jobs",
  jobProgress: "framework_job_progress",
  inboxRecords: "framework_inbox_records",
  outboxDeliveryRecords: "framework_outbox_delivery_records",
  leaseRecords: "framework_lease_records",
  temporalHeads: "framework_temporal_heads",
  temporalRevisions: "framework_temporal_revisions",
  temporalSnapshots: "framework_temporal_snapshots",
  sequences: "framework_sequences",
  schemaVersion: FRAMEWORK_SCHEMA_VERSION_TABLE,
})

export type D1FrameworkTableKey = keyof typeof D1_FRAMEWORK_TABLES

export interface D1FrameworkSchemaOptions {
  /**
   * Per-table physical name overrides. Rename only tables whose store lets you configure the name (the lease and atomic record
   * backends take a table name); the workflow, temporal, sequence and job progress stores use the default names.
   */
  readonly tables?: Partial<Record<D1FrameworkTableKey, string>>
}

const number = (name: string) => integer(name, { mode: "number" })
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
    authority: text("authority"),
  }, (t) => [index(`${names.workflows}_due_idx`).on(t.status, t.wakeAtMs, t.leaseExpiresAtMs, t.updatedAtMs)])

  const workflowSignals = sqliteTable(names.workflowSignals, {
    id: text("id").notNull(),
    instanceId: text("instance_id").notNull(),
    name: text("name").notNull(),
    payload: text("payload").notNull(),
    deliveredAtMs: number("delivered_at_ms").notNull(),
    seq: number("seq"),
    consumedAtMs: number("consumed_at_ms"),
    consumedRevision: number("consumed_revision"),
  }, (t) => [
    foreignKey({ name: `${names.workflowSignals}_instance_id_fk`, columns: [t.instanceId], foreignColumns: [workflows.id] }).onDelete("cascade"),
    uniqueIndex(`${names.workflowSignals}_seq_uq`).on(t.seq),
    uniqueIndex(`${names.workflowSignals}_instance_signal_uq`).on(t.instanceId, t.id),
    index(`${names.workflowSignals}_id_idx`).on(t.id),
    index(`${names.workflowSignals}_pending_idx`).on(t.instanceId, t.name, t.seq).where(sql.raw("consumed_at_ms IS NULL")),
  ])

  const jobFences = sqliteTable(names.jobFences, {
    id: text("id").primaryKey(),
    workerId: text("worker_id").notNull(),
    claimToken: text("claim_token").notNull(),
    attempt: number("attempt").notNull(),
    leaseExpiresAtMs: number("lease_expires_at_ms").notNull(),
  })

  const jobProgress = sqliteTable(names.jobProgress, {
    jobId: text("job_id").primaryKey(),
    attempt: number("attempt").notNull(),
    sequence: number("sequence").notNull(),
    percent: real("percent"),
    checkpoint: text("checkpoint"),
    updatedAtMs: number("updated_at_ms").notNull(),
  }, (t) => [foreignKey({ name: `${names.jobProgress}_job_id_fk`, columns: [t.jobId], foreignColumns: [jobFences.id] }).onDelete("cascade")])

  const recordTable = (name: string) => sqliteTable(name, {
    recordKey: text("record_key").primaryKey(),
    record: text("record").notNull(),
    revision: number("revision").notNull().default(0),
  })
  const inboxRecords = recordTable(names.inboxRecords)
  const outboxDeliveryRecords = recordTable(names.outboxDeliveryRecords)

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
  ])

  const sequences = sqliteTable(names.sequences, {
    scopeId: text("scope_id").notNull(),
    name: text("name").notNull(),
    period: text("period").notNull(),
    value: number("value").notNull(),
  }, (t) => [
    primaryKey({ columns: [t.scopeId, t.name, t.period] }),
    check(`${names.sequences}_value_check`, sql.raw("value > 0")),
  ])

  const schemaVersion = sqliteTable(names.schemaVersion, {
    migrationId: text("migration_id").primaryKey(),
    appliedAtMs: number("applied_at_ms").notNull(),
  })

  return { workflows, workflowSignals, jobFences, jobProgress, inboxRecords, outboxDeliveryRecords, leaseRecords, temporalHeads, temporalRevisions, temporalSnapshots, sequences, schemaVersion }
}

export type D1FrameworkSchema = ReturnType<typeof createD1FrameworkSchema>

const defaults: D1FrameworkSchema = createD1FrameworkSchema()
/** The framework tables under their default names; `export * from "@xonava/adapters/drizzle-d1/schema"` in a drizzle-kit schema file picks them up. */
export const xonavaWorkflows: D1FrameworkSchema["workflows"] = defaults.workflows
export const xonavaWorkflowSignals: D1FrameworkSchema["workflowSignals"] = defaults.workflowSignals
export const xonavaJobFences: D1FrameworkSchema["jobFences"] = defaults.jobFences
export const xonavaJobProgress: D1FrameworkSchema["jobProgress"] = defaults.jobProgress
export const xonavaInboxRecords: D1FrameworkSchema["inboxRecords"] = defaults.inboxRecords
export const xonavaOutboxDeliveryRecords: D1FrameworkSchema["outboxDeliveryRecords"] = defaults.outboxDeliveryRecords
export const xonavaLeaseRecords: D1FrameworkSchema["leaseRecords"] = defaults.leaseRecords
export const xonavaTemporalHeads: D1FrameworkSchema["temporalHeads"] = defaults.temporalHeads
export const xonavaTemporalRevisions: D1FrameworkSchema["temporalRevisions"] = defaults.temporalRevisions
export const xonavaTemporalSnapshots: D1FrameworkSchema["temporalSnapshots"] = defaults.temporalSnapshots
export const xonavaSequences: D1FrameworkSchema["sequences"] = defaults.sequences
export const xonavaSchemaVersion: D1FrameworkSchema["schemaVersion"] = defaults.schemaVersion
