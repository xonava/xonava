import { describe, expect, it } from "vitest"
import { ConfigurationError } from "@xonava/core/domain"
import { PG_FRAMEWORK_MIGRATIONS } from "../../drizzle-pg/schema/frameworkSchema"
import { FRAMEWORK_DOMAINS, FRAMEWORK_TABLE_DOMAINS, LEGACY_CHAINS, migrationsOf, resolveFrameworkDomains, type FrameworkDomain } from "../../drizzle-shared/frameworkDomains"
import { recordsOf } from "../classify"
import { indexesOfMigrations } from "../frameworkIndexes"
import { createSchemaMigrator, SCHEMA_LOCKED, type SchemaDriver, type SchemaSession } from "../migrator"

const shipped = PG_FRAMEWORK_MIGRATIONS
const legacy = LEGACY_CHAINS.postgres
const tableNames = [...FRAMEWORK_TABLE_DOMAINS.postgres.keys()]
const ids = (...domains: string[]) => migrationsOf(shipped, resolveFrameworkDomains(domains))
const without = <T>(list: readonly T[], ...drop: T[]): T[] => list.filter((item) => !drop.includes(item))

interface World {
  recorded: string[] | null; tables: string[]; indexes: string[]; applied: string[]; log: string[]; sessions: boolean[]; columnsOf: (readonly FrameworkDomain[])[]
  failOn?: string; recordFails?: boolean; skipRecording?: string; lockHeld?: boolean; lockLostAfter?: number; columnsProblem?: Error; afterApply?: (id: string) => void
}

/** An in-memory dialect: a migration creates its domain's tables and records the domain and itself, like the shipped files. */
function driver(world: World, domains?: readonly FrameworkDomain[]): SchemaDriver {
  return {
    dialect: "postgres", shipped, ...(domains === undefined ? {} : { domains }),
    async session(exclusive, work) {
      world.sessions.push(exclusive)
      if (exclusive && world.lockHeld === true) return SCHEMA_LOCKED
      if (exclusive) world.log.push("lock")
      let checks = 0
      const session: SchemaSession = {
        read: async (tables) => ({ recorded: world.recorded === null ? null : [...world.recorded], tables: world.tables.filter((name) => tables.includes(name)) }),
        columns: async (of) => { world.columnsOf.push(of); if (world.columnsProblem !== undefined) throw world.columnsProblem },
        indexes: async () => world.indexes,
        apply: async (id) => {
          world.log.push(`apply ${id}`)
          if (world.failOn === id) throw new Error(`boom in ${id}\nsecond line with detail`)
          world.applied.push(id)
          if (world.skipRecording !== id) world.recorded = [...new Set([...(world.recorded ?? []), ...recordsOf([id])])]
          world.afterApply?.(id)
        },
        record: async (records) => {
          world.log.push("record")
          if (world.recordFails === true) throw new Error("no permission")
          world.recorded = [...(world.recorded ?? []), ...records]
        },
        holdsLock: async () => { checks += 1; return world.lockLostAfter === undefined || checks <= world.lockLostAfter },
      }
      try { return await work(session) } finally { if (exclusive) world.log.push("unlock") }
    },
  }
}
const fresh = (overrides: Partial<World> = {}): World => ({ recorded: null, tables: [], indexes: [], applied: [], log: [], sessions: [], columnsOf: [], ...overrides })
const recorded = (...domains: string[]) => [...recordsOf(ids(...domains))]
/** A database at the end of the 0.14 chain: every table and index but the quota ones. */
const old = (overrides: Partial<World> = {}): World => fresh({
  recorded: [...legacy.release], tables: tableNames.filter((name) => FRAMEWORK_TABLE_DOMAINS.postgres.get(name) !== "quotas"),
  indexes: [...indexesOfMigrations("postgres", without(shipped, "quotas/0001_baseline")).keys()].map((name) => name.toUpperCase()), ...overrides,
})

describe("createSchemaMigrator", () => {
  it("refuses a driver that does not ship every domain, and an unknown selection", () => {
    expect(() => createSchemaMigrator({ ...driver(fresh()), shipped: [] })).toThrow(ConfigurationError)
    expect(() => createSchemaMigrator({ ...driver(fresh()), shipped: without(shipped, "cache/0001_baseline") })).toThrow(/must ship every framework domain/)
    expect(() => createSchemaMigrator(driver(fresh(), ["nope" as never]))).toThrow(ConfigurationError)
    expect(() => createSchemaMigrator(driver(fresh(), []))).toThrow(ConfigurationError)
  })

  describe("status", () => {
    it("lists the selected migrations and every domain, without taking the lock", async () => {
      const world = fresh({ recorded: recorded("jobs") })
      const view = await createSchemaMigrator(driver(world, ["jobs", "cache"])).status()
      expect(view).toEqual({
        dialect: "postgres", state: "pending", pending: ["cache/0001_baseline"], unknown: [], canApply: true,
        migrations: [["base", true], ["legal-holds", true], ["cache", false], ["jobs", true]].map(([name, applied]) => ({ id: `${String(name)}/0001_baseline`, applied })),
        domains: FRAMEWORK_DOMAINS.map((name) => ({ name, selected: ["base", "legal-holds", "cache", "jobs"].includes(name), applied: ["base", "legal-holds", "jobs"].includes(name) })),
      })
      expect(world.sessions).toEqual([false])
    })

    it("lets a request select other domains than the driver", async () => {
      const migrator = createSchemaMigrator(driver(fresh(), ["jobs"]))
      expect((await migrator.status({ domains: ["cache"] })).pending).toEqual(ids("cache"))
      expect((await migrator.status()).pending).toEqual(ids("jobs"))
      await expect(migrator.status({ domains: ["nope"] })).rejects.toThrow(ConfigurationError)
    })

    it("compares the columns of the selected domains, only when they are current, and reports a mismatch without throwing", async () => {
      const current = fresh({ recorded: [...recordsOf(shipped)] })
      expect((await createSchemaMigrator(driver(current)).status({ domains: ["cache"] })).columns).toEqual({ ok: true })
      expect(current.columnsOf).toEqual([["base", "cache"]])
      const columnsProblem = new ConfigurationError("missing columns: workflows.root_id")
      expect((await createSchemaMigrator(driver(fresh({ recorded: [...recordsOf(shipped)], columnsProblem }))).status()).columns).toEqual({ ok: false, problem: "missing columns: workflows.root_id" })
      expect((await createSchemaMigrator(driver(fresh({ recorded: recorded("jobs"), columnsProblem }))).status()).columns).toBeUndefined()
      await expect(createSchemaMigrator(driver(fresh({ recorded: [...recordsOf(shipped)], columnsProblem: new Error("connection lost") }))).status()).rejects.toThrow("connection lost")
    })

    it("carries the refusal for a database it will not touch", async () => {
      const view = await createSchemaMigrator(driver(fresh({ recorded: [...recordsOf(shipped), "jobs/0099_new"] }))).status()
      expect(view).toMatchObject({ state: "ahead", canApply: false, unknown: ["jobs/0099_new"] })
      expect(view.reason).toContain("jobs/0099_new")
    })
  })

  describe("apply", () => {
    it("applies the missing migrations in order under the lock, and nothing on a current schema", async () => {
      const world = fresh()
      const migrator = createSchemaMigrator(driver(world, ["jobs"]))
      expect(await migrator.apply()).toEqual({ applied: true, state: "current", migrations: ids("jobs"), remaining: [] })
      expect(world.log).toEqual(["lock", ...ids("jobs").map((id) => `apply ${id}`), "unlock"])
      expect(await migrator.apply()).toEqual({ applied: true, state: "current", migrations: [], remaining: [] })
      expect(await migrator.apply({ domains: ["schedules"] })).toMatchObject({ applied: true, migrations: ["schedules/0001_baseline"] })
    })

    it("stops at the first failure, names the migration and what is left, keeps the first line of the message only, and releases the lock", async () => {
      const world = fresh({ failOn: "jobs/0001_baseline" })
      expect(await createSchemaMigrator(driver(world, ["schedules"])).apply()).toEqual({
        applied: false, reason: "MIGRATION_FAILED", state: "pending", migrations: ids("legal-holds"), remaining: ["jobs/0001_baseline", "schedules/0001_baseline"],
        failed: { id: "jobs/0001_baseline", message: "boom in jobs/0001_baseline" },
      })
      expect(world.applied).toEqual(ids("legal-holds"))
      expect(world.log.at(-1)).toBe("unlock")
      expect(await createSchemaMigrator(driver(fresh({ failOn: "base/0001_baseline" }))).apply()).toMatchObject({ state: "uninitialised", migrations: [], remaining: shipped })
    })

    it("fails a migration that ran but did not record itself", async () => {
      expect(await createSchemaMigrator(driver(fresh({ skipRecording: "cache/0001_baseline" }), ["cache"])).apply()).toMatchObject({
        applied: false, reason: "MIGRATION_FAILED", migrations: ["base/0001_baseline"], failed: { id: "cache/0001_baseline", message: "the migration ran but is not recorded in the schema version table" },
      })
    })

    it("refuses without running anything when it cannot prove the database", async () => {
      const cases: readonly [Partial<World>, string, string][] = [
        [{ recorded: [...recordsOf(shipped), "jobs/0099_new"] }, "SCHEMA_AHEAD", "ahead"],
        [{ recorded: without(recorded("jobs"), "jobs") }, "SCHEMA_INCONSISTENT", "inconsistent"],
        [{ recorded: null, tables: ["jobs"] }, "SCHEMA_UNVERSIONED", "unversioned"],
        [{ recorded: recorded("cache"), tables: ["jobs"] }, "SCHEMA_TABLES_EXIST", "conflict"],
        [{ recorded: legacy.release.slice(0, 5) }, "SCHEMA_OUTDATED", "outdated"],
      ]
      for (const [overrides, reason, state] of cases) {
        const world = fresh(overrides)
        const result = await createSchemaMigrator(driver(world)).apply()
        expect(result, reason).toMatchObject({ applied: false, reason, state, migrations: [] })
        expect(result.explanation, reason).toBeTruthy()
        expect(world.log, reason).toEqual(["lock", "unlock"])
      }
    })

    it("is refused, with what is still missing, while another applier holds the lock", async () => {
      const world = fresh({ lockHeld: true, recorded: recorded("jobs") })
      expect(await createSchemaMigrator(driver(world, ["schedules"])).apply()).toEqual({ applied: false, reason: "SCHEMA_LOCKED", migrations: [], remaining: ["schedules/0001_baseline"] })
      expect(world.sessions).toEqual([true, false])
    })

    it("stops between migrations when the lock is lost, the run is aborted or its deadline has passed", async () => {
      const lost = fresh({ lockLostAfter: 2 })
      expect(await createSchemaMigrator(driver(lost, ["jobs"])).apply()).toMatchObject({ applied: false, reason: "SCHEMA_LOCKED", state: "pending", migrations: ids("legal-holds"), remaining: ["jobs/0001_baseline"] })
      const controller = new AbortController()
      const aborted = fresh({ afterApply: (id) => { if (id.startsWith("legal-holds")) controller.abort() } })
      expect(await createSchemaMigrator(driver(aborted, ["jobs"])).apply(undefined, { signal: controller.signal })).toMatchObject({ applied: false, reason: "ABORTED", migrations: ids("legal-holds"), remaining: ["jobs/0001_baseline"] })
      const late = fresh()
      expect(await createSchemaMigrator(driver(late)).apply({}, { deadline: { expiresAt: new Date(Date.now() - 1) } } as never)).toMatchObject({ applied: false, reason: "DEADLINE", migrations: [] })
      expect(late.applied).toEqual([])
      expect(await createSchemaMigrator(driver(fresh())).apply({}, { deadline: { expiresAt: new Date(Date.now() + 60_000) } } as never)).toMatchObject({ applied: true })
    })
  })

  describe("adoption of a 0.14 database", () => {
    const adoptedDomains = without(FRAMEWORK_DOMAINS, "quotas")
    it("records its domains in one step, applies only the quota tables and keeps the old records", async () => {
      const world = old()
      const migrator = createSchemaMigrator(driver(world))
      expect(await migrator.status()).toMatchObject({ state: "adoptable", canApply: true, pending: ["quotas/0001_baseline"] })
      expect(await migrator.apply()).toEqual({ applied: true, state: "current", migrations: ["quotas/0001_baseline"], remaining: [], adopted: adoptedDomains })
      expect(world.log).toEqual(["lock", "record", "apply quotas/0001_baseline", "unlock"])
      expect(world.recorded).toEqual(expect.arrayContaining([...legacy.release, ...recordsOf(shipped)]))
      expect(world.columnsOf[0]).toEqual(adoptedDomains)
      expect(await migrator.status()).toMatchObject({ state: "current" })
    })

    it("records every domain of the 0.15 development head and runs nothing", async () => {
      const world = old({ recorded: [...legacy.release, legacy.quotas], tables: tableNames, indexes: [...indexesOfMigrations("postgres", shipped).keys()] })
      expect(await createSchemaMigrator(driver(world)).apply()).toMatchObject({ applied: true, migrations: [], adopted: FRAMEWORK_DOMAINS })
    })

    it("refuses one whose tables, columns or indexes differ from what 0.14 left, and names the difference", async () => {
      const cases: readonly [Partial<World>, string][] = [
        [{ tables: without(old().tables, "jobs", "schedules") }, "missing tables: jobs, schedules"],
        [{ columnsProblem: new ConfigurationError("missing columns: jobs.authority") }, "missing columns: jobs.authority"],
        [{ indexes: old().indexes.slice(1) }, `missing indexes: ${old().indexes[0]!.toLowerCase()}`],
      ]
      for (const [overrides, text] of cases) {
        const world = old(overrides)
        const result = await createSchemaMigrator(driver(world)).apply()
        expect(result, text).toMatchObject({ applied: false, reason: "SCHEMA_OUTDATED", state: "outdated", migrations: [] })
        expect(result.explanation).toContain(text)
        expect(world.recorded).toEqual(legacy.release)
      }
      await expect(createSchemaMigrator(driver(old({ columnsProblem: new Error("connection lost") }))).apply()).rejects.toThrow("connection lost")
    })

    it("reports an adoption that failed, was stopped, or lost its lock", async () => {
      expect(await createSchemaMigrator(driver(old({ recordFails: true }))).apply()).toMatchObject({ applied: false, reason: "MIGRATION_FAILED", state: "adoptable", failed: { id: "base/0001_baseline", message: "no permission" } })
      expect(await createSchemaMigrator(driver(old({ lockLostAfter: 0 }))).apply()).toMatchObject({ applied: false, reason: "SCHEMA_LOCKED", state: "adoptable", migrations: [] })
      const half = await createSchemaMigrator(driver(old({ lockLostAfter: 1 }))).apply()
      expect(half).toMatchObject({ applied: false, reason: "SCHEMA_LOCKED", state: "pending", migrations: [], remaining: ["quotas/0001_baseline"], adopted: adoptedDomains })
    })
  })
})
