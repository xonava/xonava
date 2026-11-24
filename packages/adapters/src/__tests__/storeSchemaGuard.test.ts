import { getTableColumns } from "drizzle-orm"
import { integer as pgInteger, pgTable, text as pgText } from "drizzle-orm/pg-core"
import { integer as sqliteInteger, sqliteTable, text as sqliteText } from "drizzle-orm/sqlite-core"
import { int, mysqlTable, varchar } from "drizzle-orm/mysql-core"
import { describe, expect, it } from "vitest"
import { createSchemaGuard, type SchemaGuard } from "@xonava/core/bootstrap"
import { ConfigurationError } from "@xonava/core/domain"
import { createDrizzleJobStore as createD1JobStore, createDrizzleRepository as createD1Repository, createDrizzleScheduleStore as createD1ScheduleStore } from "../drizzle-d1"
import { createD1FrameworkSchema } from "../drizzle-d1/schema"
import { createDrizzleMySqlRepository } from "../drizzle-mysql"
import { createDrizzleJobStore as createPgJobStore, createDrizzleRepository as createPgRepository, createDrizzleScheduleStore as createPgScheduleStore } from "../drizzle-pg"
import { createPgFrameworkSchema } from "../drizzle-pg/schema"

const behind = new ConfigurationError("framework schema is behind")

/** A database that records every touch and then fails, so a refused operation can be told apart from a failed query. */
function untouchedDb() {
  const touched: string[] = []
  // Some factories read the database while they build; only touches after that count.
  let armed = false
  const db = new Proxy({}, { get(_target, property) { if (!armed) return undefined; touched.push(String(property)); throw new Error("database touched") } })
  return { db: db as never, touched, arm: () => { armed = true } }
}

function failingGuard(): { guard: SchemaGuard; calls: () => number; fix: () => void } {
  let calls = 0
  let failing = true
  const guard = createSchemaGuard({ check: async () => { calls += 1; if (failing) throw behind } })
  return { guard, calls: () => calls, fix: () => { failing = false } }
}

const pg = createPgFrameworkSchema()
const d1 = createD1FrameworkSchema()
const pgProducts = pgTable("products", { id: pgText("id"), name: pgText("name"), version: pgInteger("version") })
const d1Products = sqliteTable("products", { id: sqliteText("id"), name: sqliteText("name"), version: sqliteInteger("version") })
const myProducts = mysqlTable("products", { id: varchar("id", { length: 36 }).primaryKey(), name: varchar("name", { length: 64 }).notNull(), version: int("version").notNull() })
const entity = { name: "product", primaryKey: "id", versionField: "version", fields: { id: { type: "string" }, name: { type: "string" }, version: { type: "number" } } } as never

const stores: Record<string, (db: never, schemaGuard: SchemaGuard) => { find?: unknown; claimDue?: unknown } & Record<string, (...args: never[]) => Promise<unknown>>> = {
  "PostgreSQL job store": (db, schemaGuard) => createPgJobStore(db, { jobsTable: pg.jobs, executionsTable: pg.jobExecutions, columnMap: { jobs: getTableColumns(pg.jobs) as never, executions: getTableColumns(pg.jobExecutions) as never }, schemaGuard }) as never,
  "D1 job store": (db, schemaGuard) => createD1JobStore(db, { jobsTable: d1.jobs, executionsTable: d1.jobExecutions, columnMap: { jobs: getTableColumns(d1.jobs) as never, executions: getTableColumns(d1.jobExecutions) as never }, schemaGuard }) as never,
  "PostgreSQL schedule store": (db, schemaGuard) => createPgScheduleStore(db, { schedulesTable: pg.schedules, columnMap: { schedules: getTableColumns(pg.schedules) as never }, schemaGuard }) as never,
  "D1 schedule store": (db, schemaGuard) => createD1ScheduleStore(db, { schedulesTable: d1.schedules, columnMap: { schedules: getTableColumns(d1.schedules) as never }, schemaGuard }) as never,
  "PostgreSQL repository": (db, schemaGuard) => createPgRepository({ db, table: pgProducts, entity, columnMap: { id: pgProducts.id, name: pgProducts.name, version: pgProducts.version } as never, schemaGuard }) as never,
  "D1 repository": (db, schemaGuard) => createD1Repository({ db, table: d1Products, entity, columnMap: { id: d1Products.id, name: d1Products.name, version: d1Products.version } as never, schemaGuard }) as never,
  "MySQL repository": (db, schemaGuard) => createDrizzleMySqlRepository({ db, table: myProducts as never, entity, columnMap: { id: myProducts.id, name: myProducts.name, version: myProducts.version } as never, schemaGuard }) as never,
}
const firstOperation: Record<string, (store: never) => Promise<unknown>> = {
  job: (store) => (store as { getById(args: unknown): Promise<unknown> }).getById({ id: "j1", requester: { scope: "platform", actorId: "worker-1" } }),
  schedule: (store) => (store as { claimDueSchedules(args: unknown): Promise<unknown> }).claimDueSchedules({ workerId: "w1", limit: 5, leaseDurationMs: 60_000, now: new Date("2026-03-01T10:00:00.000Z") }),
  repository: (store) => (store as { findById(id: string): Promise<unknown> }).findById("p1"),
}

describe.each(Object.entries(stores))("%s schemaGuard", (name, build) => {
  const operation = name.includes("job") ? firstOperation.job! : name.includes("schedule") ? firstOperation.schedule! : firstOperation.repository!

  it("awaits the guard before its first operation, refuses every call while the check fails, and queries only after it passes", async () => {
    const { db, touched, arm } = untouchedDb()
    const { guard, calls, fix } = failingGuard()
    const store = build(db, guard) as never
    arm()
    await expect(operation(store)).rejects.toBe(behind)
    await expect(operation(store)).rejects.toBe(behind)
    expect(touched).toEqual([])
    expect(calls()).toBe(2)
    fix()
    await expect(operation(store)).rejects.not.toBe(behind)
    expect(touched.length).toBeGreaterThan(0)
    const touchedOnce = touched.length
    await expect(operation(store)).rejects.not.toBe(behind)
    expect(touched.length).toBeGreaterThan(touchedOnce)
    expect(calls()).toBe(3)
  })

  it("rejects a guard that was not created by createSchemaGuard", () => {
    expect(() => build(untouchedDb().db, { assert: async () => undefined } as never)).toThrow(ConfigurationError)
  })
})
