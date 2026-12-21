import { afterAll, beforeAll } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { createDrizzlePersistenceProvider, DrizzleEntityRegistry } from "@xonava/adapters/drizzle-d1"
import { defineAbacPushdownSuite, docDescriptor, personDescriptor, seedDocs, seedPeople } from "../shared/abacProjectionPushdown.js"
import { openShippedD1Database, type D1Fixture } from "./database.js"

const docs = sqliteTable("pd_doc", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), version: integer("version").notNull(), authorId: text("author_id"), title: text("title").notNull(), status: text("status").notNull(), owner: text("owner"), classification: text("classification"), ranking: integer("ranking").notNull(), body: text("body").notNull(), secret: text("secret").notNull() })
const people = sqliteTable("pd_person", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), name: text("name").notNull(), secret: text("secret").notNull() })

const statements: string[] = []
let fixture: D1Fixture
let provider: ReturnType<typeof createDrizzlePersistenceProvider>

beforeAll(async () => {
  fixture = await openShippedD1Database()
  await fixture.db.exec("CREATE TABLE pd_doc (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, version INTEGER NOT NULL, author_id TEXT, title TEXT NOT NULL, status TEXT NOT NULL, owner TEXT, classification TEXT, ranking INTEGER NOT NULL, body TEXT NOT NULL, secret TEXT NOT NULL)")
  await fixture.db.exec("CREATE TABLE pd_person (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL, secret TEXT NOT NULL)")
  for (const d of seedDocs) await fixture.db.prepare("INSERT INTO pd_doc VALUES (?,?,?,?,?,?,?,?,?,?,?)").bind(d.id, d.tenantId, d.version, d.authorId, d.title, d.status, d.owner, d.classification, d.ranking, d.body, d.secret).run()
  for (const p of seedPeople) await fixture.db.prepare("INSERT INTO pd_person VALUES (?,?,?,?)").bind(p.id, p.tenantId, p.name, p.secret).run()
  const db = drizzle(fixture.db as never, { logger: { logQuery: (query: string) => { statements.push(query) } } })
  const registry = new DrizzleEntityRegistry()
    .register(docDescriptor, docs, { id: docs.id, tenantId: docs.tenantId, version: docs.version, authorId: docs.authorId, title: docs.title, status: docs.status, owner: docs.owner, classification: docs.classification, ranking: docs.ranking, body: docs.body, secret: docs.secret })
    .register(personDescriptor, people, { id: people.id, tenantId: people.tenantId, name: people.name, secret: people.secret })
  provider = createDrizzlePersistenceProvider({ db, registry } as never)
})
afterAll(async () => { await fixture?.close() })

defineAbacPushdownSuite("D1", { provider: () => provider, drainSql: () => statements.splice(0), columns: { tenantId: "tenant_id", authorId: "author_id" } })
