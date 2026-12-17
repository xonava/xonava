import { describe, expect, it } from "vitest"
import { ConfigurationError, encodeExecutionScopeId } from "@xonava/core/domain"
import { assertNoLegacyIdempotencyScopes, createD1LegacyIdempotencyScopeCheck, migrateLegacyIdempotencyScopes, type D1LegacyScopeDatabase } from "../legacyIdempotencyScopes"

interface Call { readonly sql: string; readonly values: unknown[] }

function database(respond: (call: Call, kind: "all" | "run") => { results?: unknown[]; changes?: number } | Error): D1LegacyScopeDatabase & { calls: Call[] } {
  const calls: Call[] = []
  const answer = (call: Call, kind: "all" | "run") => {
    calls.push(call)
    const outcome = respond(call, kind)
    if (outcome instanceof Error) throw outcome
    return outcome
  }
  return {
    calls,
    prepare: (sql) => ({
      bind: (...values) => ({
        all: async () => { const { results } = answer({ sql, values }, "all"); return results === undefined ? {} : { results } },
        run: async () => { const outcome = answer({ sql, values }, "run"); return outcome.changes === undefined ? {} : { meta: { changes: outcome.changes } } },
      }),
    }),
  }
}

describe("D1 legacy idempotency scopes", () => {
  it("selects with all() and rewrites with run(), reading meta.changes", async () => {
    const d = database((call, kind) => (kind === "all" ? { results: call.sql.includes('"idempotency_receipts"') ? [{ scope: "tenant:2:t1:x", key: "k" }] : [] } : { changes: 1 }))
    expect(await migrateLegacyIdempotencyScopes(d)).toEqual({ rewritten: 1, conflicts: 0, conflictSamples: [] })
    expect(d.calls[0]).toEqual({ sql: `SELECT "scope", "key" FROM "idempotency_receipts" WHERE "scope" LIKE 'tenant:%' ORDER BY "scope", "key" LIMIT 500`, values: [] })
    expect(d.calls[1]).toEqual({ sql: `UPDATE "idempotency_receipts" SET "scope" = ? WHERE "scope" = ? AND "key" = ?`, values: [`${encodeExecutionScopeId({ kind: "tenant", tenantId: "t1" })}:x`, "tenant:2:t1:x", "k"] })
    expect(d.calls[2]!.sql).toContain('FROM "jobs"')
  })

  it("passes the cursor as bound parameters and treats missing results and meta as empty", async () => {
    let page = 0
    const d = database((call, kind) => {
      if (kind === "run") return {}
      if (!call.sql.includes('"idempotency_receipts"')) return {}
      page += 1
      return page === 1 ? { results: [{ scope: "tenant:2:t1", key: "a" }, { scope: "tenant:2:t2", key: "b" }] } : {}
    })
    expect(await migrateLegacyIdempotencyScopes(d, { batchSize: 2 })).toEqual({ rewritten: 0, conflicts: 0, conflictSamples: [] })
    expect(d.calls[3]).toEqual({ sql: `SELECT "scope", "key" FROM "idempotency_receipts" WHERE "scope" LIKE 'tenant:%' AND ("scope", "key") > (?, ?) ORDER BY "scope", "key" LIMIT 2`, values: ["tenant:2:t2", "b"] })
  })

  it("classifies a unique constraint failure as a conflict and rethrows other errors", async () => {
    const select = { results: [{ scope: "tenant:2:t1", key: "k" }] }
    const unique = database((_call, kind) => (kind === "all" ? select : new Error("D1_ERROR: UNIQUE constraint failed: idempotency_receipts.scope, idempotency_receipts.key")))
    expect((await migrateLegacyIdempotencyScopes(unique, { tables: { jobs: null } })).conflictSamples).toEqual([{ table: "idempotency_receipts", scope: "tenant:2:t1", key: "k", reason: "collision" }])
    const broken = database((_call, kind) => (kind === "all" ? select : new Error("D1_ERROR: network")))
    await expect(migrateLegacyIdempotencyScopes(broken, { tables: { jobs: null } })).rejects.toThrow("D1_ERROR: network")
  })

  it("rejects unsafe identifiers without echoing them", async () => {
    const d = database(() => ({ results: [] }))
    await expect(migrateLegacyIdempotencyScopes(d, { tables: { jobs: "j;x" } })).rejects.toThrow(expect.objectContaining({ code: "CONFIGURATION_ERROR", message: expect.stringContaining("Unsafe D1 table name") }))
    expect(d.calls).toEqual([])
  })

  it("the startup check fails closed naming the helper, per datasource, and passes on a clean database", async () => {
    const dirty = database(() => ({ results: [{ present: 1 }] }))
    const check = createD1LegacyIdempotencyScopeCheck(dirty, { datasourceKey: "primary" })
    expect(check.key).toBe("framework-idempotency-scopes:primary")
    await expect(check.check()).rejects.toThrow('framework schema check failed for datasource primary: D1 tables still hold idempotency scopes in the removed pre-0.5.0 encoding (idempotency_receipts, jobs). Fix: for datasource primary, run migrateLegacyIdempotencyScopes once during a maintenance window, resolve the conflicts it reports, then start again.')
    const clean = database(() => ({}))
    await expect(createD1LegacyIdempotencyScopeCheck(clean, { datasourceKey: "primary" }).check()).resolves.toBeUndefined()
    expect(createD1LegacyIdempotencyScopeCheck(clean).key).toBe("framework-idempotency-scopes")
    await expect(assertNoLegacyIdempotencyScopes(dirty)).rejects.toThrow(/^D1 tables still hold/)
  })
})
