import pg from "pg"
import { afterAll, beforeAll } from "vitest"
import { drizzle } from "drizzle-orm/node-postgres"
import { integer, pgSchema, text, timestamp } from "drizzle-orm/pg-core"
import { createDrizzlePersistenceProvider, createDrizzlePgIdempotencyStore } from "@xonava/adapters/drizzle-pg"
import { defineCrudCommittedReadSuite, defineCrudIdempotencyReplaySuite, CRUD_COMMITTED_READ_PLATFORM_ENTITY, CRUD_COMMITTED_READ_TENANT_ENTITY } from "../shared/crudCommittedRead.js"
import { pgCertificationUrl } from "./database.js"

const SCHEMA = "crud_committed_read_it"
const schema = pgSchema(SCHEMA)
const tenantItems = schema.table("tenant_items", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), name: text("name").notNull(), version: integer("version").notNull() })
const platformItems = schema.table("platform_items", { id: text("id").primaryKey(), name: text("name").notNull(), version: integer("version").notNull() })
const idempotency = schema.table("idempotency", {
  id: text("id").notNull(), scope: text("scope").notNull(), key: text("key").notNull(), fingerprint: text("fingerprint").notNull(),
  token: text("token").notNull(), status: text("status").notNull(), result: text("result"), resourceEntity: text("resource_entity"),
  resourceId: text("resource_id"), resourceVersion: text("resource_version"), pendingInvalidations: text("pending_invalidations"),
  finalizerClaimOwner: text("finalizer_claim_owner"), finalizerClaimToken: text("finalizer_claim_token"),
  finalizerClaimExpiresAt: timestamp("finalizer_claim_expires_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(), completedAt: timestamp("completed_at", { withTimezone: true }),
})
const registry = {
  get: (name: string) => name === CRUD_COMMITTED_READ_TENANT_ENTITY
    ? { table: tenantItems, columnMap: { id: tenantItems.id, tenantId: tenantItems.tenantId, name: tenantItems.name, version: tenantItems.version } }
    : name === CRUD_COMMITTED_READ_PLATFORM_ENTITY
      ? { table: platformItems, columnMap: { id: platformItems.id, name: platformItems.name, version: platformItems.version } }
      : undefined,
}

const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 6 })
const provider = createDrizzlePersistenceProvider({ db: drizzle(pool), registry: registry as never })

beforeAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA}; CREATE TABLE ${SCHEMA}.tenant_items(id text primary key, tenant_id text not null, name text not null, version int not null); CREATE TABLE ${SCHEMA}.platform_items(id text primary key, name text not null, version int not null); CREATE TABLE ${SCHEMA}.idempotency (id text NOT NULL, scope text NOT NULL, key text NOT NULL, fingerprint text NOT NULL, token text NOT NULL, status text NOT NULL, result text, resource_entity text, resource_id text, resource_version text, pending_invalidations text, finalizer_claim_owner text, finalizer_claim_token text, finalizer_claim_expires_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), completed_at timestamptz, PRIMARY KEY (scope, key))`)
})
afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })

const idempotencyStore = createDrizzlePgIdempotencyStore<unknown>(drizzle(pool) as never, idempotency as never)
// The real store: receipts are committed in the operation's transaction and replayed, as in production.
const driver = { provider: () => provider, idempotencyPort: () => idempotencyStore }
defineCrudCommittedReadSuite("PostgreSQL", driver)
defineCrudIdempotencyReplaySuite("PostgreSQL", driver)
