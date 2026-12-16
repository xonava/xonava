import { describe, expect, it } from "vitest"
import { ConfigurationError } from "@xonava/core/domain"
import { createSchemaMigrator, SCHEMA_LOCKED, type SchemaDriver, type SchemaRead, type SchemaSession } from "../migrator"

const shipped = ["0001_a", "0002_b", "0003_version", "0004_d", "0005_e"]

interface World { recorded: string[] | null; tables: boolean; applied: string[]; log: string[]; failOn?: string; skipRecording?: string; lockHeld?: boolean; lockLostAfter?: number; columnsProblem?: string; sessions: { exclusive: boolean }[] }

/** An in-memory dialect: a migration applies its id, and from the version migration on records it (like the shipped files). */
function driver(world: World): SchemaDriver {
  return {
    dialect: "postgres", shipped, versionMigration: "0003_version",
    async session(exclusive, work) {
      world.sessions.push({ exclusive })
      if (exclusive && world.lockHeld === true) return SCHEMA_LOCKED
      if (exclusive) world.log.push("lock")
      let checks = 0
      const session: SchemaSession = {
        read: async (): Promise<SchemaRead> => ({ recorded: world.recorded === null ? null : [...world.recorded], hasFrameworkTables: world.tables }),
        columns: async () => { if (world.columnsProblem !== undefined) throw new ConfigurationError(world.columnsProblem) },
        apply: async (id) => {
          world.log.push(`apply ${id}`)
          if (world.failOn === id) throw new Error(`boom in ${id}\nsecret second line`)
          world.applied.push(id); world.tables = true
          const index = shipped.indexOf(id)
          if (index === shipped.indexOf("0003_version")) world.recorded = shipped.slice(0, index + 1)
          else if (index > shipped.indexOf("0003_version") && world.skipRecording !== id) world.recorded = [...(world.recorded ?? []), id]
        },
        holdsLock: async () => { checks += 1; return world.lockLostAfter === undefined || checks <= world.lockLostAfter },
      }
      try { return await work(session) } finally { if (exclusive) world.log.push("unlock") }
    },
  }
}
const fresh = (overrides: Partial<World> = {}): World => ({ recorded: null, tables: false, applied: [], log: [], sessions: [], ...overrides })

describe("createSchemaMigrator", () => {
  it("refuses a driver that does not ship its version migration", () => {
    expect(() => createSchemaMigrator({ ...driver(fresh()), shipped: [] })).toThrow(ConfigurationError)
    expect(() => createSchemaMigrator({ ...driver(fresh()), versionMigration: "nope" })).toThrow(ConfigurationError)
  })

  describe("status", () => {
    it("lists every shipped migration with whether it is applied, without taking the lock", async () => {
      const world = fresh({ recorded: shipped.slice(0, 4), tables: true })
      const view = await createSchemaMigrator(driver(world)).status()
      expect(view).toEqual({ dialect: "postgres", state: "pending", migrations: shipped.map((id) => ({ id, applied: id !== "0005_e" })), pending: ["0005_e"], unknown: [], canApply: true })
      expect(world.sessions).toEqual([{ exclusive: false }])
    })

    it("compares the columns only for a current schema, and reports a mismatch without throwing", async () => {
      const current = fresh({ recorded: [...shipped], tables: true })
      expect((await createSchemaMigrator(driver(current)).status()).columns).toEqual({ ok: true })
      const drifted = fresh({ recorded: [...shipped], tables: true, columnsProblem: "missing columns: workflows.root_id" })
      expect((await createSchemaMigrator(driver(drifted)).status()).columns).toEqual({ ok: false, problem: "missing columns: workflows.root_id" })
      expect((await createSchemaMigrator(driver(fresh({ recorded: shipped.slice(0, 2), tables: true, columnsProblem: "x" }))).status()).columns).toBeUndefined()
    })

    it("lets an error that is not a schema mismatch through", async () => {
      const world = fresh({ recorded: [...shipped], tables: true })
      const failing = driver(world)
      const migrator = createSchemaMigrator({ ...failing, session: (exclusive, work) => failing.session(exclusive, (session) => work({ ...session, columns: async () => { throw new Error("connection lost") } })) })
      await expect(migrator.status()).rejects.toThrow("connection lost")
    })

    it("carries the refusal reason for a database it will not touch", async () => {
      const view = await createSchemaMigrator(driver(fresh({ recorded: [...shipped, "0099_new"], tables: true }))).status()
      expect(view).toMatchObject({ state: "ahead", canApply: false, unknown: ["0099_new"] })
      expect(view.reason).toContain("0099_new")
    })
  })

  describe("apply", () => {
    it("applies the missing migrations in order under the lock, and releases it", async () => {
      const world = fresh()
      const result = await createSchemaMigrator(driver(world)).apply()
      expect(result).toEqual({ applied: true, state: "current", migrations: shipped, remaining: [] })
      expect(world.log).toEqual(["lock", ...shipped.map((id) => `apply ${id}`), "unlock"])
    })

    it("applies only what is missing and does nothing at all on a current schema", async () => {
      const partial = fresh({ recorded: shipped.slice(0, 4), tables: true })
      expect(await createSchemaMigrator(driver(partial)).apply()).toMatchObject({ applied: true, migrations: ["0005_e"] })
      expect(partial.applied).toEqual(["0005_e"])
      const current = fresh({ recorded: [...shipped], tables: true })
      expect(await createSchemaMigrator(driver(current)).apply()).toEqual({ applied: true, state: "current", migrations: [], remaining: [] })
      expect(current.applied).toEqual([])
    })

    it("stops at the first failure, names the migration and what is left, keeps the first line of the message only, and releases the lock", async () => {
      const world = fresh({ failOn: "0004_d" })
      const result = await createSchemaMigrator(driver(world)).apply()
      expect(result).toEqual({ applied: false, reason: "MIGRATION_FAILED", state: "pending", migrations: ["0001_a", "0002_b", "0003_version"], remaining: ["0004_d", "0005_e"], failed: { id: "0004_d", message: "boom in 0004_d" } })
      expect(world.applied).not.toContain("0005_e")
      expect(world.log.at(-1)).toBe("unlock")
    })

    it("keeps the starting state when the first migration fails", async () => {
      const result = await createSchemaMigrator(driver(fresh({ failOn: "0001_a" }))).apply()
      expect(result).toMatchObject({ state: "uninitialised", migrations: [], remaining: shipped, failed: { id: "0001_a" } })
    })

    it("fails a migration that ran but did not record itself, from the version migration on", async () => {
      const result = await createSchemaMigrator(driver(fresh({ skipRecording: "0004_d" }))).apply()
      expect(result).toMatchObject({ applied: false, reason: "MIGRATION_FAILED", failed: { id: "0004_d", message: "the migration ran but is not recorded in the schema version table" }, migrations: ["0001_a", "0002_b", "0003_version"] })
    })

    it("refuses without running anything when the database is ahead, inconsistent or unversioned", async () => {
      for (const [recorded, reason] of [[[...shipped, "0099_new"], "SCHEMA_AHEAD"], [["0001_a", "0004_d"], "SCHEMA_INCONSISTENT"], [null, "SCHEMA_UNVERSIONED"]] as const) {
        const world = fresh({ recorded: recorded === null ? null : [...recorded], tables: true })
        const result = await createSchemaMigrator(driver(world)).apply()
        expect(result, reason).toMatchObject({ applied: false, reason, migrations: [] })
        expect(world.applied, reason).toEqual([])
      }
    })

    it("is refused, with what is still missing, while another applier holds the lock", async () => {
      const world = fresh({ lockHeld: true, recorded: shipped.slice(0, 3), tables: true })
      const result = await createSchemaMigrator(driver(world)).apply()
      expect(result).toEqual({ applied: false, reason: "SCHEMA_LOCKED", migrations: [], remaining: ["0004_d", "0005_e"] })
      expect(world.applied).toEqual([])
      expect(world.sessions).toEqual([{ exclusive: true }, { exclusive: false }])
    })

    it("stops when the lock is lost between migrations", async () => {
      const world = fresh({ lockLostAfter: 2 })
      const result = await createSchemaMigrator(driver(world)).apply()
      expect(result).toMatchObject({ applied: false, reason: "SCHEMA_LOCKED", state: "pending", migrations: ["0001_a", "0002_b"], remaining: ["0003_version", "0004_d", "0005_e"] })
      expect(world.applied).toEqual(["0001_a", "0002_b"])
    })

    it("stops between migrations when the run is aborted or its deadline has passed", async () => {
      const controller = new AbortController()
      const world = fresh()
      const base = driver(world)
      const migrator = createSchemaMigrator({ ...base, session: (exclusive, work) => base.session(exclusive, (session) => work({ ...session, apply: async (id) => { await session.apply(id); if (id === "0002_b") controller.abort() } })) })
      expect(await migrator.apply({ signal: controller.signal })).toMatchObject({ applied: false, reason: "ABORTED", migrations: ["0001_a", "0002_b"], remaining: ["0003_version", "0004_d", "0005_e"] })
      const late = fresh()
      const expired = { deadline: { expiresAt: new Date(Date.now() - 1) } } as never
      expect(await createSchemaMigrator(driver(late)).apply(expired)).toMatchObject({ applied: false, reason: "DEADLINE", migrations: [] })
      expect(late.applied).toEqual([])
      const open = { deadline: { expiresAt: new Date(Date.now() + 60_000) } } as never
      expect(await createSchemaMigrator(driver(fresh())).apply(open)).toMatchObject({ applied: true })
    })
  })
})
