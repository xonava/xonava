import pg from "pg"
import { afterAll, beforeAll } from "vitest"
import { getTableColumns } from "drizzle-orm"
import { drizzle } from "drizzle-orm/node-postgres"
import { integer, pgSchema, text } from "drizzle-orm/pg-core"
import type { InboxKey, InboxRecord, OutboxDeliveryKey, OutboxDeliveryRecord } from "@xonava/core/events"
import { DrizzlePgQuotaStore, createDrizzlePgNotificationStore, createDrizzlePgWebhookStore,
  DrizzleEntityRegistry, registerPgApprovalEntities, PgAtomicRecordBackend, DrizzlePgWorkflowStore, createDrizzleJobStore, createDrizzlePersistenceProvider, createDrizzlePgAuditRetention, createDrizzlePgInboxStore,
  createDrizzlePgOutboxStore, createDrizzlePgOutboxTableRetention, createDrizzleScheduleStore, createPgFullTextSearchPort, createPgSession, pgCursorSortIndexSql, pgFullTextIndexSql, pgPrefixSearchIndexSql,
} from "@xonava/adapters/drizzle-pg"
import { DrizzleAuditSink, createDrizzlePgAuditChain } from "@xonava/adapters/drizzle-pg"
import { createAuditSealer } from "@xonava/core/events"
import type { InteractiveTransactionProvider } from "@xonava/core/persistence"
import { createDrizzleAuditSinkFactory } from "@xonava/adapters/drizzle-pg"
import { auditKeyring } from "../integration/shared/auditChain.js"
import { createPgFrameworkSchema } from "@xonava/adapters/drizzle-pg/schema"
import { fullScansOf, isBounded, readPgPlan } from "@xonava/adapters/cli"
import { applyShippedPgMigrations } from "../integration/pg/frameworkMigrations.js"
import { pgCertificationUrl } from "../integration/pg/database.js"
import { recordPgPool } from "./recorders.js"
import { seedFairnessRows, seedScheduledRows, seedScaleTables } from "./seedAll.js"
import { SCALE_ASSIGNED, SCALE_LINK, SEED_SCALE_LINKS, scaleAssignedDescriptor, scaleLinkDescriptor } from "./membership.js"
import { buildScenarios, scaleAuditRecord, scaleItemDescriptor, scaleSizes } from "./scenarios.js"
import { scaleEncryption, scaleSealedDescriptor, SCALE_SEALED, seedSealedRows } from "./sealed.js"
import { machineIdentityScenarios, seedApiKeys } from "./machineIdentity.js"
import { registerMachineIdentityEntities } from "@xonava/adapters/drizzle-pg"
import { defineScaleSuite, type PlanVerdict, type ScaleStatement } from "./scaleSuite.js"
import type { SeedDialect } from "./seed.js"

const SCHEMA = "scale_it"
const sizes = scaleSizes()
const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 6 })
const planner = new pg.Pool({ connectionString: pgCertificationUrl(), max: 2 })
const statements: ScaleStatement[] = []
recordPgPool(pool, statements)

const items = pgSchema(SCHEMA).table("scale_items", { id: text("id").primaryKey(), grp: text("grp").notNull(), seq: integer("seq").notNull(), name: text("name").notNull() })
const docs = pgSchema(SCHEMA).table("scale_docs", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), title: text("title").notNull(), body: text("body").notNull() })
const docsEntity = { definition: { name: "doc" }, table: docs, columnMap: { id: docs.id, tenantId: docs.tenantId, title: docs.title, body: docs.body } }
const itemsEntity = { entity: scaleItemDescriptor, definition: { name: "scaleItem", pagination: { strategy: "cursor", uniqueFields: ["id"] } }, table: items, columnMap: { id: items.id, grp: items.grp, seq: items.seq, name: items.name } }
const sealed = pgSchema(SCHEMA).table("scale_sealed", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), secret: text("secret").notNull(), secretIndex: text("secret_index") })
const sealedEntity = { definition: scaleSealedDescriptor, table: sealed, columnMap: { id: sealed.id, tenantId: sealed.tenantId, secret: sealed.secret, secretIndex: sealed.secretIndex } }
const schema = createPgFrameworkSchema({ schema: SCHEMA })
const { jobs, jobExecutions: executions, schedules } = schema
const fillers: Record<string, string> = { "character varying": "'x'::text", text: "'x'::text", integer: "0", bigint: "0", smallint: "0", "double precision": "0", boolean: "true", "timestamp with time zone": "now()", jsonb: "'{}'::jsonb", json: "'{}'::json" }

const dialect: SeedDialect = {
  run: async (sql) => { await planner.query(sql) },
  requiredColumns: async (table) => (await planner.query(
    "SELECT column_name AS name, data_type AS type FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND is_nullable = 'NO' AND column_default IS NULL AND is_generated = 'NEVER' AND is_identity = 'NO'",
    table.split("."),
  )).rows,
  filler: (type) => fillers[type] ?? "'x'::text",
  series: (n) => `FROM generate_series(1, ${n}) AS g(i)`,
  ts: (secs) => `(now() + (${secs}) * interval '1 second')`,
  iso: (secs) => `to_char((now() + (${secs}) * interval '1 second') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
  cat: (...parts) => `(${parts.map((part) => `(${part})::text`).join(" || ")})`,
  pad: (expr, width) => `lpad((${expr})::text, ${width}, '0')`,
  json: (expr) => `(${expr})::jsonb`,
}

async function explain(statement: ScaleStatement): Promise<PlanVerdict> {
  const result = await planner.query({ text: `EXPLAIN (FORMAT JSON) ${statement.sql}`, values: [...statement.params] })
  const plan = readPgPlan(result.rows)
  return { fullScans: fullScansOf(plan.accesses, { tables: big, bounded: isBounded(statement.sql) }).map((access) => access.label), plan: plan.text }
}
const links = pgSchema(SCHEMA).table("scale_links", { id: text("id").notNull(), rowId: text("row_id").notNull(), memberId: text("member_id").notNull() })
const big = new Set(["approval_proposals", "scale_links", "jobs", "schedules", "workflows", "audit_records", "outbox_events", "inbox_records", "outbox_delivery_records", "api_keys", "scale_items", "scale_docs", "scale_sealed"])

const assigned = new DrizzleEntityRegistry().register(scaleAssignedDescriptor, items, itemsEntity.columnMap).register(scaleLinkDescriptor, links, { id: links.id, rowId: links.rowId, memberId: links.memberId })
const machine = new DrizzleEntityRegistry()
registerMachineIdentityEntities(machine, schema)
const providerOf = () => createDrizzlePersistenceProvider({ db: drizzle(pool) as never, fieldEncryption: scaleEncryption, registry: { get: (name: string) => name.startsWith("xonava") ? machine.get(name) : name === SCALE_ASSIGNED || name === SCALE_LINK ? assigned.get(name) : name === scaleItemDescriptor.name ? itemsEntity : name === SCALE_SEALED ? sealedEntity : undefined } as never })
const session = createPgSession(drizzle(pool) as never)
const jobConfig = { jobsTable: jobs, executionsTable: executions, executionHistory: "required", columnMap: { jobs: getTableColumns(jobs) as never, executions: getTableColumns(executions) as never } } as const
const outboxRecords = new PgAtomicRecordBackend<OutboxDeliveryKey, OutboxDeliveryRecord>({ pool, table: `${SCHEMA}.outbox_delivery_records`, encodeKey: (key) => `${key.scopeId}:${key.messageId}` })
const outbox = createDrizzlePgOutboxStore(outboxRecords)
const inbox = createDrizzlePgInboxStore(new PgAtomicRecordBackend<InboxKey, InboxRecord>({ pool, table: `${SCHEMA}.inbox_records`, encodeKey: (key) => `${key.scopeId}:${key.consumerKey}:${key.messageId}` }))
const jobStore = createDrizzleJobStore(session, jobConfig)
const chainKeyring = auditKeyring({ k1: "audit-key-one-0000000000000000000000" }, "k1")
const chainHandle = createDrizzlePgAuditChain({ db: drizzle(pool), table: schema.auditRecords, markers: schema.auditChainMarkers, keyring: chainKeyring })

let fairnessSeeded: Promise<void> | undefined
let scheduledSeeded: Promise<void> | undefined

beforeAll(async () => {
  await planner.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA}`)
  await applyShippedPgMigrations(pool, SCHEMA)
  await planner.query(`CREATE TABLE ${SCHEMA}.scale_items (id text PRIMARY KEY, grp text NOT NULL, seq int NOT NULL, name text NOT NULL); CREATE TABLE ${SCHEMA}.scale_docs (id text PRIMARY KEY, tenant_id text NOT NULL, title text NOT NULL, body text NOT NULL); CREATE TABLE ${SCHEMA}.scale_sealed (id text PRIMARY KEY, tenant_id text NOT NULL, secret text NOT NULL, secret_index text); CREATE INDEX scale_sealed_index_idx ON ${SCHEMA}.scale_sealed (tenant_id, secret_index); CREATE INDEX scale_sealed_tenant_idx ON ${SCHEMA}.scale_sealed (tenant_id, id)`)
  // The indexes a deployment adds for its list routes, and the ones the framework generates from the entity.
  await planner.query(`CREATE INDEX scale_items_grp_seq_idx ON ${SCHEMA}.scale_items (grp, seq, id); CREATE INDEX scale_items_seq_idx ON ${SCHEMA}.scale_items (seq, id); CREATE UNIQUE INDEX scale_items_name_uq ON ${SCHEMA}.scale_items (name)`)
  for (const statement of [...pgCursorSortIndexSql(itemsEntity as never, { schema: SCHEMA }), ...pgPrefixSearchIndexSql(itemsEntity as never, { fields: ["name"], schema: SCHEMA } as never), ...pgFullTextIndexSql(docsEntity, { fields: ["title", "body"], schema: SCHEMA } as never)]) await planner.query(statement)
  await seedScaleTables(dialect, { jobs: `${SCHEMA}.jobs`, schedules: `${SCHEMA}.schedules`, workflows: `${SCHEMA}.workflows`, workflowUpdatedAt: "updated_at", audit: `${SCHEMA}.audit_records`, outboxEvents: `${SCHEMA}.outbox_events`, items: `${SCHEMA}.scale_items`, sealed: `${SCHEMA}.scale_sealed`, docs: `${SCHEMA}.scale_docs`, outboxRecords: `${SCHEMA}.outbox_delivery_records`, inboxRecords: `${SCHEMA}.inbox_records`, webhookDeliveries: `${SCHEMA}.webhook_deliveries`, notifications: `${SCHEMA}.framework_notifications`, quotaWindows: `${SCHEMA}.quota_windows`, quotaReceipts: `${SCHEMA}.quota_receipts`, approvals: `${SCHEMA}.approval_proposals` }, sizes)
  await planner.query(`CREATE TABLE ${SCHEMA}.scale_links (id text NOT NULL, row_id text NOT NULL, member_id text NOT NULL, PRIMARY KEY (row_id, member_id)); CREATE INDEX scale_links_member_idx ON ${SCHEMA}.scale_links (member_id, row_id)`)
  for (const statement of SEED_SCALE_LINKS) await planner.query(statement.replace("{links}", `${SCHEMA}.scale_links`).replace("{items}", `${SCHEMA}.scale_items`))
  await planner.query(`ANALYZE ${SCHEMA}.scale_links`)
  await seedApiKeys(dialect, `${SCHEMA}.api_keys`, sizes.jobs)
  await seedSealedRows(providerOf())
  await planner.query(`ANALYZE`)
})
afterAll(async () => { if (!process.env.SCALE_KEEP) await planner.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end(); await planner.end() })

const scenarios = [...machineIdentityScenarios(providerOf as never), ...buildScenarios({
  provider: providerOf,
  approvals: () => createDrizzlePersistenceProvider({ db: drizzle(pool) as never, registry: registerPgApprovalEntities(new DrizzleEntityRegistry(), schema) }),
  jobs: jobStore as never,
  schedules: createDrizzleScheduleStore(session, { schedulesTable: schedules, columnMap: { schedules: getTableColumns(schedules) as never } }) as never,
  workflows: new DrizzlePgWorkflowStore(pool, { schema: SCHEMA }) as never,
  outbox: outbox as never,
  inbox: inbox as never,
  auditRetention: createDrizzlePgAuditRetention(drizzle(pool) as never, schema.auditRecords),
  auditChain: {
    seal: async (count) => { for (let i = 0; i < count; i += 1) await new DrizzleAuditSink(drizzle(pool) as never, schema.auditRecords, createAuditSealer(chainKeyring)).write(scaleAuditRecord(i)) },
    link: () => chainHandle.link(),
    inline: async (count) => {
      const inline = { keyring: chainKeyring, markers: schema.auditChainMarkers, heads: schema.auditChainHeads }
      const provider = createDrizzlePersistenceProvider({ db: drizzle(pool) as never, registry: { get: () => undefined } as never, auditTable: schema.auditRecords, auditSealer: createAuditSealer(chainKeyring), auditInline: inline } as never) as unknown as InteractiveTransactionProvider
      const factory = createDrizzleAuditSinkFactory(schema.auditRecords, createAuditSealer(chainKeyring), inline)
      await provider.runInTransaction(async (scoped) => { for (const record of Array.from({ length: count }, (_, i) => ({ ...scaleAuditRecord(1000 + i), link: "transaction" as const }))) await factory.create(scoped).write(record) })
    },
    prune: (request) => createDrizzlePgAuditRetention(drizzle(pool) as never, schema.auditRecords, { keyring: chainKeyring, markers: schema.auditChainMarkers }).prune(request as never),
  },
  outboxTableRetention: createDrizzlePgOutboxTableRetention(drizzle(pool) as never, schema.outboxEvents, { delivery: outbox as never }),
  seedFairness: () => (fairnessSeeded ??= (async () => { await seedFairnessRows(dialect, `${SCHEMA}.jobs`); await planner.query(`ANALYZE`) })()),
  seedScheduled: () => (scheduledSeeded ??= (async () => { await seedScheduledRows(dialect, `${SCHEMA}.jobs`); await planner.query(`ANALYZE`) })()),
  webhooks: createDrizzlePgWebhookStore(drizzle(pool) as never, schema),
  notifications: createDrizzlePgNotificationStore(drizzle(pool) as never, schema),
  quota: new DrizzlePgQuotaStore(pool, SCHEMA),
  fullText: createPgFullTextSearchPort(drizzle(pool) as never, docsEntity as never, { portKey: "docs", fields: ["title", "body"], tenantField: "tenantId" }),
})]
defineScaleSuite({ label: "pg", recorded: () => statements, clear: () => { statements.length = 0 }, explain }, scenarios, sizes.jobs)
