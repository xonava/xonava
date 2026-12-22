import { afterAll, beforeAll } from "vitest"
import mysql from "mysql2/promise"
import { drizzle } from "drizzle-orm/mysql2"
import { datetime, int, json, mysqlTable, text, varchar } from "drizzle-orm/mysql-core"
import { createDrizzleMySqlAuditSinkFactory, createDrizzleMySqlIdempotencyStore, createDrizzleMySqlOutboxSinkFactory, createDrizzleMySqlPersistenceProvider, DrizzleMySqlEntityRegistry, DrizzleMySqlTemporalHistoryStore, mysqlTemporalSchemaSql, type MySqlDatabaseLike } from "@xonava/adapters/drizzle-mysql"
import { fieldEncryptionSuite, mapEncryptedOutboxRecord, personDescriptor } from "../shared/fieldEncryption.js"
import { crudIdempotencyDdl, crudIdempotencyTable } from "./crudIdempotencyTable.js"
import { mysqlCertificationUrl } from "./database.js"

const people = mysqlTable("fe_people", { id: varchar("id", { length: 100 }).primaryKey(), tenantId: varchar("tenant_id", { length: 100 }).notNull(), name: varchar("name", { length: 100 }).notNull(), secret: text("secret"), secretIndex: varchar("secret_index", { length: 100 }), tags: text("tags"), version: int("version").notNull() })
const audit = mysqlTable("fe_audit", {
  id: varchar("id", { length: 100 }).primaryKey(), createdAt: datetime("created_at", { fsp: 3 }).notNull(), tenantId: varchar("tenant_id", { length: 100 }), action: varchar("action", { length: 100 }).notNull(),
  resourceType: varchar("resource_type", { length: 100 }).notNull(), resourceId: varchar("resource_id", { length: 100 }).notNull(), actorId: varchar("actor_id", { length: 100 }).notNull(), actorType: varchar("actor_type", { length: 20 }).notNull(),
  impersonatedByAdminId: varchar("impersonated_by_admin_id", { length: 100 }), oldValue: json("old_value"), newValue: json("new_value"), metadata: json("metadata"),
})
const outbox = mysqlTable("fe_outbox", {
  id: varchar("id", { length: 100 }).primaryKey(), tenantId: varchar("tenant_id", { length: 100 }), idempotencyScope: varchar("idempotency_scope", { length: 255 }).notNull(), idempotencyKey: varchar("idempotency_key", { length: 255 }).notNull(),
  eventFingerprint: varchar("event_fingerprint", { length: 255 }).notNull(), eventType: varchar("event_type", { length: 100 }).notNull(), eventVersion: int("event_version").notNull(),
  aggregateType: varchar("aggregate_type", { length: 100 }).notNull(), aggregateId: varchar("aggregate_id", { length: 100 }).notNull(), payload: json("payload").notNull(), occurredAt: datetime("occurred_at", { fsp: 3 }).notNull(),
})
const idempotency = crudIdempotencyTable("fe_idempotency")
const DDL = [
  "CREATE TABLE fe_people (id VARCHAR(100) PRIMARY KEY, tenant_id VARCHAR(100) NOT NULL, name VARCHAR(100) NOT NULL, secret TEXT, secret_index VARCHAR(100), tags TEXT, version INT NOT NULL, KEY fe_people_index (tenant_id, secret_index)) ENGINE=InnoDB",
  "CREATE TABLE fe_audit (id VARCHAR(100) PRIMARY KEY, created_at DATETIME(3) NOT NULL, tenant_id VARCHAR(100), action VARCHAR(100) NOT NULL, resource_type VARCHAR(100) NOT NULL, resource_id VARCHAR(100) NOT NULL, actor_id VARCHAR(100) NOT NULL, actor_type VARCHAR(20) NOT NULL, impersonated_by_admin_id VARCHAR(100), old_value JSON, new_value JSON, metadata JSON) ENGINE=InnoDB",
  "CREATE TABLE fe_outbox (id VARCHAR(100) PRIMARY KEY, tenant_id VARCHAR(100), idempotency_scope VARCHAR(255) NOT NULL, idempotency_key VARCHAR(255) NOT NULL, event_fingerprint VARCHAR(255) NOT NULL, event_type VARCHAR(100) NOT NULL, event_version INT NOT NULL, aggregate_type VARCHAR(100) NOT NULL, aggregate_id VARCHAR(100) NOT NULL, payload JSON NOT NULL, occurred_at DATETIME(3) NOT NULL, UNIQUE KEY fe_outbox_identity (idempotency_scope, idempotency_key)) ENGINE=InnoDB",
  crudIdempotencyDdl("fe_idempotency"),
]
const OWN = ["fe_people", "fe_audit", "fe_outbox", "fe_idempotency"]
const TEMPORAL = ["temporal_heads", "temporal_revisions", "temporal_snapshots"]

const pool = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 6 })
const db = drizzle(pool) as unknown as MySqlDatabaseLike
beforeAll(async () => {
  for (const name of OWN) await pool.query(`DROP TABLE IF EXISTS ${name}`)
  for (const statement of DDL) await pool.query(statement)
  for (const statement of mysqlTemporalSchemaSql().split(";").map((part) => part.trim()).filter(Boolean)) await pool.query(statement)
})
afterAll(async () => {
  for (const name of OWN) await pool.query(`DROP TABLE IF EXISTS ${name}`)
  await pool.end()
})

fieldEncryptionSuite("MySQL", {
  provider: (fieldEncryption, descriptor = personDescriptor) => createDrizzleMySqlPersistenceProvider({
    db, auditTable: audit, outboxTable: outbox, mapOutboxRecord: mapEncryptedOutboxRecord, ...(fieldEncryption ? { fieldEncryption } : {}),
    registry: new DrizzleMySqlEntityRegistry().register(descriptor, people, { id: people.id, tenantId: people.tenantId, name: people.name, secret: people.secret, secretIndex: people.secretIndex, tags: people.tags, version: people.version }),
  } as never),
  raw: async (id) => ((await pool.query("SELECT secret, secret_index, tags, version FROM fe_people WHERE id = ?", [id]))[0] as never[])[0] ?? null,
  setRaw: async (id, column, value) => { await pool.query(`UPDATE fe_people SET ${column} = ? WHERE id = ?`, [value, id]) },
  insertPlaintext: async (id, tenantId, secret) => { await pool.query("INSERT INTO fe_people(id, tenant_id, name, secret, version) VALUES (?, ?, 'n', ?, 1)", [id, tenantId, secret]) },
  dump: async () => JSON.stringify(await Promise.all([...OWN, ...TEMPORAL].map(async (table) => (await pool.query(`SELECT * FROM ${table}`))[0]))),
  reset: async () => {
    for (const table of OWN) await pool.query(`DELETE FROM ${table}`)
    for (const table of TEMPORAL) await pool.query(`DELETE FROM ${table} WHERE entity_type = 'person'`)
  },
  auditSinkFactory: createDrizzleMySqlAuditSinkFactory(audit),
  outboxSinkFactory: createDrizzleMySqlOutboxSinkFactory(outbox, mapEncryptedOutboxRecord),
  idempotencyPort: () => createDrizzleMySqlIdempotencyStore(db, idempotency),
  temporalStore: () => new DrizzleMySqlTemporalHistoryStore(pool as never),
})
