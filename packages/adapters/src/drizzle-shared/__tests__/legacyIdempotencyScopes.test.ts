import { describe, expect, it } from "vitest"
import { ConfigurationError, encodeExecutionScopeId } from "@xonava/core/domain"
import {
  assertNoLegacyScopes, DEFAULT_LEGACY_SCOPE_BATCH_SIZE, findLegacyScopeTables, legacyScopeBatchSize, legacyScopesCheckKey, legacyScopeTableNames,
  MAX_LEGACY_SCOPE_BATCH_SIZE, MAX_REPORTED_CONFLICTS, migrateLegacyScopes, parseLegacyIdempotencyScope, rewriteLegacyIdempotencyScope, rewriteLegacyJobScope,
  type LegacyScopeDialect, type LegacyScopePlan,
} from "../legacyIdempotencyScopes"

const tenantId = (id: string): string => encodeExecutionScopeId({ kind: "tenant", tenantId: id })
const DEFAULTS = { idempotency: "idempotency_receipts", jobs: "jobs" }

describe("parseLegacyIdempotencyScope", () => {
  it("reads tenant:<len>:<id> with and without a :rest suffix, keeping ':' inside the tenant id", () => {
    expect(parseLegacyIdempotencyScope("tenant:2:t1")).toEqual({ tenantId: "t1", rest: "" })
    expect(parseLegacyIdempotencyScope("tenant:2:t1:orders:create:principal:p")).toEqual({ tenantId: "t1", rest: ":orders:create:principal:p" })
    expect(parseLegacyIdempotencyScope("tenant:3:a:b:orders")).toEqual({ tenantId: "a:b", rest: ":orders" })
    expect(parseLegacyIdempotencyScope("tenant:10:tenant:1:x:rest")).toEqual({ tenantId: "tenant:1:x", rest: ":rest" })
    expect(parseLegacyIdempotencyScope("tenant:2:t1:")).toEqual({ tenantId: "t1", rest: ":" })
  })

  it("refuses everything 0.4.x did not write", () => {
    for (const scope of [
      "tenant:01:x", "tenant:00:", "tenant:0:", "tenant:1:", "tenant:x:y", "tenant:t1", "tenant:", "tenant:-1:x", "tenant:1.5:x",
      "xtenant:2:t1", "tenant:2:abc", "tenant:5:t1", "tenant:9007199254740993:x", "tenant:1: ", "Tenant:2:t1", " tenant:2:t1", "platform", "", tenantId("t1"),
    ]) expect(parseLegacyIdempotencyScope(scope), scope).toBeNull()
  })
})

describe("rewriteLegacyIdempotencyScope", () => {
  it("re-encodes the tenant as its scope id and keeps the suffix", () => {
    expect(rewriteLegacyIdempotencyScope("tenant:2:t1")).toBe(tenantId("t1"))
    expect(rewriteLegacyIdempotencyScope("tenant:3:a:b:orders:create:principal:p:q")).toBe(`${tenantId("a:b")}:orders:create:principal:p:q`)
  })

  it("returns null for an unparseable scope and for a tenant id that has no scope id", () => {
    expect(rewriteLegacyIdempotencyScope("tenant:t1")).toBeNull()
    const huge = "x".repeat(5000)
    expect(rewriteLegacyIdempotencyScope(`tenant:${huge.length}:${huge}`)).toBeNull()
  })
})

describe("rewriteLegacyJobScope", () => {
  const tenantRow = (overrides: Record<string, unknown> = {}) => ({ id: "j1", idempotency_scope: "tenant:t1", scope: "tenant", tenant_id: "t1", scope_key: null, ...overrides })

  it("rewrites tenant:<tenant_id> using the row's tenant_id, including ids with ':'", () => {
    expect(rewriteLegacyJobScope(tenantRow())).toBe(tenantId("t1"))
    expect(rewriteLegacyJobScope(tenantRow({ idempotency_scope: "tenant:a:b:c", tenant_id: "a:b:c" }))).toBe(tenantId("a:b:c"))
  })

  it("rewrites the bare platform and system scopes with their scope key, defaulting a missing key", () => {
    const row = (scope: string, scopeKey: unknown) => ({ id: "j", idempotency_scope: scope, scope, tenant_id: null, scope_key: scopeKey })
    expect(rewriteLegacyJobScope(row("platform", null))).toBe(encodeExecutionScopeId({ kind: "platform", platformKey: "default" }))
    expect(rewriteLegacyJobScope(row("platform", "ops"))).toBe(encodeExecutionScopeId({ kind: "platform", platformKey: "ops" }))
    expect(rewriteLegacyJobScope(row("system", undefined))).toBe(encodeExecutionScopeId({ kind: "system", systemKey: "framework" }))
    expect(rewriteLegacyJobScope(row("system", "probe"))).toBe(encodeExecutionScopeId({ kind: "system", systemKey: "probe" }))
  })

  it("refuses a row whose columns disagree with its legacy scope, naming only the job id", () => {
    const refuse = (row: Record<string, unknown>) => {
      expect(() => rewriteLegacyJobScope(row)).toThrow(ConfigurationError)
      expect(() => rewriteLegacyJobScope(row)).toThrow(/^Job j1 has an idempotency scope that disagrees with its tenant_id and scope columns/)
    }
    refuse(tenantRow({ tenant_id: "t2" }))
    refuse(tenantRow({ tenant_id: null }))
    refuse(tenantRow({ tenant_id: undefined }))
    refuse(tenantRow({ scope: "platform" }))
    refuse(tenantRow({ idempotency_scope: "tenant:t1:extra" }))
    refuse(tenantRow({ idempotency_scope: "tenant:2:t1" }))
    refuse(tenantRow({ idempotency_scope: "tenant: ", tenant_id: " " }))
    refuse({ id: "j1", idempotency_scope: "platform", scope: "system", tenant_id: null, scope_key: null })
    refuse({ id: "j1", idempotency_scope: "platform", scope: "platform", tenant_id: "t1", scope_key: null })
    refuse({ id: "j1", idempotency_scope: "platform", scope: "platform", tenant_id: null, scope_key: "  " })
    refuse({ id: "j1", idempotency_scope: "other", scope: "other", tenant_id: null, scope_key: null })
  })
})

describe("options", () => {
  it("resolves the default, overridden, skipped and additional tables", () => {
    expect(legacyScopeTableNames({}, DEFAULTS)).toEqual({ idempotency: ["idempotency_receipts"], jobs: "jobs" })
    expect(legacyScopeTableNames({ tables: { idempotency: "my_idem", jobs: "my_jobs" }, additionalIdempotencyTables: ["extra"] }, DEFAULTS)).toEqual({ idempotency: ["my_idem", "extra"], jobs: "my_jobs" })
    expect(legacyScopeTableNames({ tables: { idempotency: null, jobs: null }, additionalIdempotencyTables: ["only"] }, DEFAULTS)).toEqual({ idempotency: ["only"], jobs: undefined })
  })

  it("rejects bad options", () => {
    expect(() => legacyScopeTableNames(null as never, DEFAULTS)).toThrow("legacy idempotency scope options must be an object")
    expect(() => legacyScopeTableNames({ tables: null as never }, DEFAULTS)).toThrow("legacy idempotency scope tables must be an object")
    expect(() => legacyScopeTableNames({ tables: { nope: "x" } as never }, DEFAULTS)).toThrow('Unknown legacy idempotency scope table "nope"')
    expect(() => legacyScopeTableNames({ tables: { "no pe!": "x" } as never }, DEFAULTS)).toThrow('Unknown legacy idempotency scope table "nope"')
    expect(() => legacyScopeTableNames({ additionalIdempotencyTables: "x" as never }, DEFAULTS)).toThrow("additionalIdempotencyTables must be an array of table names")
    expect(() => legacyScopeTableNames({ additionalIdempotencyTables: ["idempotency_receipts"] }, DEFAULTS)).toThrow("legacy idempotency scope tables must be distinct")
  })

  it("validates the batch size", () => {
    expect(legacyScopeBatchSize(undefined)).toBe(DEFAULT_LEGACY_SCOPE_BATCH_SIZE)
    expect(legacyScopeBatchSize(1)).toBe(1)
    expect(legacyScopeBatchSize(MAX_LEGACY_SCOPE_BATCH_SIZE)).toBe(MAX_LEGACY_SCOPE_BATCH_SIZE)
    for (const bad of [0, -1, 1.5, MAX_LEGACY_SCOPE_BATCH_SIZE + 1, Number.NaN, "10" as never]) expect(() => legacyScopeBatchSize(bad)).toThrow(/batchSize must be an integer from 1 to 5000/)
  })

  it("keys the check per datasource, and bare without one", () => {
    expect(legacyScopesCheckKey("primary")).toBe("framework-idempotency-scopes:primary")
    expect(legacyScopesCheckKey(undefined)).toBe("framework-idempotency-scopes")
  })
})

interface Call { readonly sql: string; readonly params: readonly unknown[] }

function scripted(handlers: { select?: (call: Call, index: number) => Record<string, unknown>[]; execute?: (call: Call, index: number) => number | Error }) {
  const selects: Call[] = []
  const executes: Call[] = []
  const dialect: LegacyScopeDialect = {
    label: "Test",
    placeholder: (index) => `$${index}`,
    column: (name) => `"${name}"`,
    select: async (sql, params) => { selects.push({ sql, params }); return handlers.select?.({ sql, params }, selects.length - 1) ?? [] },
    execute: async (sql, params) => {
      executes.push({ sql, params })
      const outcome = handlers.execute?.({ sql, params }, executes.length - 1) ?? 1
      if (outcome instanceof Error) throw outcome
      return outcome
    },
    classifyWriteError: (error) => (error instanceof Error && error.message === "unique" ? "collision" : error instanceof Error && error.message === "long" ? "too-long" : null),
  }
  return { dialect, selects, executes }
}

const plan = (overrides: Partial<LegacyScopePlan> = {}): LegacyScopePlan => ({
  idempotencyTables: [{ name: "idem", sql: '"s"."idem"' }], jobs: { name: "jobs", sql: '"s"."jobs"' }, batchSize: 2, ...overrides,
})

describe("migrateLegacyScopes", () => {
  it("reads batches by keyset, rewrites each row by (scope, key) and keeps the new scope's suffix", async () => {
    const pages = [
      [{ scope: "tenant:2:t1:a", key: "k1" }, { scope: "tenant:2:t1:b", key: "k2" }],
      [{ scope: "tenant:2:t2", key: "k3" }],
    ]
    const { dialect, selects, executes } = scripted({ select: (call, index) => (call.sql.includes('"s"."idem"') ? pages.shift() ?? [] : (index < 99 ? [] : [])) })
    const result = await migrateLegacyScopes(dialect, plan())
    expect(result).toEqual({ rewritten: 3, conflicts: 0, conflictSamples: [] })
    expect(selects[0]).toEqual({ sql: `SELECT "scope", "key" FROM "s"."idem" WHERE "scope" LIKE 'tenant:%' ORDER BY "scope", "key" LIMIT 2`, params: [] })
    expect(selects[1]).toEqual({ sql: `SELECT "scope", "key" FROM "s"."idem" WHERE "scope" LIKE 'tenant:%' AND ("scope", "key") > ($1, $2) ORDER BY "scope", "key" LIMIT 2`, params: ["tenant:2:t1:b", "k2"] })
    expect(executes.map((call) => call.sql)).toEqual(Array(3).fill('UPDATE "s"."idem" SET "scope" = $1 WHERE "scope" = $2 AND "key" = $3'))
    expect(executes.map((call) => call.params)).toEqual([
      [`${tenantId("t1")}:a`, "tenant:2:t1:a", "k1"],
      [`${tenantId("t1")}:b`, "tenant:2:t1:b", "k2"],
      [tenantId("t2"), "tenant:2:t2", "k3"],
    ])
  })

  it("reads jobs by id and rewrites by (id, legacy scope)", async () => {
    const pages = [
      [{ id: "a", tenant_id: "t1", scope: "tenant", scope_key: null, idempotency_scope: "tenant:t1" }, { id: "b", tenant_id: null, scope: "platform", scope_key: "ops", idempotency_scope: "platform" }],
      [{ id: "c", tenant_id: null, scope: "system", scope_key: null, idempotency_scope: "system" }],
    ]
    const { dialect, selects, executes } = scripted({ select: (call) => (call.sql.includes('"s"."jobs"') ? pages.shift() ?? [] : []) })
    const result = await migrateLegacyScopes(dialect, plan({ idempotencyTables: [] }))
    expect(result).toEqual({ rewritten: 3, conflicts: 0, conflictSamples: [] })
    expect(selects[0]).toEqual({ sql: `SELECT "id", "tenant_id", "scope", "scope_key", "idempotency_scope" FROM "s"."jobs" WHERE ("idempotency_scope" LIKE 'tenant:%' OR "idempotency_scope" IN ('platform', 'system')) ORDER BY "id" LIMIT 2`, params: [] })
    expect(selects[1]).toEqual({ sql: `SELECT "id", "tenant_id", "scope", "scope_key", "idempotency_scope" FROM "s"."jobs" WHERE ("idempotency_scope" LIKE 'tenant:%' OR "idempotency_scope" IN ('platform', 'system')) AND "id" > $1 ORDER BY "id" LIMIT 2`, params: ["b"] })
    expect(executes.map((call) => call.sql)).toEqual(Array(3).fill('UPDATE "s"."jobs" SET "idempotency_scope" = $1 WHERE "id" = $2 AND "idempotency_scope" = $3'))
    expect(executes.map((call) => call.params)).toEqual([
      [tenantId("t1"), "a", "tenant:t1"],
      [encodeExecutionScopeId({ kind: "platform", platformKey: "ops" }), "b", "platform"],
      [encodeExecutionScopeId({ kind: "system", systemKey: "framework" }), "c", "system"],
    ])
  })

  it("stops after a short page and skips a null jobs table", async () => {
    const { dialect, selects } = scripted({ select: () => [{ scope: "tenant:2:t1", key: "k" }] })
    await migrateLegacyScopes(dialect, plan({ batchSize: 5, jobs: undefined }))
    expect(selects).toHaveLength(1)
  })

  it("counts collisions, unparseable scopes and over-long scopes as conflicts and leaves them in place", async () => {
    const { dialect, executes } = scripted({
      select: (call) => (call.sql.includes('"s"."idem"') ? [
        { scope: "tenant:2:t1", key: "dup" }, { scope: "tenant:garbage", key: "bad" }, { scope: "tenant:2:t2", key: "long" }, { scope: "tenant:2:t3", key: "ok" },
      ] : []),
      execute: (call) => (call.params[2] === "dup" ? new Error("unique") : call.params[2] === "long" ? new Error("long") : 1),
    })
    const result = await migrateLegacyScopes(dialect, plan({ batchSize: 10 }))
    expect(result.rewritten).toBe(1)
    expect(result.conflicts).toBe(3)
    expect(result.conflictSamples).toEqual([
      { table: "idem", scope: "tenant:2:t1", key: "dup", reason: "collision" },
      { table: "idem", scope: "tenant:garbage", key: "bad", reason: "unparseable" },
      { table: "idem", scope: "tenant:2:t2", key: "long", reason: "too-long" },
    ])
    expect(executes).toHaveLength(3)
    expect(executes.every((call) => call.sql.startsWith("UPDATE"))).toBe(true)
  })

  it("counts a job collision with the job id as the key", async () => {
    const { dialect } = scripted({
      select: (call) => (call.sql.includes('"s"."jobs"') ? [{ id: "j9", tenant_id: "t1", scope: "tenant", scope_key: null, idempotency_scope: "tenant:t1" }] : []),
      execute: () => new Error("unique"),
    })
    const result = await migrateLegacyScopes(dialect, plan({ idempotencyTables: [] }))
    expect(result).toEqual({ rewritten: 0, conflicts: 1, conflictSamples: [{ table: "jobs", scope: "tenant:t1", key: "j9", reason: "collision" }] })
  })

  it("does not count a row that vanished meanwhile, and rethrows an unclassified write error", async () => {
    const vanished = scripted({ select: (call) => (call.sql.includes('"s"."idem"') ? [{ scope: "tenant:2:t1", key: "k" }] : []), execute: () => 0 })
    expect(await migrateLegacyScopes(vanished.dialect, plan())).toEqual({ rewritten: 0, conflicts: 0, conflictSamples: [] })
    const broken = scripted({ select: (call) => (call.sql.includes('"s"."idem"') ? [{ scope: "tenant:2:t1", key: "k" }] : []), execute: () => new Error("connection reset") })
    await expect(migrateLegacyScopes(broken.dialect, plan())).rejects.toThrow("connection reset")
  })

  it("refuses a job row whose columns disagree and rewrites nothing for it", async () => {
    const { dialect, executes } = scripted({ select: (call) => (call.sql.includes('"s"."jobs"') ? [{ id: "j1", tenant_id: "t2", scope: "tenant", scope_key: null, idempotency_scope: "tenant:t1" }] : []) })
    await expect(migrateLegacyScopes(dialect, plan({ idempotencyTables: [] }))).rejects.toThrow(/^Job j1 has an idempotency scope that disagrees/)
    expect(executes).toEqual([])
  })

  it("lists at most the first conflicts but counts all of them", async () => {
    const rows = Array.from({ length: MAX_REPORTED_CONFLICTS + 5 }, (_, index) => ({ scope: `tenant:garbage${index}`, key: "k" }))
    const { dialect } = scripted({ select: (call) => (call.sql.includes('"s"."idem"') ? rows : []) })
    const result = await migrateLegacyScopes(dialect, plan({ batchSize: 100, jobs: undefined }))
    expect(result.conflicts).toBe(MAX_REPORTED_CONFLICTS + 5)
    expect(result.conflictSamples).toHaveLength(MAX_REPORTED_CONFLICTS)
  })
})

describe("legacy scope probes", () => {
  it("probes each table with LIMIT 1 and the jobs table for the tenant: and bare platform and system values", async () => {
    const { dialect, selects } = scripted({})
    expect(await findLegacyScopeTables(dialect, plan())).toEqual([])
    expect(selects.map((call) => call.sql)).toEqual([
      `SELECT 1 AS present FROM "s"."idem" WHERE "scope" LIKE 'tenant:%' LIMIT 1`,
      `SELECT 1 AS present FROM "s"."jobs" WHERE "idempotency_scope" LIKE 'tenant:%' LIMIT 1`,
      `SELECT 1 AS present FROM "s"."jobs" WHERE "idempotency_scope" IN ('platform', 'system') LIMIT 1`,
    ])
  })

  it("names the tables that hold legacy rows, in the failure that points at migrateLegacyIdempotencyScopes", async () => {
    const present = (table: string) => (call: Call) => (call.sql.includes(`"s"."${table}"`) ? [{ present: 1 }] : [])
    const idemOnly = scripted({ select: present("idem") })
    expect(await findLegacyScopeTables(idemOnly.dialect, plan())).toEqual(["idem"])
    const jobsBare = scripted({ select: (call) => (call.sql.includes("IN ('platform'") ? [{ present: 1 }] : []) })
    expect(await findLegacyScopeTables(jobsBare.dialect, plan())).toEqual(["jobs"])
    const both = scripted({ select: () => [{ present: 1 }] })
    await expect(assertNoLegacyScopes(both.dialect, plan())).rejects.toThrow(ConfigurationError)
    await expect(assertNoLegacyScopes(both.dialect, plan())).rejects.toThrow('Test tables still hold idempotency scopes in the removed pre-0.5.0 encoding (idem, jobs). Fix: run migrateLegacyIdempotencyScopes once during a maintenance window, resolve the conflicts it reports, then start again')
    await expect(assertNoLegacyScopes(scripted({}).dialect, plan())).resolves.toBeUndefined()
  })

  it("skips a missing jobs table", async () => {
    const { dialect, selects } = scripted({})
    await findLegacyScopeTables(dialect, plan({ jobs: undefined }))
    expect(selects).toHaveLength(1)
  })
})
