import pg from "pg"
import { afterAll, beforeAll } from "vitest"
import { drizzle } from "drizzle-orm/node-postgres"
import { boolean, integer, pgSchema, text, timestamp } from "drizzle-orm/pg-core"
import { createDrizzlePersistenceProvider, createDrizzlePgIdempotencyStore } from "@xonava/adapters/drizzle-pg"
import { defineCrudClientSuite } from "../shared/crudClientSuite.js"
import { defineCustomEndpointsSuite } from "../shared/customEndpoints.js"
import { pgCertificationUrl } from "./database.js"

const SCHEMA = "crud_client_it"
const widgets = pgSchema(SCHEMA).table("widgets", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), name: text("name").notNull(), status: text("status").notNull(), quantity: integer("quantity").notNull(), active: boolean("active").notNull(), note: text("note"), version: integer("version").notNull() })
const idempotency = pgSchema(SCHEMA).table("idempotency", {
  id: text("id").notNull(), scope: text("scope").notNull(), key: text("key").notNull(), fingerprint: text("fingerprint").notNull(),
  token: text("token").notNull(), status: text("status").notNull(), result: text("result"), resourceEntity: text("resource_entity"),
  resourceId: text("resource_id"), resourceVersion: text("resource_version"), pendingInvalidations: text("pending_invalidations"),
  finalizerClaimOwner: text("finalizer_claim_owner"), finalizerClaimToken: text("finalizer_claim_token"),
  finalizerClaimExpiresAt: timestamp("finalizer_claim_expires_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(), completedAt: timestamp("completed_at", { withTimezone: true }),
})
const registry = { get: (name: string) => name === "widget" ? { table: widgets, columnMap: { id: widgets.id, tenantId: widgets.tenantId, name: widgets.name, status: widgets.status, quantity: widgets.quantity, active: widgets.active, note: widgets.note, version: widgets.version } } : undefined }

const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 6 })
const provider = createDrizzlePersistenceProvider({ db: drizzle(pool), registry: registry as never })

beforeAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`)
  await pool.query(`CREATE SCHEMA ${SCHEMA}; CREATE TABLE ${SCHEMA}.widgets(id text primary key, tenant_id text not null, name text not null, status text not null, quantity int not null, active boolean not null, note text, version int not null); CREATE TABLE ${SCHEMA}.idempotency (id text NOT NULL, scope text NOT NULL, key text NOT NULL, fingerprint text NOT NULL, token text NOT NULL, status text NOT NULL, result text, resource_entity text, resource_id text, resource_version text, pending_invalidations text, finalizer_claim_owner text, finalizer_claim_token text, finalizer_claim_expires_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), completed_at timestamptz, PRIMARY KEY (scope, key))`)
})
afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })

// The real idempotency store: the replay checks run against receipts committed in the operation's transaction.
const idempotencyStore = createDrizzlePgIdempotencyStore<unknown>(drizzle(pool) as never, idempotency as never)
defineCrudClientSuite("PostgreSQL", { provider: () => provider, idempotencyPort: () => idempotencyStore })
defineCustomEndpointsSuite("PostgreSQL", { provider: () => provider, idempotencyPort: () => idempotencyStore })
