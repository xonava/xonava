import pg from "pg"
import { afterAll, beforeAll } from "vitest"
import { drizzle } from "drizzle-orm/node-postgres"
import { integer, pgSchema, text, timestamp } from "drizzle-orm/pg-core"
import { createDrizzlePersistenceProvider } from "@xonava/adapters/drizzle-pg"
import { definePublicCursorSuite, definePublicReadSuite, prAuthorDescriptor, prPostDescriptor, publicReadSeed } from "../shared/publicReads.js"
import { pgCertificationUrl } from "./database.js"

const SCHEMA = "public_reads_it"
const authors = pgSchema(SCHEMA).table("authors", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), name: text("name").notNull(), secret: text("secret").notNull(), status: text("status").notNull() })
const posts = pgSchema(SCHEMA).table("posts", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), authorId: text("author_id").notNull(), title: text("title").notNull(), secret: text("secret").notNull(), status: text("status").notNull(), deletedAt: timestamp("deleted_at", { withTimezone: true }), version: integer("version").notNull() })
const registry = {
  get: (name: string) => name === prAuthorDescriptor.name ? { table: authors, columnMap: { id: authors.id, tenantId: authors.tenantId, name: authors.name, secret: authors.secret, status: authors.status } }
    : name === prPostDescriptor.name ? { table: posts, columnMap: { id: posts.id, tenantId: posts.tenantId, authorId: posts.authorId, title: posts.title, secret: posts.secret, status: posts.status, deletedAt: posts.deletedAt, version: posts.version } } : undefined,
}
const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 4 })
const provider = createDrizzlePersistenceProvider({ db: drizzle(pool), registry: registry as never })

beforeAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`)
  await pool.query(`CREATE SCHEMA ${SCHEMA}; CREATE TABLE ${SCHEMA}.authors(id text primary key, tenant_id text not null, name text not null, secret text not null, status text not null); CREATE TABLE ${SCHEMA}.posts(id text primary key, tenant_id text not null, author_id text not null, title text not null, secret text not null, status text not null, deleted_at timestamptz, version int not null)`)
  for (const a of publicReadSeed.authors) await pool.query(`INSERT INTO ${SCHEMA}.authors VALUES ($1,$2,$3,$4,$5)`, [a.id, a.tenantId, a.name, a.secret, a.status])
  for (const p of publicReadSeed.posts) await pool.query(`INSERT INTO ${SCHEMA}.posts VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [p.id, p.tenantId, p.authorId, p.title, p.secret, p.status, p.deletedAt, p.version])
})
afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })

definePublicReadSuite("PostgreSQL", { provider: () => provider })
definePublicCursorSuite("PostgreSQL", { provider: () => provider })
