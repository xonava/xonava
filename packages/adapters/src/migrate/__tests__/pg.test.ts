import { describe, expect, it } from "vitest"
import { ConfigurationError } from "@xonava/core/domain"
import { createPgSchemaMigrator, pgSchemaLockKey, retargetPgMigration, type PgMigrationConnection } from "../pg"
import { PG_FRAMEWORK_MIGRATIONS } from "../../drizzle-pg/schema/frameworkSchema"
import { readShippedMigration } from "../sources"

interface Script { locked?: boolean; unlockFails?: boolean; failOn?: string; recorded?: string[] | null; probe?: boolean; released: unknown[]; queries: { text: string; values?: unknown[] }[]; connects: number }

function pool(script: Script) {
  return {
    async connect(): Promise<PgMigrationConnection> {
      script.connects += 1
      return {
        async query(text, values) {
          script.queries.push({ text, ...(values === undefined ? {} : { values }) })
          if (script.failOn !== undefined && text === retargetPgMigration(readShippedMigration("postgres", script.failOn, PG_FRAMEWORK_MIGRATIONS), "app")) throw new Error(`injected ${script.failOn}`)
          // A file from the version migration on records itself: model it by recording every id its INSERT names.
          if (/INSERT INTO app\.xonava_schema_version/.test(text)) { script.recorded = [...new Set([...(script.recorded ?? []), ...PG_FRAMEWORK_MIGRATIONS.filter((id) => text.includes(`'${id}'`))])]; return { rows: [] } }
          if (text.includes("pg_try_advisory_lock")) return { rows: [{ locked: script.locked !== false }] }
          if (text.includes("pg_advisory_unlock")) { if (script.unlockFails === true) throw new Error("unlock failed"); return { rows: [{}] } }
          if (text.includes("to_regclass") && values?.[1] === "xonava_schema_version") return { rows: [{ present: script.recorded !== null && script.recorded !== undefined }] }
          if (text.includes("to_regclass")) return { rows: [{ present: script.probe === true }] }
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
    const s = script({ recorded: [...PG_FRAMEWORK_MIGRATIONS], probe: true })
    const view = await createPgSchemaMigrator({ pool: pool(s), schema: "app" }).status()
    expect(view).toMatchObject({ dialect: "postgres", state: "current", pending: [] })
    expect(s.queries.some((q) => q.text.includes("advisory"))).toBe(false)
    expect(s.released).toEqual(["ok"])
    expect(s.connects).toBe(1)
  })

  it("takes the advisory lock of the schema first, applies each file retargeted at the schema, and unlocks before giving the connection back", async () => {
    const s = script({ recorded: PG_FRAMEWORK_MIGRATIONS.slice(0, 17) as string[], probe: true })
    const result = await createPgSchemaMigrator({ pool: pool(s), schema: "app" }).apply()
    expect(result).toMatchObject({ applied: true, migrations: ["0018_approvals", "0019_machine_identity", "0020_webhooks", "0021_data_governance", "0022_trace_context", "0023_audit_coverage", "0024_notifications", "0025_quotas"] })
    const texts = s.queries.map((q) => q.text)
    expect(texts[0]).toContain("pg_try_advisory_lock")
    expect(s.queries[0]!.values).toEqual([pgSchemaLockKey("app")])
    expect(pgSchemaLockKey("app")).not.toBe(pgSchemaLockKey("other"))
    const file = texts.find((text) => text.includes("'0018_approvals'"))!
    expect(file).toContain("app.approval_proposals")
    expect(file).not.toContain("framework_test")
    expect(texts.at(-1)).toContain("pg_advisory_unlock")
    expect(s.released).toEqual(["ok"])
  })

  it("is refused, without a statement beyond the lock attempt, when another session holds the lock", async () => {
    const s = script({ locked: false, recorded: [], probe: false })
    const migrator = createPgSchemaMigrator({ pool: pool(s), schema: "app" })
    expect(await migrator.apply()).toMatchObject({ applied: false, reason: "SCHEMA_LOCKED", migrations: [] })
    expect(s.queries[0]!.text).toContain("pg_try_advisory_lock")
    expect(s.queries.some((q) => q.text.includes("pg_advisory_unlock"))).toBe(false)
    expect(s.queries.some((q) => q.text.includes("CREATE"))).toBe(false)
  })

  it("reports the failing file by id and still unlocks", async () => {
    const s = script({ failOn: "0003_job_partition_head_index", recorded: null, probe: false })
    const result = await createPgSchemaMigrator({ pool: pool(s), schema: "app" }).apply()
    expect(result).toMatchObject({ applied: false, reason: "MIGRATION_FAILED", failed: { id: "0003_job_partition_head_index", message: "injected 0003_job_partition_head_index" }, migrations: ["0001_framework", "0002_workflow_signal_buffering"] })
    expect(s.queries.at(-1)!.text).toContain("pg_advisory_unlock")
  })

  it("destroys a connection whose lock could not be dropped, so closing the session drops it", async () => {
    const s = script({ unlockFails: true, recorded: [...PG_FRAMEWORK_MIGRATIONS], probe: true })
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
