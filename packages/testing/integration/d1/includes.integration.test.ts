import { afterAll, beforeAll } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { createDrizzlePersistenceProvider, DrizzleEntityRegistry } from "@xonava/adapters/drizzle-d1"
import { applicationIncludeSeed, authorDescriptor, bookDescriptor, defineIncludeSuite, entryDescriptor, includeSeed, shelfDescriptor } from "../shared/includes.js"
import { openShippedD1Database, type D1Fixture } from "./database.js"

const authors = sqliteTable("inc_authors", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), name: text("name").notNull() })
const books = sqliteTable("inc_books", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), authorId: text("author_id").notNull(), title: text("title").notNull(), deletedAt: integer("deleted_at", { mode: "timestamp_ms" }), version: integer("version").notNull() })

const shelves = sqliteTable("inc_app_shelves", { id: text("id").primaryKey(), appId: text("app_id").notNull(), name: text("name").notNull() })
const entries = sqliteTable("inc_app_entries", { id: text("id").primaryKey(), appId: text("app_id").notNull(), shelfId: text("shelf_id").notNull(), authorId: text("author_id").notNull(), label: text("label").notNull() })

let fixture: D1Fixture
let provider: ReturnType<typeof createDrizzlePersistenceProvider>

beforeAll(async () => {
  fixture = await openShippedD1Database()
  await fixture.db.exec("CREATE TABLE inc_authors (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL)")
  await fixture.db.exec("CREATE TABLE inc_books (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, author_id TEXT NOT NULL, title TEXT NOT NULL, deleted_at INTEGER, version INTEGER NOT NULL)")
  await fixture.db.exec("CREATE TABLE inc_app_shelves (id TEXT PRIMARY KEY, app_id TEXT NOT NULL, name TEXT NOT NULL)")
  await fixture.db.exec("CREATE TABLE inc_app_entries (id TEXT PRIMARY KEY, app_id TEXT NOT NULL, shelf_id TEXT NOT NULL, author_id TEXT NOT NULL, label TEXT NOT NULL)")
  for (const s of applicationIncludeSeed.shelves) await fixture.db.prepare("INSERT INTO inc_app_shelves VALUES (?,?,?)").bind(s.id, s.appId, s.name).run()
  for (const e of applicationIncludeSeed.entries) await fixture.db.prepare("INSERT INTO inc_app_entries VALUES (?,?,?,?,?)").bind(e.id, e.appId, e.shelfId, e.authorId, e.label).run()
  for (const a of includeSeed.authors) await fixture.db.prepare("INSERT INTO inc_authors VALUES (?,?,?)").bind(a.id, a.tenantId, a.name).run()
  for (const b of includeSeed.books) await fixture.db.prepare("INSERT INTO inc_books VALUES (?,?,?,?,?,?)").bind(b.id, b.tenantId, b.authorId, b.title, b.deletedAt?.getTime() ?? null, b.version).run()
  const db = drizzle(fixture.db as never)
  const registry = new DrizzleEntityRegistry()
    .register(authorDescriptor, authors, { id: authors.id, tenantId: authors.tenantId, name: authors.name })
    .register(bookDescriptor, books, { id: books.id, tenantId: books.tenantId, authorId: books.authorId, title: books.title, deletedAt: books.deletedAt, version: books.version })
    .register(shelfDescriptor, shelves, { id: shelves.id, appId: shelves.appId, name: shelves.name })
    .register(entryDescriptor, entries, { id: entries.id, appId: entries.appId, shelfId: entries.shelfId, authorId: entries.authorId, label: entries.label })
  provider = createDrizzlePersistenceProvider({ db, registry } as never)
})
afterAll(async () => { await fixture?.close() })

defineIncludeSuite("D1", { provider: () => provider })
