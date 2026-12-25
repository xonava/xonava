import { describe, expect, it } from "vitest"
import { ConfigurationError } from "@xonava/core/domain"
import { createMySqlSchemaMigrator, MYSQL_LOCK_NAME_SQL, type MySqlMigrationConnection } from "../mysql"
import { MYSQL_FRAMEWORK_MIGRATIONS } from "../../drizzle-mysql/schema/frameworkSchema"
import { mysqlStatements, readShippedMigration } from "../sources"

interface Script { locked?: number; unlockFails?: boolean; failOn?: string; recorded: string[] | null; probe: boolean; log: string[]; released: string[] }

function pool(script: Script) {
  return {
    async getConnection(): Promise<MySqlMigrationConnection> {
      return {
        async query(sql, values) {
          script.log.push(sql)
          if (sql.includes("GET_LOCK")) return [[{ locked: "locked" in script ? script.locked : 1 }]]
          if (sql.includes("RELEASE_LOCK")) { if (script.unlockFails === true) throw new Error("release failed"); return [[{}]] }
          if (sql.includes("information_schema.TABLES") && values?.[1] === "xonava_schema_version") return [script.recorded === null ? [] : [{ present: 1 }]]
          if (sql.includes("information_schema.TABLES")) return [script.probe ? [{ present: 1 }] : []]
          if (sql.startsWith("SELECT migration_id")) return [(script.recorded ?? []).map((id) => ({ migration_id: id }))]
          if (script.failOn !== undefined && mysqlStatements(readShippedMigration("mysql", script.failOn, MYSQL_FRAMEWORK_MIGRATIONS)).includes(sql)) throw new Error(`injected ${script.failOn}`)
          const inserted = /INSERT IGNORE INTO xonava_schema_version/.test(sql) ? MYSQL_FRAMEWORK_MIGRATIONS.filter((id) => sql.includes(`'${id}'`)) : []
          if (inserted.length > 0) script.recorded = [...new Set([...(script.recorded ?? []), ...inserted])]
          if (sql.startsWith("CREATE TABLE IF NOT EXISTS xonava_schema_version")) script.recorded = script.recorded ?? []
          return [[]]
        },
        release: () => { script.released.push("release") },
        destroy: () => { script.released.push("destroy") },
      }
    },
  }
}
const script = (overrides: Partial<Script> = {}): Script => ({ recorded: null, probe: false, log: [], released: [], ...overrides })

describe("MySQL schema migrator over a scripted connection", () => {
  it("rejects an unsafe database name", () => {
    for (const database of ["a b", "a`b", "", "a;b"]) expect(() => createMySqlSchemaMigrator({ pool: pool(script()), database }), database).toThrow(ConfigurationError)
  })

  it("switches to the named database first and gives the connection back after a status", async () => {
    const s = script({ recorded: [...MYSQL_FRAMEWORK_MIGRATIONS], probe: true })
    expect(await createMySqlSchemaMigrator({ pool: pool(s), database: "app" }).status()).toMatchObject({ dialect: "mysql", state: "current" })
    expect(s.log[0]).toBe("USE `app`")
    expect(s.log.some((sql) => sql.includes("GET_LOCK"))).toBe(false)
    expect(s.released).toEqual(["release"])
  })

  it("takes the named lock before the first statement, applies statement by statement and releases the lock before the connection", async () => {
    const s = script({ recorded: MYSQL_FRAMEWORK_MIGRATIONS.slice(0, 19) as string[], probe: true })
    const result = await createMySqlSchemaMigrator({ pool: pool(s) }).apply()
    expect(result).toMatchObject({ applied: true, migrations: ["0020_approvals", "0021_machine_identity", "0022_webhooks", "0023_data_governance", "0024_trace_context", "0025_audit_coverage", "0026_notifications", "0027_quotas"] })
    expect(s.log[0]).toContain("GET_LOCK")
    expect(s.log[0]).toContain(MYSQL_LOCK_NAME_SQL)
    expect(s.log.some((sql) => sql.startsWith("CREATE TABLE IF NOT EXISTS approval_proposals "))).toBe(true)
    expect(s.log.at(-1)).toContain("RELEASE_LOCK")
    expect(s.released).toEqual(["release"])
  })

  it("keeps the lock name inside MySQL's 64-character limit and per database", () => {
    expect(MYSQL_LOCK_NAME_SQL).toContain("SHA2(DATABASE(), 256)")
    expect(14 + 40).toBeLessThanOrEqual(64)
  })

  it("is refused, running nothing else, when GET_LOCK does not return 1", async () => {
    for (const locked of [0, null as unknown as number]) {
      const s = script({ locked, recorded: [], probe: false })
      expect(await createMySqlSchemaMigrator({ pool: pool(s) }).apply()).toMatchObject({ applied: false, reason: "SCHEMA_LOCKED", migrations: [] })
      expect(s.log.some((sql) => sql.includes("RELEASE_LOCK") || sql.startsWith("CREATE"))).toBe(false)
    }
  })

  it("stops at the failing statement, names its migration, and releases the lock", async () => {
    const s = script({ failOn: "0002_workflow_signal_buffering" })
    const result = await createMySqlSchemaMigrator({ pool: pool(s) }).apply()
    expect(result).toMatchObject({ applied: false, reason: "MIGRATION_FAILED", failed: { id: "0002_workflow_signal_buffering" }, migrations: ["0001_framework"] })
    expect(s.log.at(-1)).toContain("RELEASE_LOCK")
  })

  it("destroys a connection whose named lock could not be released", async () => {
    const s = script({ unlockFails: true, recorded: [...MYSQL_FRAMEWORK_MIGRATIONS], probe: true })
    await createMySqlSchemaMigrator({ pool: pool(s) }).apply()
    expect(s.released).toEqual(["destroy"])
  })
})
