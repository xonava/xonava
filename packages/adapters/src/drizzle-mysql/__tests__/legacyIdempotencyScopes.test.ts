import { describe, expect, it } from "vitest"
import { ConfigurationError, encodeExecutionScopeId } from "@xonava/core/domain"
import { assertNoLegacyIdempotencyScopes, createMySqlLegacyIdempotencyScopeCheck, migrateLegacyIdempotencyScopes, type MySqlLegacyScopeClient } from "../legacyIdempotencyScopes"

interface Call { readonly sql: string; readonly values: unknown[] | undefined }

function client(respond: (call: Call) => { rows?: unknown[]; affectedRows?: number } | Error): MySqlLegacyScopeClient & { calls: Call[] } {
  const calls: Call[] = []
  return {
    calls,
    async query(sql, values) {
      const call = { sql, values }
      calls.push(call)
      const outcome = respond(call)
      if (outcome instanceof Error) throw outcome
      return outcome.rows !== undefined ? [outcome.rows, []] : [{ affectedRows: outcome.affectedRows ?? 0 }, undefined]
    },
  }
}

describe("MySQL legacy idempotency scopes", () => {
  it("uses the idempotency table, backtick quoting and affectedRows", async () => {
    const c = client((call) => (call.sql.startsWith("SELECT") && call.sql.includes("`idempotency`") ? { rows: [{ scope: "tenant:2:t1:x", key: "k" }] } : call.sql.startsWith("SELECT") ? { rows: [] } : { affectedRows: 1 }))
    expect(await migrateLegacyIdempotencyScopes(c, { database: "app" })).toEqual({ rewritten: 1, conflicts: 0, conflictSamples: [] })
    expect(c.calls[0]!.sql).toBe("SELECT `scope`, `key` FROM `app`.`idempotency` WHERE `scope` LIKE 'tenant:%' ORDER BY `scope`, `key` LIMIT 500")
    expect(c.calls[1]).toEqual({ sql: "UPDATE `app`.`idempotency` SET `scope` = ? WHERE `scope` = ? AND `key` = ?", values: [`${encodeExecutionScopeId({ kind: "tenant", tenantId: "t1" })}:x`, "tenant:2:t1:x", "k"] })
    expect(c.calls[2]!.sql).toContain("FROM `app`.`jobs`")
  })

  it("reads an update header that is not wrapped in a tuple, and a missing one as no change", async () => {
    const select = [{ scope: "tenant:2:t1", key: "k" }]
    const bare: MySqlLegacyScopeClient = { query: async (sql) => (sql.startsWith("SELECT") ? [select, []] : { affectedRows: 1 }) }
    expect((await migrateLegacyIdempotencyScopes(bare, { tables: { jobs: null } })).rewritten).toBe(1)
    const none: MySqlLegacyScopeClient = { query: async (sql) => (sql.startsWith("SELECT") ? [select, []] : [{}, undefined]) }
    expect((await migrateLegacyIdempotencyScopes(none, { tables: { jobs: null } })).rewritten).toBe(0)
    const nothing: MySqlLegacyScopeClient = { query: async (sql) => (sql.startsWith("SELECT") ? [select, []] : undefined) }
    expect((await migrateLegacyIdempotencyScopes(nothing, { tables: { jobs: null } })).rewritten).toBe(0)
    const noRows: MySqlLegacyScopeClient = { query: async () => ({ affectedRows: 0 }) }
    expect((await migrateLegacyIdempotencyScopes(noRows, { tables: { jobs: null } })).rewritten).toBe(0)
  })

  it("classifies duplicate entries and over-long values as conflicts, and rethrows anything else", async () => {
    const select = (call: Call) => call.sql.startsWith("SELECT")
    const rows = { rows: [{ scope: "tenant:2:t1", key: "k" }] }
    const duplicate = client((call) => (select(call) ? rows : Object.assign(new Error("Duplicate entry"), { code: "ER_DUP_ENTRY", errno: 1062 })))
    expect((await migrateLegacyIdempotencyScopes(duplicate, { tables: { jobs: null } })).conflictSamples[0]!.reason).toBe("collision")
    for (const error of [Object.assign(new Error("Data too long"), { code: "ER_DATA_TOO_LONG" }), Object.assign(new Error("Data too long"), { errno: 1406 }), new Error("outer", { cause: Object.assign(new Error("inner"), { errno: "1406" }) })]) {
      const long = client((call) => (select(call) ? rows : error))
      expect((await migrateLegacyIdempotencyScopes(long, { tables: { jobs: null } })).conflictSamples[0]!.reason).toBe("too-long")
    }
    const broken = client((call) => (select(call) ? rows : Object.assign(new Error("deadlock"), { errno: 1213 })))
    await expect(migrateLegacyIdempotencyScopes(broken, { tables: { jobs: null } })).rejects.toThrow("deadlock")
  })

  it("passes the keyset cursor as parameters and rethrows non-object failures untouched, even with a cyclic cause", async () => {
    let page = 0
    const c = client((call) => (call.sql.startsWith("SELECT") ? { rows: call.sql.includes("`idempotency`") && ++page === 1 ? [{ scope: "tenant:2:t1", key: "k" }] : [] } : { affectedRows: 1 }))
    await migrateLegacyIdempotencyScopes(c, { batchSize: 1, tables: { jobs: null } })
    expect(c.calls[2]).toEqual({ sql: "SELECT `scope`, `key` FROM `idempotency` WHERE `scope` LIKE 'tenant:%' AND (`scope`, `key`) > (?, ?) ORDER BY `scope`, `key` LIMIT 1", values: ["tenant:2:t1", "k"] })
    const rows = { rows: [{ scope: "tenant:2:t1", key: "k" }] }
    const throwing = (failure: unknown): MySqlLegacyScopeClient => ({ query: async (sql) => { if (sql.startsWith("SELECT")) return [rows.rows, []]; throw failure } })
    await expect(migrateLegacyIdempotencyScopes(throwing("boom"), { tables: { jobs: null } })).rejects.toBe("boom")
    const cyclic = new Error("loop") as Error & { cause?: unknown }
    cyclic.cause = cyclic
    await expect(migrateLegacyIdempotencyScopes(throwing(cyclic), { tables: { jobs: null } })).rejects.toBe(cyclic)
    const stringHeader: MySqlLegacyScopeClient = { query: async (sql) => (sql.startsWith("SELECT") ? [rows.rows, []] : [{ affectedRows: "1" }, undefined]) }
    expect((await migrateLegacyIdempotencyScopes(stringHeader, { tables: { jobs: null } })).rewritten).toBe(0)
  })

  it("rejects unsafe identifiers without echoing them", async () => {
    const c = client(() => ({ rows: [] }))
    await expect(migrateLegacyIdempotencyScopes(c, { database: "a`b" })).rejects.toThrow(expect.objectContaining({ code: "CONFIGURATION_ERROR", message: expect.stringContaining("Unsafe MySQL database name") }))
    await expect(migrateLegacyIdempotencyScopes(c, { additionalIdempotencyTables: ["x y"] })).rejects.toThrow(expect.objectContaining({ code: "CONFIGURATION_ERROR", message: expect.stringContaining("Unsafe MySQL table name") }))
    expect(c.calls).toEqual([])
  })

  it("the startup check fails closed naming the helper, per datasource, and passes on a clean database", async () => {
    const dirty = client(() => ({ rows: [{ present: 1 }] }))
    const check = createMySqlLegacyIdempotencyScopeCheck(dirty, { datasourceKey: "primary" })
    expect(check.key).toBe("framework-idempotency-scopes:primary")
    await expect(check.check()).rejects.toThrow('framework schema check failed for datasource primary: MySQL tables still hold idempotency scopes in the removed pre-0.5.0 encoding (idempotency, jobs). Fix: for datasource primary, run migrateLegacyIdempotencyScopes once during a maintenance window, resolve the conflicts it reports, then start again.')
    const clean = client(() => ({ rows: [] }))
    await expect(createMySqlLegacyIdempotencyScopeCheck(clean, { datasourceKey: "primary" }).check()).resolves.toBeUndefined()
    expect(createMySqlLegacyIdempotencyScopeCheck(clean).key).toBe("framework-idempotency-scopes")
    await expect(assertNoLegacyIdempotencyScopes(dirty)).rejects.toThrow(/^MySQL tables still hold/)
  })
})
