import { sql } from "drizzle-orm"
import { bigint, check, doublePrecision, foreignKey, index, integer, jsonb, pgSchema, pgTable, primaryKey, text, timestamp, unique } from "drizzle-orm/pg-core"
import { FRAMEWORK_SCHEMA_VERSION_TABLE, frameworkIdentifier, resolveFrameworkTableNames } from "../../drizzle-shared/frameworkSchema"

/**
 * The PostgreSQL reference migrations (`migrations/postgres/`), as migration ids (file names without `.sql`), in order.
 * `0006_schema_version` creates `xonava_schema_version` and records every id up to itself.
 */
export const PG_FRAMEWORK_MIGRATIONS: readonly string[] = Object.freeze(["0001_framework", "0002_workflow_signal_buffering", "0003_job_partition_head_index", "0004_lease_records", "0005_job_scope_key", "0006_schema_version", "0007_schedule_failure_count", "0008_workflow_signal_scope", "0009_durable_execution_authority"])

/**
 * Default physical names of the framework tables the PostgreSQL stores read and write with their own SQL, as the reference
 * migrations create them. The jobs, job execution, schedule, idempotency, outbox and audit tables are not here: those stores take
 * your own Drizzle tables. The reference migrations' fixture-only tables (`records`, `idempotency`, `outbox`, `audit`,
 * `cache_generations`, `leases`, `finalizers`, `ev1_business_effects`, `j1_jobs`) are not part of the framework schema.
 */
export const PG_FRAMEWORK_TABLES = Object.freeze({
  workflows: "workflows",
  workflowSignals: "workflow_signals",
  jobProgress: "job_progress",
  inboxRecords: "inbox_records",
  outboxDeliveryRecords: "outbox_delivery_records",
  leaseRecords: "lease_records",
  temporalHeads: "temporal_heads",
  temporalRevisions: "temporal_revisions",
  temporalSnapshots: "temporal_snapshots",
  sequences: "sequences",
  schemaVersion: FRAMEWORK_SCHEMA_VERSION_TABLE,
})

export type PgFrameworkTableKey = keyof typeof PG_FRAMEWORK_TABLES

export interface PgFrameworkSchemaOptions {
  /** PostgreSQL schema holding the tables (default `public`, the stores' default; the reference migration files use `framework_test`). */
  readonly schema?: string
  /**
   * Per-table physical name overrides. Rename only tables whose store lets you configure the name (the lease and atomic record
   * backends take a table name); the workflow, temporal, sequence and job progress stores use the default names.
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
    authority: text("authority"),
  }, (t) => [index(`${names.workflows}_due_idx`).on(t.status, t.wakeAt, t.leaseExpiresAt, t.updatedAt)])

  const workflowSignals = table(names.workflowSignals, {
    id: text("id").notNull(),
    instanceId: text("instance_id").notNull(),
    name: text("name").notNull(),
    payload: jsonb("payload").notNull(),
    deliveredAt: timestamptz("delivered_at").notNull().default(sql`clock_timestamp()`),
    seq: bigintNumber("seq").notNull().generatedAlwaysAsIdentity(),
    consumedAt: timestamptz("consumed_at"),
    consumedRevision: bigintNumber("consumed_revision"),
  }, (t) => [
    foreignKey({ name: `${names.workflowSignals}_instance_id_fkey`, columns: [t.instanceId], foreignColumns: [workflows.id] }).onDelete("cascade"),
    unique(`${names.workflowSignals}_seq_uq`).on(t.seq),
    primaryKey({ name: `${names.workflowSignals}_pkey`, columns: [t.instanceId, t.id] }),
    index(`${names.workflowSignals}_id_idx`).on(t.id),
    index(`${names.workflowSignals}_pending_idx`).on(t.instanceId, t.name, t.seq).where(sql.raw("consumed_at IS NULL")),
  ])

  const jobProgress = table(names.jobProgress, {
    jobId: text("job_id").primaryKey(),
    attempt: integer("attempt").notNull(),
    sequence: bigintNumber("sequence").notNull(),
    percent: doublePrecision("percent"),
    checkpoint: jsonb("checkpoint"),
    updatedAt: timestamptz("updated_at").notNull(),
  })

  const recordTable = (name: string) => table(name, {
    recordKey: text("record_key").primaryKey(),
    record: jsonb("record").notNull(),
    revision: bigintNumber("revision").notNull().default(0),
  })
  const inboxRecords = recordTable(names.inboxRecords)
  const outboxDeliveryRecords = recordTable(names.outboxDeliveryRecords)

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
  ])

  const sequences = table(names.sequences, {
    scopeId: text("scope_id").notNull(),
    name: text("name").notNull(),
    period: text("period").notNull(),
    value: bigintNumber("value").notNull(),
  }, (t) => [
    primaryKey({ name: `${names.sequences}_pkey`, columns: [t.scopeId, t.name, t.period] }),
    check(`${names.sequences}_value_check`, sql.raw("value > 0")),
  ])

  const schemaVersion = table(names.schemaVersion, {
    migrationId: text("migration_id").primaryKey(),
    appliedAt: timestamptz("applied_at").notNull().default(sql`now()`),
  })

  return { workflows, workflowSignals, jobProgress, inboxRecords, outboxDeliveryRecords, leaseRecords, temporalHeads, temporalRevisions, temporalSnapshots, sequences, schemaVersion }
}

export type PgFrameworkSchema = ReturnType<typeof createPgFrameworkSchema>

const defaults: PgFrameworkSchema = createPgFrameworkSchema()
/** The framework tables under their default names in the `public` schema; `export * from "@xonava/adapters/drizzle-pg/schema"` in a drizzle-kit schema file picks them up. */
export const xonavaWorkflows: PgFrameworkSchema["workflows"] = defaults.workflows
export const xonavaWorkflowSignals: PgFrameworkSchema["workflowSignals"] = defaults.workflowSignals
export const xonavaJobProgress: PgFrameworkSchema["jobProgress"] = defaults.jobProgress
export const xonavaInboxRecords: PgFrameworkSchema["inboxRecords"] = defaults.inboxRecords
export const xonavaOutboxDeliveryRecords: PgFrameworkSchema["outboxDeliveryRecords"] = defaults.outboxDeliveryRecords
export const xonavaLeaseRecords: PgFrameworkSchema["leaseRecords"] = defaults.leaseRecords
export const xonavaTemporalHeads: PgFrameworkSchema["temporalHeads"] = defaults.temporalHeads
export const xonavaTemporalRevisions: PgFrameworkSchema["temporalRevisions"] = defaults.temporalRevisions
export const xonavaTemporalSnapshots: PgFrameworkSchema["temporalSnapshots"] = defaults.temporalSnapshots
export const xonavaSequences: PgFrameworkSchema["sequences"] = defaults.sequences
export const xonavaSchemaVersion: PgFrameworkSchema["schemaVersion"] = defaults.schemaVersion
