import pg from "pg"
import { afterAll, beforeAll } from "vitest"
import { drizzle } from "drizzle-orm/node-postgres"
import { integer, pgSchema, text, timestamp } from "drizzle-orm/pg-core"
import { createDrizzlePersistenceProvider } from "@xonava/adapters/drizzle-pg"
import { applicationIncludeSeed, authorDescriptor, bookDescriptor, defineIncludeSuite, entryDescriptor, includeSeed, shelfDescriptor } from "../shared/includes.js"
import { pgCertificationUrl } from "./database.js"

const SCHEMA = "includes_it"
const authors = pgSchema(SCHEMA).table("authors", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), name: text("name").notNull() })
const books = pgSchema(SCHEMA).table("books", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), authorId: text("author_id").notNull(), title: text("title").notNull(), deletedAt: timestamp("deleted_at", { withTimezone: true }), version: integer("version").notNull() })
const shelves = pgSchema(SCHEMA).table("shelves", { id: text("id").primaryKey(), appId: text("app_id").notNull(), name: text("name").notNull() })
const entries = pgSchema(SCHEMA).table("entries", { id: text("id").primaryKey(), appId: text("app_id").notNull(), shelfId: text("shelf_id").notNull(), authorId: text("author_id").notNull(), label: text("label").notNull() })
const registry = {
  get: (name: string) => name === authorDescriptor.name ? { table: authors, columnMap: { id: authors.id, tenantId: authors.tenantId, name: authors.name } }
    : name === bookDescriptor.name ? { table: books, columnMap: { id: books.id, tenantId: books.tenantId, authorId: books.authorId, title: books.title, deletedAt: books.deletedAt, version: books.version } } : name === shelfDescriptor.name ? { table: shelves, columnMap: { id: shelves.id, appId: shelves.appId, name: shelves.name } }
    : name === entryDescriptor.name ? { table: entries, columnMap: { id: entries.id, appId: entries.appId, shelfId: entries.shelfId, authorId: entries.authorId, label: entries.label } } : undefined,
}
const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 4 })
const provider = createDrizzlePersistenceProvider({ db: drizzle(pool), registry: registry as never })

beforeAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`)
  await pool.query(`CREATE SCHEMA ${SCHEMA}; CREATE TABLE ${SCHEMA}.authors(id text primary key, tenant_id text not null, name text not null); CREATE TABLE ${SCHEMA}.books(id text primary key, tenant_id text not null, author_id text not null, title text not null, deleted_at timestamptz, version int not null)`)
  await pool.query(`CREATE TABLE ${SCHEMA}.shelves(id text primary key, app_id text not null, name text not null); CREATE TABLE ${SCHEMA}.entries(id text primary key, app_id text not null, shelf_id text not null, author_id text not null, label text not null)`)
  for (const s of applicationIncludeSeed.shelves) await pool.query(`INSERT INTO ${SCHEMA}.shelves VALUES ($1,$2,$3)`, [s.id, s.appId, s.name])
  for (const e of applicationIncludeSeed.entries) await pool.query(`INSERT INTO ${SCHEMA}.entries VALUES ($1,$2,$3,$4,$5)`, [e.id, e.appId, e.shelfId, e.authorId, e.label])
  for (const a of includeSeed.authors) await pool.query(`INSERT INTO ${SCHEMA}.authors VALUES ($1,$2,$3)`, [a.id, a.tenantId, a.name])
  for (const b of includeSeed.books) await pool.query(`INSERT INTO ${SCHEMA}.books VALUES ($1,$2,$3,$4,$5,$6)`, [b.id, b.tenantId, b.authorId, b.title, b.deletedAt, b.version])
})
afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })

defineIncludeSuite("PostgreSQL", { provider: () => provider })
