import pg from "pg"
import { afterAll, beforeAll } from "vitest"
import { drizzle } from "drizzle-orm/node-postgres"
import { integer, pgSchema, text } from "drizzle-orm/pg-core"
import { createDrizzlePersistenceProvider } from "@xonava/adapters/drizzle-pg"
import { defineAbacPushdownSuite, docDescriptor, personDescriptor, seedDocs, seedPeople } from "../shared/abacProjectionPushdown.js"
import { pgCertificationUrl } from "./database.js"

const SCHEMA = "abac_pushdown_it"
const docs = pgSchema(SCHEMA).table("pd_doc", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), version: integer("version").notNull(), authorId: text("author_id"), title: text("title").notNull(), status: text("status").notNull(), owner: text("owner"), classification: text("classification"), ranking: integer("ranking").notNull(), body: text("body").notNull(), secret: text("secret").notNull() })
const people = pgSchema(SCHEMA).table("pd_person", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), name: text("name").notNull(), secret: text("secret").notNull() })
const registry = {
  get: (name: string) => name === docDescriptor.name ? { table: docs, columnMap: { id: docs.id, tenantId: docs.tenantId, version: docs.version, authorId: docs.authorId, title: docs.title, status: docs.status, owner: docs.owner, classification: docs.classification, ranking: docs.ranking, body: docs.body, secret: docs.secret } }
    : name === personDescriptor.name ? { table: people, columnMap: { id: people.id, tenantId: people.tenantId, name: people.name, secret: people.secret } } : undefined,
}
const statements: string[] = []
const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 4 })
const provider = createDrizzlePersistenceProvider({ db: drizzle(pool, { logger: { logQuery: (query: string) => { statements.push(query) } } }), registry: registry as never })

beforeAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`)
  await pool.query(`CREATE SCHEMA ${SCHEMA}; CREATE TABLE ${SCHEMA}.pd_doc(id text primary key, tenant_id text not null, version int not null, author_id text, title text not null, status text not null, owner text, classification text, ranking int not null, body text not null, secret text not null); CREATE TABLE ${SCHEMA}.pd_person(id text primary key, tenant_id text not null, name text not null, secret text not null)`)
  for (const d of seedDocs) await pool.query(`INSERT INTO ${SCHEMA}.pd_doc VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [d.id, d.tenantId, d.version, d.authorId, d.title, d.status, d.owner, d.classification, d.ranking, d.body, d.secret])
  for (const p of seedPeople) await pool.query(`INSERT INTO ${SCHEMA}.pd_person VALUES ($1,$2,$3,$4)`, [p.id, p.tenantId, p.name, p.secret])
})
afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })

defineAbacPushdownSuite("PostgreSQL", { provider: () => provider, drainSql: () => statements.splice(0), columns: { tenantId: "tenant_id", authorId: "author_id" } })
