import mysql from "mysql2/promise"
import { afterAll, beforeAll } from "vitest"
import { drizzle } from "drizzle-orm/mysql2"
import { int, mysqlTable, varchar } from "drizzle-orm/mysql-core"
import { DrizzleMySqlQuotaStore, createDrizzleMySqlNotificationStore, createDrizzleMySqlWebhookStore,
  DrizzleMySqlJobStore, DrizzleMySqlScheduleStore, DrizzleMySqlWorkflowStore, createDrizzleMySqlAuditRetention, createDrizzleMySqlOutboxTableRetention, DrizzleMySqlEntityRegistry, createDrizzleMySqlPersistenceProvider,
  createMySqlFullTextSearchPort, createMySqlInboxStore, createMySqlOutboxStore, mySqlFullTextIndexSql, mySqlPrefixSearchIndexSql, mysqlCursorSortIndexSql, registerMySqlApprovalEntities
} from "@xonava/adapters/drizzle-mysql"
import { DrizzleMySqlAuditSink, createDrizzleMySqlAuditChain } from "@xonava/adapters/drizzle-mysql"
import { createAuditSealer } from "@xonava/core/events"
import type { InteractiveTransactionProvider } from "@xonava/core/persistence"
import { createDrizzleMySqlAuditSinkFactory } from "@xonava/adapters/drizzle-mysql"
import { auditKeyring } from "../integration/shared/auditChain.js"
import { createMySqlFrameworkSchema } from "@xonava/adapters/drizzle-mysql/schema"
import { applyShippedMySqlMigrations } from "../integration/mysql/frameworkMigrations.js"
import { mysqlCertificationUrl, uniqueMySqlDatabase } from "../integration/mysql/database.js"
import { recordMySqlPool } from "./recorders.js"
import { seedFairnessRows, seedScheduledRows, seedScaleTables } from "./seedAll.js"
import { scaleEncryption, scaleSealedDescriptor, SCALE_SEALED, seedSealedRows } from "./sealed.js"
import { SCALE_ASSIGNED, SCALE_LINK, SEED_SCALE_LINKS, scaleAssignedDescriptor, scaleLinkDescriptor } from "./membership.js"
import { buildScenarios, scaleAuditRecord, scaleItemDescriptor, scaleSizes } from "./scenarios.js"
import { fullScansOf, isBounded, readMySqlPlan } from "@xonava/adapters/cli"
import { machineIdentityScenarios, seedApiKeys } from "./machineIdentity.js"
import { registerMachineIdentityEntities } from "@xonava/adapters/drizzle-mysql"
import { defineScaleSuite, type PlanVerdict, type ScaleStatement } from "./scaleSuite.js"
import type { SeedDialect } from "./seed.js"

const DATABASE = uniqueMySqlDatabase("scale")
const sizes = scaleSizes()
const databaseUrl = () => { const url = new URL(mysqlCertificationUrl()); url.pathname = `/${DATABASE}`; return url.toString() }
const admin = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 2 })
const pool = mysql.createPool({ uri: databaseUrl(), connectionLimit: 8, timezone: "Z" })
const planner = mysql.createPool({ uri: databaseUrl(), connectionLimit: 2, timezone: "Z" })
const statements: ScaleStatement[] = []
recordMySqlPool(pool, statements)

const items = mysqlTable("scale_items", { id: varchar("id", { length: 100 }).primaryKey(), grp: varchar("grp", { length: 100 }).notNull(), seq: int("seq").notNull(), name: varchar("name", { length: 255 }).notNull() })
const docs = mysqlTable("scale_docs", { id: varchar("id", { length: 100 }).primaryKey(), tenantId: varchar("tenant_id", { length: 100 }).notNull(), title: varchar("title", { length: 200 }).notNull(), body: varchar("body", { length: 400 }).notNull() })
const sealed = mysqlTable("scale_sealed", { id: varchar("id", { length: 100 }).primaryKey(), tenantId: varchar("tenant_id", { length: 100 }).notNull(), secret: varchar("secret", { length: 400 }).notNull(), secretIndex: varchar("secret_index", { length: 120 }) })
const sealedEntity = { definition: scaleSealedDescriptor, table: sealed, columnMap: { id: sealed.id, tenantId: sealed.tenantId, secret: sealed.secret, secretIndex: sealed.secretIndex } }
const docsEntity = { definition: { name: "doc" }, table: docs, columnMap: { id: docs.id, tenantId: docs.tenantId, title: docs.title, body: docs.body } }
const itemsEntity = { entity: scaleItemDescriptor, definition: { name: "scaleItem", pagination: { strategy: "cursor", uniqueFields: ["id"] } }, table: items, columnMap: { id: items.id, grp: items.grp, seq: items.seq, name: items.name } }
const schema = createMySqlFrameworkSchema()
const chainKeyring = auditKeyring({ k1: "audit-key-one-0000000000000000000000" }, "k1")
const chainHandle = createDrizzleMySqlAuditChain({ db: drizzle(pool), table: schema.audit, markers: schema.auditChainMarkers, keyring: chainKeyring })
const fillers: Record<string, string> = { varchar: "'x'", text: "'x'", mediumtext: "'x'", longtext: "'x'", int: "0", bigint: "0", smallint: "0", tinyint: "0", double: "0", datetime: "UTC_TIMESTAMP(3)", json: "CAST('{}' AS JSON)" }
const links = mysqlTable("scale_links", { id: varchar("id", { length: 100 }).notNull(), rowId: varchar("row_id", { length: 100 }).notNull(), memberId: varchar("member_id", { length: 100 }).notNull() })
const assigned = new DrizzleMySqlEntityRegistry().register(scaleAssignedDescriptor, items, itemsEntity.columnMap).register(scaleLinkDescriptor, links, { id: links.id, rowId: links.rowId, memberId: links.memberId })
const big = new Set(["approval_proposals", "scale_links", "jobs", "schedules", "workflows", "audit", "outbox", "atomic_records", "api_keys", "scale_items", "scale_docs", "scale_sealed"])

const dialect: SeedDialect = {
  run: async (sql) => {
    const connection = await planner.getConnection()
    try { await connection.query("SET SESSION cte_max_recursion_depth = 100000000"); await connection.query(sql) } finally { connection.release() }
  },
  requiredColumns: async (table) => ((await planner.query(
    "SELECT COLUMN_NAME AS name, DATA_TYPE AS type FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND IS_NULLABLE = 'NO' AND COLUMN_DEFAULT IS NULL AND EXTRA NOT LIKE '%GENERATED%' AND EXTRA NOT LIKE '%auto_increment%'",
    [table],
  ))[0] as { name: string; type: string }[]),
  filler: (type) => fillers[type] ?? "'x'",
  series: (n) => `FROM (WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < ${n}) SELECT i FROM s) AS g`,
  ts: (secs) => `(UTC_TIMESTAMP(3) + INTERVAL (${secs}) SECOND)`,
  iso: (secs) => { const at = `(UTC_TIMESTAMP(3) + INTERVAL (${secs}) SECOND)`; return `CONCAT(DATE_FORMAT(${at}, '%Y-%m-%dT%H:%i:%s'), '.', LPAD(FLOOR(MICROSECOND(${at}) / 1000), 3, '0'), 'Z')` },
  cat: (...parts) => `CONCAT(${parts.join(", ")})`,
  pad: (expr, width) => `LPAD(${expr}, ${width}, '0')`,
  json: (expr) => `CAST(${expr} AS JSON)`,
}

async function explain(statement: ScaleStatement, allowIndexWalk: boolean): Promise<PlanVerdict> {
  const rows = (await planner.query(`EXPLAIN ${statement.sql}`, [...statement.params]))[0] as unknown as Parameters<typeof readMySqlPlan>[0]
  const plan = readMySqlPlan(rows)
  return { fullScans: fullScansOf(plan.accesses, { tables: big, bounded: isBounded(statement.sql), allowIndexWalk }).map((access) => access.label), plan: plan.text }
}

const jobStore = new DrizzleMySqlJobStore(pool, { executionHistory: "required" })
const outbox = createMySqlOutboxStore(pool)

let fairnessSeeded: Promise<void> | undefined
let scheduledSeeded: Promise<void> | undefined

beforeAll(async () => {
  await admin.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``)
  await admin.query(`CREATE DATABASE \`${DATABASE}\` CHARACTER SET utf8mb4`)
  await applyShippedMySqlMigrations(planner)
  await planner.query("CREATE TABLE scale_items (id VARCHAR(100) PRIMARY KEY, grp VARCHAR(100) NOT NULL, seq INT NOT NULL, name VARCHAR(255) NOT NULL) ENGINE=InnoDB")
  await planner.query("CREATE TABLE scale_docs (id VARCHAR(100) PRIMARY KEY, tenant_id VARCHAR(100) NOT NULL, title VARCHAR(200) NOT NULL, body VARCHAR(400) NOT NULL) ENGINE=InnoDB")
  await planner.query("CREATE INDEX scale_items_grp_seq_idx ON scale_items (grp, seq, id)")
  await planner.query("CREATE INDEX scale_items_seq_idx ON scale_items (seq, id)")
  await planner.query("CREATE UNIQUE INDEX scale_items_name_uq ON scale_items (name)")
  for (const statement of [...mysqlCursorSortIndexSql(itemsEntity as never), ...mySqlPrefixSearchIndexSql(itemsEntity as never, { fields: ["name"] }), ...mySqlFullTextIndexSql(docsEntity as never, { fields: ["title", "body"] })]) await planner.query(statement)
  await planner.query("DROP TABLE IF EXISTS scale_sealed")
  await planner.query("CREATE TABLE scale_sealed (id VARCHAR(100) PRIMARY KEY, tenant_id VARCHAR(100) NOT NULL, secret VARCHAR(400) NOT NULL, secret_index VARCHAR(120), KEY scale_sealed_index_idx (tenant_id, secret_index), KEY scale_sealed_tenant_idx (tenant_id, id)) ENGINE=InnoDB CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin")
  await seedScaleTables(dialect, { jobs: "jobs", schedules: "schedules", workflows: "workflows", workflowUpdatedAt: "updated_at", audit: "audit", outboxEvents: "outbox", items: "scale_items", sealed: "scale_sealed", docs: "scale_docs", outboxRecords: "atomic_records", inboxRecords: null, webhookDeliveries: "webhook_deliveries", notifications: "framework_notifications", quotaWindows: "quota_windows", quotaReceipts: "quota_receipts", approvals: "approval_proposals" }, sizes)
  await planner.query("CREATE TABLE scale_links (id VARCHAR(100) NOT NULL, row_id VARCHAR(100) NOT NULL, member_id VARCHAR(100) NOT NULL, PRIMARY KEY (row_id, member_id), KEY scale_links_member_idx (member_id, row_id)) ENGINE=InnoDB")
  for (const statement of SEED_SCALE_LINKS) await planner.query(statement.replace("{links}", "scale_links").replace("{items}", "scale_items"))
  await seedApiKeys(dialect, "api_keys", sizes.jobs)
  await seedSealedRows(createDrizzleMySqlPersistenceProvider({ db: drizzle(pool) as never, fieldEncryption: scaleEncryption, registry: { get: (name: string) => name === SCALE_SEALED ? sealedEntity : undefined } as never }))
  for (const table of big) await planner.query(`ANALYZE TABLE ${table}`)
})
afterAll(async () => { await pool.end(); await planner.end(); if (!process.env.SCALE_KEEP) await admin.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``); await admin.end() })

const machine = new DrizzleMySqlEntityRegistry()
registerMachineIdentityEntities(machine, schema)
const providerOf = () => createDrizzleMySqlPersistenceProvider({ db: drizzle(pool) as never, fieldEncryption: scaleEncryption, registry: { get: (name: string) => name.startsWith("xonava") ? machine.get(name) : name === SCALE_ASSIGNED || name === SCALE_LINK ? assigned.get(name) : name === scaleItemDescriptor.name ? itemsEntity : name === SCALE_SEALED ? sealedEntity : undefined } as never })
const scenarios = [...machineIdentityScenarios(providerOf as never), ...buildScenarios({
  approvals: () => createDrizzleMySqlPersistenceProvider({ db: drizzle(pool) as never, registry: registerMySqlApprovalEntities(new DrizzleMySqlEntityRegistry(), schema) }),
  provider: providerOf,
  jobs: jobStore as never,
  schedules: new DrizzleMySqlScheduleStore(pool) as never,
  workflows: new DrizzleMySqlWorkflowStore(pool) as never,
  outbox: outbox as never,
  inbox: createMySqlInboxStore(pool) as never,
  auditRetention: createDrizzleMySqlAuditRetention(drizzle(pool) as never, schema.audit),
  auditChain: {
    seal: async (count) => { for (let i = 0; i < count; i += 1) await new DrizzleMySqlAuditSink(drizzle(pool) as never, schema.audit, createAuditSealer(chainKeyring)).write(scaleAuditRecord(i)) },
    link: () => chainHandle.link(),
    inline: async (count) => {
      const inline = { keyring: chainKeyring, markers: schema.auditChainMarkers, heads: schema.auditChainHeads }
      const provider = createDrizzleMySqlPersistenceProvider({ db: drizzle(pool) as never, registry: { get: () => undefined } as never, auditTable: schema.audit, auditSealer: createAuditSealer(chainKeyring), auditInline: inline } as never) as unknown as InteractiveTransactionProvider
      const factory = createDrizzleMySqlAuditSinkFactory(schema.audit, createAuditSealer(chainKeyring), inline)
      await provider.runInTransaction(async (scoped) => { for (const record of Array.from({ length: count }, (_, i) => ({ ...scaleAuditRecord(1000 + i), link: "transaction" as const }))) await factory.create(scoped).write(record) })
    },
    prune: (request) => createDrizzleMySqlAuditRetention(drizzle(pool) as never, schema.audit, { keyring: chainKeyring, markers: schema.auditChainMarkers }).prune(request as never),
  },
  outboxTableRetention: createDrizzleMySqlOutboxTableRetention(drizzle(pool) as never, schema.outbox, { delivery: outbox as never }),
  seedFairness: () => (fairnessSeeded ??= (async () => { await seedFairnessRows(dialect, "jobs", "attempt"); await planner.query(`ANALYZE TABLE jobs`) })()),
  seedScheduled: () => (scheduledSeeded ??= (async () => { await seedScheduledRows(dialect, "jobs", "attempt"); await planner.query(`ANALYZE TABLE jobs`) })()),
  webhooks: createDrizzleMySqlWebhookStore(drizzle(pool) as never, schema),
  notifications: createDrizzleMySqlNotificationStore(drizzle(pool) as never, schema),
  quota: new DrizzleMySqlQuotaStore(pool as never),
  fullText: createMySqlFullTextSearchPort(drizzle(pool) as never, docsEntity as never, { portKey: "docs", fields: ["title", "body"], tenantField: "tenantId" }),
})]
defineScaleSuite({ label: "mysql", recorded: () => statements, clear: () => { statements.length = 0 }, explain }, scenarios, sizes.jobs)
