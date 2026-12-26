import { afterAll, beforeAll } from "vitest"
import { getTableColumns } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { InboxKey, InboxRecord, OutboxDeliveryKey, OutboxDeliveryRecord } from "@xonava/core/events"
import { DrizzleD1QuotaStore, createDrizzleD1NotificationStore, createDrizzleD1WebhookStore,
  D1AtomicRecordBackend, DrizzleD1InboxStore, DrizzleD1WorkflowStore, DrizzleEntityRegistry, createD1FullTextSearchPort, createDrizzleD1Adapter, createDrizzleD1AuditRetention,
  createDrizzleD1OutboxStore, createDrizzleD1OutboxTableRetention, createDrizzleJobStore, createDrizzlePersistenceProvider, createDrizzleScheduleStore, d1FullTextIndexSql, d1PrefixSearchIndexSql, registerD1ApprovalEntities
} from "@xonava/adapters/drizzle-d1"
import { DrizzleAuditSink, createDrizzleD1AuditChain } from "@xonava/adapters/drizzle-d1"
import { createAuditSealer } from "@xonava/core/events"
import { auditCommand, type SemanticAtomicBatchProvider } from "@xonava/core/persistence"
import { auditKeyring } from "../integration/shared/auditChain.js"
import { createD1FrameworkSchema, xonavaIdempotencyAssertions } from "@xonava/adapters/drizzle-d1/schema"
import { openShippedD1Database, type D1Fixture } from "../integration/d1/database.js"
import { recordD1 } from "./recorders.js"
import { seedFairnessRows, seedScheduledRows, seedScaleTables } from "./seedAll.js"
import { scaleEncryption, scaleSealedDescriptor, SCALE_SEALED, seedSealedRows } from "./sealed.js"
import { SCALE_ASSIGNED, SCALE_LINK, SEED_SCALE_LINKS, scaleAssignedDescriptor, scaleLinkDescriptor } from "./membership.js"
import { buildScenarios, scaleAuditRecord, scaleItemDescriptor, scaleSizes, type ScaleStores } from "./scenarios.js"
import { fullScansOf, isBounded, readSqlitePlan } from "@xonava/adapters/cli"
import { machineIdentityScenarios, seedApiKeys } from "./machineIdentity.js"
import { registerMachineIdentityEntities } from "@xonava/adapters/drizzle-d1"
import { defineScaleSuite, type PlanVerdict, type ScaleStatement } from "./scaleSuite.js"
import type { SeedDialect } from "./seed.js"

const sizes = scaleSizes()
const statements: ScaleStatement[] = []
const reads = { rows: 0 }
const links = sqliteTable("scale_links", { id: text("id").notNull(), rowId: text("row_id").notNull(), memberId: text("member_id").notNull() })
const big = new Set(["approval_proposals", "scale_links", "jobs", "schedules", "framework_workflows", "audit_records", "outbox_events", "framework_inbox_records", "framework_outbox_delivery_records", "api_keys", "scale_items", "scale_docs", "scale_sealed"])
const items = sqliteTable("scale_items", { id: text("id").primaryKey(), grp: text("grp").notNull(), seq: integer("seq").notNull(), name: text("name").notNull() })
const docs = sqliteTable("scale_docs", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), title: text("title").notNull(), body: text("body").notNull() })
const sealed = sqliteTable("scale_sealed", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), secret: text("secret").notNull(), secretIndex: text("secret_index") })
const docsEntity = { definition: { name: "doc" }, table: docs, columnMap: { id: docs.id, tenantId: docs.tenantId, title: docs.title, body: docs.body } }
const schema = createD1FrameworkSchema()
const { jobs, jobExecutions: executions, schedules } = schema
const now = "CAST(strftime('%s','now') AS INTEGER)"

let fixture: D1Fixture
let db: ReturnType<typeof recordD1<never>>
// The stores need the database opened in beforeAll; the scenarios only touch them when they run.
let built: ScaleStores
const stores = new Proxy({} as ScaleStores, { get: (_target, key) => built[key as keyof ScaleStores] })

const dialect = (): SeedDialect => ({
  run: async (sql) => { await fixture.db.prepare(sql).run() },
  requiredColumns: async (table) => (((await fixture.db.prepare(`PRAGMA table_xinfo(${table})`).all()).results ?? []) as { name: string; type: string; notnull: number; dflt_value: unknown; hidden: number }[])
    .filter((column) => column.notnull === 1 && column.dflt_value === null && column.hidden === 0).map((column) => ({ name: column.name, type: column.type })),
  filler: (type) => (type.toUpperCase() === "INTEGER" ? "0" : "'x'"),
  series: (n) => `FROM (WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < ${n}) SELECT i FROM s) AS g`,
  ts: (secs) => `((${now} + (${secs})) * 1000)`,
  iso: (secs) => `strftime('%Y-%m-%dT%H:%M:%fZ', ${now} + (${secs}), 'unixepoch')`,
  cat: (...parts) => `(${parts.map((part) => `(${part})`).join(" || ")})`,
  pad: (expr, width) => `substr('${"0".repeat(width)}' || (${expr}), -${width})`,
  json: (expr) => expr,
})

async function explain(statement: ScaleStatement, allowIndexWalk: boolean): Promise<PlanVerdict> {
  const result = await fixture.db.prepare(`EXPLAIN QUERY PLAN ${statement.sql}`).bind(...statement.params).all()
  const plan = readSqlitePlan(((result.results ?? []) as { detail: string }[]).map((row) => String(row.detail)))
  return { fullScans: fullScansOf(plan.accesses, { tables: big, bounded: isBounded(statement.sql), allowIndexWalk }).map((access) => access.label), plan: plan.text }
}

let fairnessSeeded: Promise<void> | undefined
let scheduledSeeded: Promise<void> | undefined

beforeAll(async () => {
  fixture = await openShippedD1Database()
  db = recordD1(fixture.db as never, statements, reads) as never
  const exec = (sql: string) => fixture.db.exec(sql)
  await exec("CREATE TABLE scale_items (id TEXT PRIMARY KEY, grp TEXT NOT NULL, seq INTEGER NOT NULL, name TEXT NOT NULL)")
  await exec("CREATE TABLE scale_docs (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL)")
  await exec("CREATE TABLE scale_sealed (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, secret TEXT NOT NULL, secret_index TEXT)")
  await exec("CREATE INDEX scale_sealed_index_idx ON scale_sealed (tenant_id, secret_index)")
  await exec("CREATE INDEX scale_sealed_tenant_idx ON scale_sealed (tenant_id, id)")
  await exec("CREATE INDEX scale_items_grp_seq_idx ON scale_items (grp, seq, id)")
  await exec("CREATE INDEX scale_items_seq_idx ON scale_items (seq, id)")
  await exec("CREATE UNIQUE INDEX scale_items_name_uq ON scale_items (name)")
  const itemsEntity = { definition: { name: "scaleItem" }, table: items, columnMap: { id: items.id, grp: items.grp, seq: items.seq, name: items.name } }
  for (const statement of [...d1PrefixSearchIndexSql(itemsEntity as never, { fields: ["name"] }), ...d1FullTextIndexSql(docsEntity as never, { fields: ["title", "body"] })]) await fixture.db.prepare(statement).run()
  await seedScaleTables(dialect(), { jobs: "jobs", schedules: "schedules", workflows: "framework_workflows", workflowUpdatedAt: "updated_at_ms", audit: "audit_records", outboxEvents: "outbox_events", items: "scale_items", sealed: "scale_sealed", webhookDeliveries: "webhook_deliveries", notifications: "framework_notifications", quotaWindows: "framework_quota_windows", quotaReceipts: "framework_quota_receipts", approvals: "approval_proposals", docs: "scale_docs", outboxRecords: "framework_outbox_delivery_records", inboxRecords: "framework_inbox_records" }, sizes)
  await exec("CREATE TABLE scale_links (id TEXT NOT NULL, row_id TEXT NOT NULL, member_id TEXT NOT NULL, PRIMARY KEY (row_id, member_id))")
  await exec("CREATE INDEX scale_links_member_idx ON scale_links (member_id, row_id)")
  for (const statement of SEED_SCALE_LINKS) await exec(statement.replace("{links}", "scale_links").replace("{items}", "scale_items"))
  await seedSealedRows(createDrizzlePersistenceProvider({ db: drizzle(fixture.db as never), registry: new DrizzleEntityRegistry().register(scaleSealedDescriptor, sealed, { id: sealed.id, tenantId: sealed.tenantId, secret: sealed.secret, secretIndex: sealed.secretIndex }), fieldEncryption: scaleEncryption } as never))
  await seedApiKeys(dialect(), "api_keys", sizes.jobs)
  await exec("ANALYZE")

  const adapter = createDrizzleD1Adapter(drizzle(db as never) as never)
  const session = adapter.repository
  const chainKeyring = auditKeyring({ k1: "audit-key-one-0000000000000000000000" }, "k1")
  const chainHandle = createDrizzleD1AuditChain({ db: drizzle(db as never), table: schema.auditRecords, markers: schema.auditChainMarkers, keyring: chainKeyring })
  const registry = new DrizzleEntityRegistry().register(scaleItemDescriptor, items, { id: items.id, grp: items.grp, seq: items.seq, name: items.name })
    .register(scaleAssignedDescriptor, items, { id: items.id, grp: items.grp, seq: items.seq, name: items.name })
    .register(scaleLinkDescriptor, links, { id: links.id, rowId: links.rowId, memberId: links.memberId })
    .register(scaleSealedDescriptor, sealed, { id: sealed.id, tenantId: sealed.tenantId, secret: sealed.secret, secretIndex: sealed.secretIndex })
  registerMachineIdentityEntities(registry, schema)
  const outbox = createDrizzleD1OutboxStore(new D1AtomicRecordBackend<OutboxDeliveryKey, OutboxDeliveryRecord>({ database: db as never, table: "framework_outbox_delivery_records", encodeKey: (key) => `${key.scopeId}:${key.messageId}` }))
  built = {
    approvals: () => createDrizzlePersistenceProvider({ db: drizzle(db as never), registry: registerD1ApprovalEntities(new DrizzleEntityRegistry(), schema), mutationAssertionTable: xonavaIdempotencyAssertions } as never),
    provider: () => createDrizzlePersistenceProvider({ db: drizzle(db as never), registry, fieldEncryption: scaleEncryption, mutationAssertionTable: xonavaIdempotencyAssertions } as never),
    jobs: createDrizzleJobStore(session, { jobsTable: jobs, executionsTable: executions, executionHistory: "required", columnMap: { jobs: getTableColumns(jobs) as never, executions: getTableColumns(executions) as never } }) as never,
    schedules: createDrizzleScheduleStore(session, { schedulesTable: schedules, columnMap: { schedules: getTableColumns(schedules) as never } }) as never,
    workflows: new DrizzleD1WorkflowStore(db as never) as never,
    outbox: outbox as never,
    inbox: new DrizzleD1InboxStore(new D1AtomicRecordBackend<InboxKey, InboxRecord>({ database: db as never, table: "framework_inbox_records", encodeKey: (key) => `${key.scopeId}:${key.consumerKey}:${key.messageId}` })) as never,
    auditRetention: createDrizzleD1AuditRetention(session, schema.auditRecords),
    auditChain: {
      seal: async (count) => { for (let i = 0; i < count; i += 1) await new DrizzleAuditSink(session, schema.auditRecords, undefined, createAuditSealer(chainKeyring)).write(scaleAuditRecord(i)) },
      link: () => chainHandle.link(),
      inline: async (count) => {
        const provider = createDrizzlePersistenceProvider({ db: drizzle(db as never), registry: new DrizzleEntityRegistry(), auditTable: schema.auditRecords, auditSealer: createAuditSealer(chainKeyring), auditInline: { keyring: chainKeyring, markers: schema.auditChainMarkers } } as never) as unknown as SemanticAtomicBatchProvider
        await provider.executeSemanticAtomicBatch(Array.from({ length: count }, (_, i) => ({ ...scaleAuditRecord(1000 + i), link: "transaction" as const })).map(auditCommand))
      },
      prune: (request) => createDrizzleD1AuditRetention(drizzle(db as never) as never, schema.auditRecords, { keyring: chainKeyring, markers: schema.auditChainMarkers }).prune(request as never),
    },
    outboxTableRetention: createDrizzleD1OutboxTableRetention(drizzle(db as never) as never, schema.outboxEvents, { delivery: outbox as never }),
    seedFairness: () => (fairnessSeeded ??= (async () => { await seedFairnessRows(dialect(), "jobs"); await fixture.db.exec("ANALYZE") })()),
    seedScheduled: () => (scheduledSeeded ??= (async () => { await seedScheduledRows(dialect(), "jobs"); await fixture.db.exec("ANALYZE") })()),
    webhooks: createDrizzleD1WebhookStore(drizzle(db as never) as never, schema),
    notifications: createDrizzleD1NotificationStore(drizzle(db as never) as never, schema),
    quota: new DrizzleD1QuotaStore(db as never),
    fullText: createD1FullTextSearchPort(drizzle(db as never) as never, docsEntity as never, { portKey: "docs", fields: ["title", "body"], tenantField: "tenantId" }),
  }
})
afterAll(async () => { await fixture?.close() })

defineScaleSuite({ label: "d1", recorded: () => statements, clear: () => { statements.length = 0; reads.rows = 0 }, explain, rowsRead: () => reads.rows }, [...machineIdentityScenarios((() => stores.provider()) as never), ...buildScenarios(stores)], sizes.jobs)
