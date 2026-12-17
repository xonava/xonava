import { afterEach, describe, expect, it } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { ConflictError } from "@xonava/core/domain"
import { insertCommand, type SemanticAtomicBatchProvider } from "@xonava/core/persistence"
import { createDrizzlePersistenceProvider, DrizzleEntityRegistry } from "@xonava/adapters/drizzle-d1"
import { openD1Fixture, type D1Fixture } from "./database.js"

const items = sqliteTable("dec_items", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), email: text("email").notNull(), version: integer("version").notNull() })
const entity = { name: "DecItem", fields: { id: {}, tenantId: {}, email: {}, version: {} }, primaryKey: "id", versionField: "version", tenantField: "tenantId" } as never

let fixture: D1Fixture | undefined
afterEach(async () => { await fixture?.close(); fixture = undefined })

describe("D1 classified driver errors against a real database", () => {
  it("a real unique violation is classified unique_violation without driver detail", async () => {
    fixture = await openD1Fixture()
    await fixture.db.exec("CREATE TABLE dec_items (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, email TEXT NOT NULL UNIQUE, version INTEGER NOT NULL)")
    const registry = new DrizzleEntityRegistry().register(entity, items, { id: items.id, tenantId: items.tenantId, email: items.email, version: items.version })
    const provider = createDrizzlePersistenceProvider({ db: drizzle(fixture.db as never), registry })
    await provider.repository(entity).insert({ id: "a", tenantId: "t1", email: "secret-unique@example.test", version: 1 } as never)
    const failure = await provider.repository(entity).insert({ id: "b", tenantId: "t1", email: "secret-unique@example.test", version: 1 } as never).then(() => null, (error: unknown) => error)
    expect(failure).toBeInstanceOf(ConflictError)
    expect((failure as ConflictError).classification).toBe("unique_violation")
    expect(JSON.stringify([(failure as Error).message, (failure as ConflictError).details])).not.toMatch(/secret-unique|dec_items|UNIQUE|D1_ERROR/i)
  })
})

describe("D1 primary-key violations against a real database", () => {
  async function open() {
    fixture = await openD1Fixture()
    await fixture.db.exec("CREATE TABLE dec_items (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, email TEXT NOT NULL UNIQUE, version INTEGER NOT NULL)")
    const registry = new DrizzleEntityRegistry().register(entity, items, { id: items.id, tenantId: items.tenantId, email: items.email, version: items.version })
    return createDrizzlePersistenceProvider({ db: drizzle(fixture.db as never), registry })
  }
  const row = (email: string) => ({ id: "dup", tenantId: "t1", email, version: 1 }) as never

  it("a duplicate primary key through the repository is a ConflictError classified unique_violation", async () => {
    const provider = await open()
    await provider.repository(entity).insert(row("pk-one@example.test"))
    const failure = await provider.repository(entity).insert(row("pk-two@example.test")).then(() => null, (error: unknown) => error)
    expect(failure).toBeInstanceOf(ConflictError)
    expect((failure as ConflictError).classification).toBe("unique_violation")
    expect(JSON.stringify([(failure as Error).message, (failure as ConflictError).details])).not.toMatch(/pk-two|dec_items|UNIQUE|PRIMARY|D1_ERROR/i)
  })

  it("a duplicate primary key inside an atomic batch is a ConflictError and rolls the whole batch back", async () => {
    const provider = await open() as unknown as SemanticAtomicBatchProvider
    await (provider as never as { repository(e: unknown): { insert(r: unknown): Promise<unknown> } }).repository(entity).insert(row("pk-first@example.test"))
    const ref = { name: "DecItem", primaryKey: "id", versionField: "version", tenantField: "tenantId", fields: ["id", "tenantId", "email", "version"] } as const
    const failure = await provider.executeSemanticAtomicBatch([
      insertCommand({ entity: ref, values: { id: "fresh", tenantId: "t1", email: "pk-fresh@example.test", version: 1 } }),
      insertCommand({ entity: ref, values: { id: "dup", tenantId: "t1", email: "pk-third@example.test", version: 1 } }),
    ]).then(() => null, (error: unknown) => error)
    expect(failure, String((failure as Error).message)).toBeInstanceOf(ConflictError)
    expect((failure as ConflictError).classification).toBe("unique_violation")
    expect(JSON.stringify([(failure as Error).message, (failure as ConflictError).details])).not.toMatch(/pk-third|dec_items|UNIQUE|PRIMARY|D1_ERROR/i)
    const stored = ((await fixture!.db.prepare("SELECT id FROM dec_items ORDER BY id").all()).results ?? []) as { id: string }[]
    expect(stored).toEqual([{ id: "dup" }])
  })
})
