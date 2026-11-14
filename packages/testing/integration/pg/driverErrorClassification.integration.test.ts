import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { drizzle } from "drizzle-orm/node-postgres"
import { integer, pgSchema, text } from "drizzle-orm/pg-core"
import { createDrizzlePersistenceProvider } from "@xonava/adapters/drizzle-pg"
import { ConflictError, RetryablePersistenceError } from "@xonava/core/domain"
import type { UnversionedEntityDescriptor } from "@xonava/core/persistence"
import { pgCertificationUrl } from "./database.js"

const SCHEMA = "driver_error_class_it"
const items = pgSchema(SCHEMA).table("items", { id: text("id").primaryKey(), email: text("email").notNull(), amount: integer("amount").notNull() })
type Item = { id: string; email: string; amount: number }
const entity: UnversionedEntityDescriptor<Item> = { name: "classItem", primaryKey: "id", fields: { id: { type: "string" }, email: { type: "string" }, amount: { type: "integer" } } }
const columnMap = { id: items.id, email: items.email, amount: items.amount }
const settle = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => error)

describe("PostgreSQL classified driver errors against a real database", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 6 })
  const provider = createDrizzlePersistenceProvider({ db: drizzle(pool), registry: { get: () => ({ table: items, columnMap }) } as never })

  beforeAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA}; CREATE TABLE ${SCHEMA}.items(id text primary key, email text not null UNIQUE, amount int not null)`)
  })
  afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })

  it("a real unique violation is classified unique_violation without driver detail", async () => {
    await pool.query(`INSERT INTO ${SCHEMA}.items VALUES ('u1','secret-unique@example.test',1)`)
    const failure = await settle(provider.runInTransaction(async (tx) => tx.repository<Item>(entity).insert({ id: "u2", email: "secret-unique@example.test", amount: 2 })))
    expect(failure).toBeInstanceOf(ConflictError)
    expect((failure as ConflictError).classification).toBe("unique_violation")
    expect(JSON.stringify([(failure as Error).message, (failure as ConflictError).details])).not.toMatch(/secret-unique|items|duplicate key/i)
  })

  it("a real deadlock (two transactions locking rows in opposite order) is classified deadlock", async () => {
    await pool.query(`INSERT INTO ${SCHEMA}.items VALUES ('da','da@example.test',0),('db','db@example.test',0)`)
    let arrived = 0
    let release!: () => void
    const bothLocked = new Promise<void>((resolve) => { release = resolve })
    const run = (first: string, second: string) => settle(provider.runInTransaction(async (tx) => {
      const repository = tx.repository<Item>(entity)
      await repository.update(first, { amount: 1 })
      if (++arrived === 2) release()
      await bothLocked
      await repository.update(second, { amount: 2 })
    }))
    const results = await Promise.all([run("da", "db"), run("db", "da")])
    const failures = results.filter((result) => result !== null)
    expect(failures).toHaveLength(1)
    const failure = failures[0]
    expect(failure).toBeInstanceOf(RetryablePersistenceError)
    expect((failure as RetryablePersistenceError).classification).toBe("deadlock")
    expect(JSON.stringify([(failure as Error).message, (failure as RetryablePersistenceError).details])).not.toMatch(/items|Process \d+|waits for/i)
  }, 30_000)
})
