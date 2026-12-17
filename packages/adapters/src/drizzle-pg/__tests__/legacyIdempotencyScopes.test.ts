import { describe, expect, it } from "vitest"
import { ConfigurationError, encodeExecutionScopeId } from "@xonava/core/domain"
import { assertNoLegacyIdempotencyScopes, createPgLegacyIdempotencyScopeCheck, migrateLegacyIdempotencyScopes, type PgLegacyScopeClient } from "../legacyIdempotencyScopes"

interface Call { readonly text: string; readonly values: unknown[] | undefined }

function client(respond: (call: Call) => { rows?: unknown[]; rowCount?: number | null } | Error): PgLegacyScopeClient & { calls: Call[] } {
  const calls: Call[] = []
  return {
    calls,
    async query(text, values) {
      const call = { text, values }
      calls.push(call)
      const outcome = respond(call)
      if (outcome instanceof Error) throw outcome
      return { rows: outcome.rows ?? [], ...(outcome.rowCount === undefined ? {} : { rowCount: outcome.rowCount }) }
    },
  }
}

describe("PostgreSQL legacy idempotency scopes", () => {
  it("qualifies the default tables with the schema and rewrites through pg parameters", async () => {
    const c = client((call) => (call.text.startsWith("SELECT") && call.text.includes('"idempotency_receipts"') ? { rows: [{ scope: "tenant:2:t1:x", key: "k" }] } : { rows: [], rowCount: 1 }))
    const result = await migrateLegacyIdempotencyScopes(c, { schema: "app" })
    expect(result).toEqual({ rewritten: 1, conflicts: 0, conflictSamples: [] })
    expect(c.calls[0]!.text).toBe(`SELECT "scope", "key" FROM "app"."idempotency_receipts" WHERE "scope" LIKE 'tenant:%' ORDER BY "scope", "key" LIMIT 500`)
    expect(c.calls[1]).toEqual({ text: `UPDATE "app"."idempotency_receipts" SET "scope" = $1 WHERE "scope" = $2 AND "key" = $3`, values: [`${encodeExecutionScopeId({ kind: "tenant", tenantId: "t1" })}:x`, "tenant:2:t1:x", "k"] })
    expect(c.calls[2]!.text).toContain(`FROM "app"."jobs"`)
  })

  it("defaults to the public schema, honours table overrides and null skips", async () => {
    const c = client(() => ({ rows: [] }))
    await migrateLegacyIdempotencyScopes(c, { tables: { idempotency: "my_idem", jobs: null }, additionalIdempotencyTables: ["more"] })
    expect(c.calls.map((call) => call.text.match(/FROM ("[^"]+"\."[^"]+")/)![1])).toEqual(['"public"."my_idem"', '"public"."more"'])
  })

  it("counts a unique violation as a conflict and rethrows other errors", async () => {
    const unique = Object.assign(new Error("duplicate key"), { code: "23505" })
    const conflicting = client((call) => (call.text.startsWith("SELECT") ? { rows: [{ scope: "tenant:2:t1", key: "k" }] } : unique))
    expect(await migrateLegacyIdempotencyScopes(conflicting, { tables: { jobs: null } })).toEqual({
      rewritten: 0, conflicts: 1, conflictSamples: [{ table: "idempotency_receipts", scope: "tenant:2:t1", key: "k", reason: "collision" }],
    })
    const broken = client((call) => (call.text.startsWith("SELECT") ? { rows: [{ scope: "tenant:2:t1", key: "k" }] } : new Error("connection terminated")))
    await expect(migrateLegacyIdempotencyScopes(broken, { tables: { jobs: null } })).rejects.toThrow("connection terminated")
  })

  it("treats a missing rowCount as no change", async () => {
    const c = client((call) => (call.text.startsWith("SELECT") ? { rows: [{ scope: "tenant:2:t1", key: "k" }] } : { rows: [] }))
    expect((await migrateLegacyIdempotencyScopes(c, { tables: { jobs: null } })).rewritten).toBe(0)
  })

  it("rejects unsafe identifiers without echoing them", async () => {
    const c = client(() => ({ rows: [] }))
    await expect(migrateLegacyIdempotencyScopes(c, { schema: "a;drop" })).rejects.toThrow(expect.objectContaining({ code: "CONFIGURATION_ERROR", message: expect.stringContaining("Unsafe PostgreSQL schema name") }))
    await expect(migrateLegacyIdempotencyScopes(c, { tables: { jobs: 'j"x' } })).rejects.toThrow(expect.objectContaining({ code: "CONFIGURATION_ERROR", message: expect.stringContaining("Unsafe PostgreSQL table name") }))
    expect(c.calls).toEqual([])
  })

  it("the startup check fails closed naming the helper, per datasource, and passes on a clean database", async () => {
    const dirty = client(() => ({ rows: [{ present: 1 }] }))
    const check = createPgLegacyIdempotencyScopeCheck(dirty, { datasourceKey: "primary" })
    expect(check.key).toBe("framework-idempotency-scopes:primary")
    await expect(check.check()).rejects.toThrow('framework schema check failed for datasource primary: PostgreSQL tables still hold idempotency scopes in the removed pre-0.5.0 encoding (idempotency_receipts, jobs). Fix: for datasource primary, run migrateLegacyIdempotencyScopes once during a maintenance window, resolve the conflicts it reports, then start again.')
    const clean = client(() => ({ rows: [] }))
    await expect(createPgLegacyIdempotencyScopeCheck(clean, { datasourceKey: "primary" }).check()).resolves.toBeUndefined()
    expect(createPgLegacyIdempotencyScopeCheck(clean).key).toBe("framework-idempotency-scopes")
    await expect(assertNoLegacyIdempotencyScopes(dirty)).rejects.toThrow(/^PostgreSQL tables still hold/)
  })
})
