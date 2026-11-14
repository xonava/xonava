import { bigint, mysqlTable, varchar } from "drizzle-orm/mysql-core"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import mysql from "mysql2/promise"
import { drizzle } from "drizzle-orm/mysql2"
import { ConflictError, RetryablePersistenceError } from "@xonava/core/domain"
import type { VersionedEntityDescriptor } from "@xonava/core/persistence"
import { createDrizzleMySqlPersistenceProvider, DrizzleMySqlEntityRegistry, type MySqlDatabaseLike } from "@xonava/adapters/drizzle-mysql"
import { mysqlCertificationUrl } from "./database.js"

const TABLE = "driver_error_class_items"
const items = mysqlTable(TABLE, { id: varchar("id", { length: 100 }).primaryKey(), email: varchar("email", { length: 255 }).notNull(), amount: bigint("amount", { mode: "number" }).notNull(), version: bigint("version", { mode: "number" }).notNull().default(1) })
interface Item { id: string; email: string; amount: number; version: number }
const entity: VersionedEntityDescriptor<Item> = { name: "driverErrorClassItem", primaryKey: "id", versionField: "version", fields: { id: { type: "string" }, email: { type: "string" }, amount: { type: "number" }, version: { type: "number" } } }
const columnMap = { id: items.id, email: items.email, amount: items.amount, version: items.version }
const settle = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => error)

describe("MySQL classified driver errors against a real database", () => {
  let pool: mysql.Pool
  let provider: ReturnType<typeof createDrizzleMySqlPersistenceProvider>
  beforeAll(async () => {
    pool = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 6 })
    await pool.query(`DROP TABLE IF EXISTS ${TABLE}`)
    await pool.query(`CREATE TABLE ${TABLE} (id VARCHAR(100) PRIMARY KEY, email VARCHAR(255) NOT NULL, amount BIGINT NOT NULL, version BIGINT NOT NULL DEFAULT 1, UNIQUE KEY ${TABLE}_email_uq(email)) ENGINE=InnoDB`)
    provider = createDrizzleMySqlPersistenceProvider({ db: drizzle(pool) as unknown as MySqlDatabaseLike, registry: new DrizzleMySqlEntityRegistry().register(entity, items, columnMap) })
  })
  afterAll(async () => { await pool.query(`DROP TABLE IF EXISTS ${TABLE}`); await pool.end() })

  it("a real unique violation is classified unique_violation without driver detail", async () => {
    await pool.query(`INSERT INTO ${TABLE} VALUES ('u1','secret-unique@example.test',1,1)`)
    const failure = await settle(provider.runInTransaction(async (tx) => tx.repository(entity).insert({ id: "u2", email: "secret-unique@example.test", amount: 2 })))
    expect(failure).toBeInstanceOf(ConflictError)
    expect((failure as ConflictError).classification).toBe("unique_violation")
    expect(JSON.stringify([(failure as Error).message, (failure as ConflictError).details])).not.toMatch(/secret-unique|driver_error_class|Duplicate entry/i)
  })

  it("a real deadlock (two transactions locking rows in opposite order) is classified deadlock", async () => {
    await pool.query(`INSERT INTO ${TABLE} VALUES ('da','da@example.test',0,1),('db','db@example.test',0,1)`)
    let arrived = 0
    let release!: () => void
    const bothLocked = new Promise<void>((resolve) => { release = resolve })
    const run = (first: string, second: string) => settle(provider.runInTransaction(async (tx) => {
      const repository = tx.repository(entity)
      await repository.update(first, { amount: 1 }, { optimisticConcurrency: { expectedVersion: 1 } })
      if (++arrived === 2) release()
      await bothLocked
      // Give the other transaction time to queue behind the lock this one needs, so InnoDB sees the cycle.
      await new Promise((resolve) => setTimeout(resolve, 100))
      await repository.update(second, { amount: 2 }, { optimisticConcurrency: { expectedVersion: 1 } })
    }))
    const results = await Promise.all([run("da", "db"), run("db", "da")])
    const failures = results.filter((result) => result !== null)
    expect(failures).toHaveLength(1)
    const failure = failures[0]
    expect(failure).toBeInstanceOf(RetryablePersistenceError)
    expect((failure as RetryablePersistenceError).classification).toBe("deadlock")
    expect(JSON.stringify([(failure as Error).message, (failure as RetryablePersistenceError).details])).not.toMatch(new RegExp(`${TABLE}|Deadlock found`, "i"))
  }, 30_000)
})
