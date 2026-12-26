import { describe, expect, it } from "vitest"
import { ConfigurationError } from "@xonava/core/domain"
import { createPgSchemaMigrator, pgSchemaLockKey, retargetPgMigration, type PgMigrationConnection } from "../pg"
import { PG_FRAMEWORK_MIGRATIONS } from "../../drizzle-pg/schema/frameworkSchema"
import { FRAMEWORK_DOMAINS } from "../../drizzle-shared/frameworkDomains"
import { recordsOf } from "../classify"
import { readShippedMigration } from "../sources"

const ALL = recordsOf(PG_FRAMEWORK_MIGRATIONS)

interface Script { locked?: boolean; unlockFails?: boolean; failOn?: string; recorded?: string[] | null; tables?: string[]; released: unknown[]; queries: { text: string; values?: unknown[] }[]; connects: number }

function pool(script: Script) {
  return {
    async connect(): Promise<PgMigrationConnection> {
      script.connects += 1
      return {
        async query(text, values) {
          script.queries.push({ text, ...(values === undefined ? {} : { values }) })
          if (script.failOn !== undefined && text === retargetPgMigration(readShippedMigration("postgres", script.failOn, PG_FRAMEWORK_MIGRATIONS), "app")) throw new Error(`injected ${script.failOn}`)
          // A file records its domain and itself: model it by recording every id its INSERTs name.
          if (/INSERT INTO app\.xonava_schema_version/.test(text)) { script.recorded = [...new Set([...(script.recorded ?? []), ...[...PG_FRAMEWORK_MIGRATIONS, ...FRAMEWORK_DOMAINS].filter((id) => text.includes(`'${id}'`))])]; return { rows: [] } }
          if (text.includes("pg_try_advisory_lock")) return { rows: [{ locked: script.locked !== false }] }
          if (text.includes("pg_advisory_unlock")) { if (script.unlockFails === true) throw new Error("unlock failed"); return { rows: [{}] } }
          if (text.includes("to_regclass") && values?.[1] === "xonava_schema_version") return { rows: [{ present: script.recorded !== null && script.recorded !== undefined }] }
          if (text.includes("FROM pg_class c")) return { rows: (script.tables ?? []).filter((name) => (values![1] as string[]).includes(name)).map((name) => ({ name })) }
          if (text.startsWith("SELECT migration_id")) return { rows: (script.recorded ?? []).map((id) => ({ migration_id: id })) }
          return { rows: [] }
        },
        release: (error) => { script.released.push(error ?? "ok") },
      }
    },
  }
}
const script = (overrides: Partial<Script> = {}): Script => ({ released: [], queries: [], connects: 0, ...overrides })

describe("PostgreSQL schema migrator over a scripted connection", () => {
  it("rejects an unsafe schema name before it touches the database", () => {
    for (const schema of ["a b", "a;drop", "", "1x", "a".repeat(64), "a\"b"]) expect(() => createPgSchemaMigrator({ pool: pool(script()), schema }), schema).toThrow(ConfigurationError)
  })

  it("reads the status on one connection without taking the lock, and gives the connection back", async () => {
    const s = script({ recorded: [...ALL] })
    const view = await createPgSchemaMigrator({ pool: pool(s), schema: "app" }).status()
    expect(view).toMatchObject({ dialect: "postgres", state: "current", pending: [] })
    expect(s.queries.some((q) => q.text.includes("advisory"))).toBe(false)
    expect(s.released).toEqual(["ok"])
    expect(s.connects).toBe(1)
  })

  it("takes the advisory lock of the schema first, applies each file retargeted at the schema, and unlocks before giving the connection back", async () => {
    const s = script({ recorded: ["base", "base/0001_baseline"] })
    const result = await createPgSchemaMigrator({ pool: pool(s), schema: "app", domains: ["approvals"] }).apply()
    expect(result).toMatchObject({ applied: true, migrations: ["legal-holds/0001_baseline", "approvals/0001_baseline"] })
    const texts = s.queries.map((q) => q.text)
    expect(texts[0]).toContain("pg_try_advisory_lock")
    expect(s.queries[0]!.values).toEqual([pgSchemaLockKey("app")])
    expect(pgSchemaLockKey("app")).not.toBe(pgSchemaLockKey("other"))
    const file = texts.find((text) => text.includes("'approvals/0001_baseline'"))!
    expect(file).toContain("app.approval_proposals")
    expect(file).not.toContain("framework_test")
    expect(texts.at(-1)).toContain("pg_advisory_unlock")
    expect(s.released).toEqual(["ok"])
  })

  it("is refused, without a statement beyond the lock attempt, when another session holds the lock", async () => {
    const s = script({ locked: false, recorded: [] })
    const migrator = createPgSchemaMigrator({ pool: pool(s), schema: "app" })
    expect(await migrator.apply()).toMatchObject({ applied: false, reason: "SCHEMA_LOCKED", migrations: [] })
    expect(s.queries[0]!.text).toContain("pg_try_advisory_lock")
    expect(s.queries.some((q) => q.text.includes("pg_advisory_unlock"))).toBe(false)
    expect(s.queries.some((q) => q.text.includes("CREATE"))).toBe(false)
  })

  it("reports the failing file by id and still unlocks", async () => {
    const s = script({ failOn: "legal-holds/0001_baseline", recorded: null })
    const result = await createPgSchemaMigrator({ pool: pool(s), schema: "app" }).apply()
    expect(result).toMatchObject({ applied: false, reason: "MIGRATION_FAILED", failed: { id: "legal-holds/0001_baseline", message: "injected legal-holds/0001_baseline" }, migrations: ["base/0001_baseline"] })
    expect(s.queries.at(-1)!.text).toContain("pg_advisory_unlock")
  })

  it("destroys a connection whose lock could not be dropped, so closing the session drops it", async () => {
    const s = script({ unlockFails: true, recorded: [...ALL] })
    await createPgSchemaMigrator({ pool: pool(s), schema: "app" }).apply()
    expect(s.released).toHaveLength(1)
    expect(s.released[0]).toBeInstanceOf(Error)
  })

  it("returns the connection even when the work throws", async () => {
    const s = script()
    const broken = { connect: async () => ({ ...(await pool(s).connect()), query: async () => { throw new Error("connection reset") } }) }
    await expect(createPgSchemaMigrator({ pool: broken as never }).status()).rejects.toThrow("connection reset")
    expect(s.released).toEqual(["ok"])
  })
})
