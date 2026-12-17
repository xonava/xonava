import { afterAll, beforeAll } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { createDrizzlePersistenceProvider, DrizzleEntityRegistry } from "@xonava/adapters/drizzle-d1"
import { definePublicCursorSuite, definePublicReadSuite, prAuthorDescriptor, prPostDescriptor, publicReadSeed } from "../shared/publicReads.js"
import { openShippedD1Database, type D1Fixture } from "./database.js"

const authors = sqliteTable("pr_authors", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), name: text("name").notNull(), secret: text("secret").notNull(), status: text("status").notNull() })
const posts = sqliteTable("pr_posts", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), authorId: text("author_id").notNull(), title: text("title").notNull(), secret: text("secret").notNull(), status: text("status").notNull(), deletedAt: integer("deleted_at", { mode: "timestamp_ms" }), version: integer("version").notNull() })

let fixture: D1Fixture
let provider: ReturnType<typeof createDrizzlePersistenceProvider>

beforeAll(async () => {
  fixture = await openShippedD1Database()
  await fixture.db.exec("CREATE TABLE pr_authors (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL, secret TEXT NOT NULL, status TEXT NOT NULL)")
  await fixture.db.exec("CREATE TABLE pr_posts (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, author_id TEXT NOT NULL, title TEXT NOT NULL, secret TEXT NOT NULL, status TEXT NOT NULL, deleted_at INTEGER, version INTEGER NOT NULL)")
  for (const a of publicReadSeed.authors) await fixture.db.prepare("INSERT INTO pr_authors VALUES (?,?,?,?,?)").bind(a.id, a.tenantId, a.name, a.secret, a.status).run()
  for (const p of publicReadSeed.posts) await fixture.db.prepare("INSERT INTO pr_posts VALUES (?,?,?,?,?,?,?,?)").bind(p.id, p.tenantId, p.authorId, p.title, p.secret, p.status, p.deletedAt?.getTime() ?? null, p.version).run()
  const db = drizzle(fixture.db as never)
  const registry = new DrizzleEntityRegistry()
    .register(prAuthorDescriptor, authors, { id: authors.id, tenantId: authors.tenantId, name: authors.name, secret: authors.secret, status: authors.status })
    .register(prPostDescriptor, posts, { id: posts.id, tenantId: posts.tenantId, authorId: posts.authorId, title: posts.title, secret: posts.secret, status: posts.status, deletedAt: posts.deletedAt, version: posts.version })
  provider = createDrizzlePersistenceProvider({ db, registry } as never)
})
afterAll(async () => { await fixture?.close() })

definePublicReadSuite("D1", { provider: () => provider })
definePublicCursorSuite("D1", { provider: () => provider })
