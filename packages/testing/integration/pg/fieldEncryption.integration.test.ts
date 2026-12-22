import pg from "pg"
import { afterAll, beforeAll } from "vitest"
import { drizzle } from "drizzle-orm/node-postgres"
import { integer, jsonb, pgSchema, text, timestamp } from "drizzle-orm/pg-core"
import { createDrizzleAuditSinkFactory, createDrizzleOutboxSinkFactory, createDrizzlePersistenceProvider, createDrizzlePgIdempotencyStore, DrizzleEntityRegistry, DrizzlePgTemporalHistoryStore, postgresTemporalSchemaSql } from "@xonava/adapters/drizzle-pg"
import { fieldEncryptionSuite, mapEncryptedOutboxRecord, personDescriptor } from "../shared/fieldEncryption.js"
import { pgCertificationUrl } from "./database.js"

const SCHEMA = "field_encryption_it"
const schema = pgSchema(SCHEMA)
const people = schema.table("people", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), name: text("name").notNull(), secret: text("secret"), secretIndex: text("secret_index"), tags: text("tags"), version: integer("version").notNull() })
const audit = schema.table("audit", {
  id: text("id").primaryKey(), createdAt: timestamp("created_at", { withTimezone: true }).notNull(), tenantId: text("tenant_id"), action: text("action").notNull(),
  resourceType: text("resource_type").notNull(), resourceId: text("resource_id").notNull(), actorId: text("actor_id").notNull(), actorType: text("actor_type").notNull(),
  impersonatedByAdminId: text("impersonated_by_admin_id"), oldValue: text("old_value"), newValue: text("new_value"), metadata: text("metadata"),
})
const outbox = schema.table("outbox", {
  id: text("id").primaryKey(), tenantId: text("tenant_id"), idempotencyScope: text("idempotency_scope").notNull(), idempotencyKey: text("idempotency_key").notNull(),
  eventFingerprint: text("event_fingerprint").notNull(), eventType: text("event_type").notNull(), eventVersion: integer("event_version").notNull(),
  aggregateType: text("aggregate_type").notNull(), aggregateId: text("aggregate_id").notNull(), payload: jsonb("payload").notNull(), occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
})
const idempotency = schema.table("idempotency", {
  id: text("id").notNull(), scope: text("scope").notNull(), key: text("key").notNull(), fingerprint: text("fingerprint").notNull(),
  token: text("token").notNull(), status: text("status").notNull(), result: text("result"), resourceEntity: text("resource_entity"),
  resourceId: text("resource_id"), resourceVersion: text("resource_version"), pendingInvalidations: text("pending_invalidations"),
  finalizerClaimOwner: text("finalizer_claim_owner"), finalizerClaimToken: text("finalizer_claim_token"),
  finalizerClaimExpiresAt: timestamp("finalizer_claim_expires_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(), completedAt: timestamp("completed_at", { withTimezone: true }),
})
const DDL = `CREATE TABLE ${SCHEMA}.people(id text primary key, tenant_id text not null, name text not null, secret text, secret_index text, tags text, version integer not null);
CREATE TABLE ${SCHEMA}.audit(id text primary key, created_at timestamptz not null, tenant_id text, action text not null, resource_type text not null, resource_id text not null, actor_id text not null, actor_type text not null, impersonated_by_admin_id text, old_value text, new_value text, metadata text);
CREATE TABLE ${SCHEMA}.outbox(id text primary key, tenant_id text, idempotency_scope text not null, idempotency_key text not null, event_fingerprint text not null, event_type text not null, event_version integer not null, aggregate_type text not null, aggregate_id text not null, payload jsonb not null, occurred_at timestamptz not null, unique (idempotency_scope, idempotency_key));
CREATE TABLE ${SCHEMA}.idempotency(id text not null, scope text not null, key text not null, fingerprint text not null, token text not null, status text not null, result text, resource_entity text, resource_id text, resource_version text, pending_invalidations text, finalizer_claim_owner text, finalizer_claim_token text, finalizer_claim_expires_at timestamptz, created_at timestamptz not null default now(), completed_at timestamptz, primary key (scope, key))`
const TABLES = ["people", "audit", "outbox", "idempotency", "temporal_heads", "temporal_revisions", "temporal_snapshots"]

const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 6 })
beforeAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA}; ${DDL}; ${postgresTemporalSchemaSql(SCHEMA)}`) })
afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })

fieldEncryptionSuite("PostgreSQL", {
  provider: (fieldEncryption, descriptor = personDescriptor) => createDrizzlePersistenceProvider({
    db: drizzle(pool), auditTable: audit, outboxTable: outbox, mapOutboxRecord: mapEncryptedOutboxRecord, ...(fieldEncryption ? { fieldEncryption } : {}),
    registry: new DrizzleEntityRegistry().register(descriptor, people, { id: people.id, tenantId: people.tenantId, name: people.name, secret: people.secret, secretIndex: people.secretIndex, tags: people.tags, version: people.version }),
  }),
  raw: async (id) => (await pool.query(`SELECT secret, secret_index, tags, version FROM ${SCHEMA}.people WHERE id = $1`, [id])).rows[0] ?? null,
  setRaw: async (id, column, value) => { await pool.query(`UPDATE ${SCHEMA}.people SET ${column} = $2 WHERE id = $1`, [id, value]) },
  insertPlaintext: async (id, tenantId, secret) => { await pool.query(`INSERT INTO ${SCHEMA}.people(id, tenant_id, name, secret, version) VALUES ($1, $2, 'n', $3, 1)`, [id, tenantId, secret]) },
  dump: async () => JSON.stringify(await Promise.all(TABLES.map(async (table) => (await pool.query(`SELECT * FROM ${SCHEMA}.${table}`)).rows))),
  reset: async () => { await pool.query(`TRUNCATE ${TABLES.map((table) => `${SCHEMA}.${table}`).join(", ")}`) },
  auditSinkFactory: createDrizzleAuditSinkFactory(audit),
  outboxSinkFactory: createDrizzleOutboxSinkFactory(outbox, mapEncryptedOutboxRecord),
  idempotencyPort: () => createDrizzlePgIdempotencyStore(drizzle(pool) as never, idempotency as never),
  temporalStore: () => new DrizzlePgTemporalHistoryStore(pool, SCHEMA),
})
