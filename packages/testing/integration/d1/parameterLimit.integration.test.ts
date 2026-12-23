import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { getTableName, inArray } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { integer, real, sqliteTable, SQLiteSyncDialect, text } from "drizzle-orm/sqlite-core"
import { createDrizzlePersistenceProvider, DrizzleEntityRegistry } from "@xonava/adapters/drizzle-d1"
import { Predicate, ValidationError, type PredicateNode } from "@xonava/core/domain"
import { authorDescriptor, bookDescriptor, buildApp, entryDescriptor, includeSeed, shelfDescriptor } from "../shared/includes.js"
import { openShippedD1Database, type D1Fixture } from "./database.js"

// D1 refuses a statement with more than 100 bound parameters.
const authors = sqliteTable("inc_authors", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), name: text("name").notNull() })
const books = sqliteTable("inc_books", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), authorId: text("author_id").notNull(), title: text("title").notNull(), deletedAt: integer("deleted_at", { mode: "timestamp_ms" }), version: integer("version").notNull() })
const shelves = sqliteTable("inc_app_shelves", { id: text("id").primaryKey(), appId: text("app_id").notNull(), name: text("name").notNull() })
const entries = sqliteTable("inc_app_entries", { id: text("id").primaryKey(), appId: text("app_id").notNull(), shelfId: text("shelf_id").notNull(), authorId: text("author_id").notNull(), label: text("label").notNull() })
const values = sqliteTable("in_values", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), name: text("name"), score: real("score"), flag: integer("flag", { mode: "boolean" }), at: integer("at", { mode: "timestamp_ms" }) })

const TENANT = includeSeed.authors[0]!.tenantId
const PARENTS = 130
const key = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`
const range = (size: number) => Array.from({ length: size }, (_, index) => index)
const descriptor = { name: "InValue", primaryKey: "id", fields: { id: { type: "string" }, tenantId: { type: "string" }, name: { type: "string", nullable: true }, score: { type: "number" }, flag: { type: "boolean" }, at: { type: "datetime" } } } as never

let fixture: D1Fixture
let provider: ReturnType<typeof createDrizzlePersistenceProvider>
let db: ReturnType<typeof drizzle>

beforeAll(async () => {
  fixture = await openShippedD1Database()
  await fixture.db.exec("CREATE TABLE inc_authors (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL)")
  await fixture.db.exec("CREATE TABLE inc_books (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, author_id TEXT NOT NULL, title TEXT NOT NULL, deleted_at INTEGER, version INTEGER NOT NULL)")
  await fixture.db.exec("CREATE TABLE in_values (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT, score REAL, flag INTEGER, at INTEGER)")
  await fixture.db.exec("CREATE INDEX in_values_name ON in_values (name)")
  for (const i of range(PARENTS)) {
    await fixture.db.prepare("INSERT INTO inc_authors VALUES (?,?,?)").bind(key(i), TENANT, `author ${i}`).run()
    await fixture.db.prepare("INSERT INTO inc_books VALUES (?,?,?,?,NULL,1)").bind(key(1000 + i), TENANT, key(i), `book ${i}`).run()
    await fixture.db.prepare("INSERT INTO in_values VALUES (?,?,?,?,?,?)").bind(key(i), TENANT, i % 7 === 0 ? null : `n${i}`, i, i % 2, 1_700_000_000_000 + i).run()
  }
  db = drizzle(fixture.db as never)
  const registry = new DrizzleEntityRegistry()
    .register(authorDescriptor, authors, { id: authors.id, tenantId: authors.tenantId, name: authors.name })
    .register(bookDescriptor, books, { id: books.id, tenantId: books.tenantId, authorId: books.authorId, title: books.title, deletedAt: books.deletedAt, version: books.version })
    .register(shelfDescriptor, shelves, { id: shelves.id, appId: shelves.appId, name: shelves.name })
    .register(entryDescriptor, entries, { id: entries.id, appId: entries.appId, shelfId: entries.shelfId, authorId: entries.authorId, label: entries.label })
    .register(descriptor, values, { id: values.id, tenantId: values.tenantId, name: values.name, score: values.score, flag: values.flag, at: values.at })
  provider = createDrizzlePersistenceProvider({ db, registry } as never)
})
afterAll(async () => { await fixture?.close() })

const find = (filter: PredicateNode) => provider.repository(descriptor).findMany({ filter, sort: [{ field: "id", direction: "asc" }], pagination: { kind: "offset", page: 1, pageSize: 100 } })
const scoped = (filter: PredicateNode) => Predicate.and(Predicate.eq("tenantId", TENANT), filter, Predicate.in("flag", [true, false]), Predicate.gte("score", 0))

describe("D1 bound parameter limit", () => {
  it.each([97, 98, 99, 100])("lists %i parents with a one-to-many include through HTTP", async (pageSize) => {
    const response = await buildApp({ provider: () => provider }, new Map()).tenant(`/authors?include=books&pageSize=${pageSize}`)
    const body = await response.json() as { rows: Array<{ books: unknown[] }> }
    expect(response.status, JSON.stringify(body)).toBe(200)
    expect(body.rows).toHaveLength(pageSize)
    expect(body.rows.every((row) => row.books.length === 1)).toBe(true)
  })

  it.each([98, 99, 100])("answers %i values in one filter beside tenant and policy values", async (size) => {
    const page = await find(scoped(Predicate.in("id", range(size).map(key))))
    expect(page.rows).toHaveLength(size)
  })

  it.each([
    ["name", range(30).map((i) => `n${i}`)],
    ["score", range(30)],
    ["flag", range(30).map((i) => i === 0)],
    ["at", range(30).map((i) => new Date(1_700_000_000_000 + i))],
  ] as const)("returns the same rows as the bound form for a %s list, also negated", async (field, members) => {
    const column = values[field]
    const bound = await db.select({ id: values.id }).from(values).where(inArray(column, members as never)).orderBy(values.id)
    const json = await find(Predicate.in(field, members as never))
    expect(bound.length).toBeGreaterThan(0)
    expect((json.rows as Array<{ id: string }>).map((row) => row.id)).toEqual(bound.map((row) => row.id).slice(0, 100))
    const negated = await find(Predicate.not(Predicate.in(field, members as never)))
    const expected = await db.select({ id: values.id }).from(values).orderBy(values.id)
    const matched = new Set(bound.map((row) => row.id))
    const nullable = new Set(field === "name" ? range(PARENTS).filter((i) => i % 7 === 0).map(key) : [])
    expect((negated.rows as Array<{ id: string }>).map((row) => row.id)).toEqual(expected.map((row) => row.id).filter((id) => !matched.has(id) && !nullable.has(id)).slice(0, 100))
  })

  it.each([["id", "sqlite_autoindex_in_values_1"], ["name", "in_values_name"]] as const)("still searches the index of %s", async (field, index) => {
    // The form the repository puts in a WHERE clause.
    const { DrizzlePredicateCompiler } = await import("../../../adapters/src/drizzle-shared/predicateCompiler.js")
    const where = new DrizzlePredicateCompiler({ id: values.id, name: values.name }, { dialect: "sqlite" }).compileWhere(Predicate.in(field, range(30).map(key)))
    const query = new SQLiteSyncDialect().sqlToQuery(where)
    const plan = await fixture.db.prepare(`EXPLAIN QUERY PLAN SELECT * FROM ${getTableName(values)} WHERE ${query.sql}`).bind(...query.params).all()
    const details = (plan.results as Array<{ detail: string }>).map((row) => row.detail).join("; ")
    expect(details).toContain(`USING INDEX ${index}`)
    expect(details).not.toContain("SCAN in_values")
  })

  it("refuses a statement over the limit with a validation error that names no value", async () => {
    const filter = Predicate.and(...range(11).map((i) => Predicate.in("name", range(10).map((j) => `secret${i}-${j}`))))
    const failure = await find(filter).then(() => undefined, (error: unknown) => error)
    expect(failure).toBeInstanceOf(ValidationError)
    expect((failure as Error).message).toMatch(/111 bound parameters.*Fix:/)
    expect((failure as Error).message).not.toContain("secret")
  })

  it("allows exactly 100 bound parameters and refuses 101", async () => {
    // Ten lists of nine or ten values stay bound; the page limit is one more.
    const lists = (last: number) => Predicate.and(...range(10).map((i) => Predicate.in("name", range(i === 9 ? last : 10).map((j) => `n${j}`))))
    await expect(find(lists(9))).resolves.toBeDefined()
    await expect(find(lists(10))).rejects.toBeInstanceOf(ValidationError)
  })

  it("applies the same limit to deletes and updates", async () => {
    const repository = provider.repository(descriptor)
    const over = Predicate.and(...range(11).map(() => Predicate.in("name", range(10).map((j) => `x${j}`))))
    await expect(repository.deleteWhere!(over, {} as never)).rejects.toBeInstanceOf(ValidationError)
    await expect(repository.updateOneWhere!(over, { score: 1 } as never, {} as never)).rejects.toBeInstanceOf(ValidationError)
    await expect((repository as { countUpTo: (filter: PredicateNode, limit: number) => Promise<number> }).countUpTo(over, 5)).rejects.toBeInstanceOf(ValidationError)
    await expect(repository.findOneWhere!(over)).rejects.toBeInstanceOf(ValidationError)
  })
})
