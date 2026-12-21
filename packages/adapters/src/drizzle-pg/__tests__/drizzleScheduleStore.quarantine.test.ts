import { describe, expect, it } from "vitest"
import { getTableColumns } from "drizzle-orm"
import { boolean, integer, pgTable, text, timestamp } from "drizzle-orm/pg-core"
import { ConfigurationError, ValidationError } from "@xonava/core/domain"
import { createDrizzleScheduleStore, type DrizzleScheduleStoreConfig } from "../drizzleScheduleStore"
import { createScriptedDb, renderSql, type ScriptedHandler, type ScriptedOp } from "../../__tests__/support/scriptedDb"

const NOW = new Date("2026-03-01T10:00:00.000Z")
const schedules = pgTable("schedules", {
  id: text("id").primaryKey(), jobType: text("job_type"), jobVersion: integer("job_version"), tenantId: text("tenant_id"), scope: text("scope"), scopeKey: text("scope_key"), payload: text("payload"),
  cronExpression: text("cron_expression"), timezone: text("timezone"), enabled: boolean("enabled"), overlapPolicy: text("overlap_policy"), misfirePolicy: text("misfire_policy"),
  nextRunAt: timestamp("next_run_at"), lastRunAt: timestamp("last_run_at"), lastStatus: text("last_status"), lastError: text("last_error"), leaseOwner: text("lease_owner"),
  leaseExpiresAt: timestamp("lease_expires_at"), claimToken: text("claim_token"), failureCount: integer("failure_count"),
  quarantinedAt: timestamp("quarantined_at"), quarantineReason: text("quarantine_reason"),
})
const allColumns = getTableColumns(schedules) as Record<string, unknown>
const withoutQuarantine = (): Record<string, unknown> => Object.fromEntries(Object.entries(allColumns).filter(([key]) => !key.startsWith("quarantine")))
const scheduleRow = (overrides: Record<string, unknown> = {}) => ({
  id: "s1", scope: "system", scopeKey: null, jobType: "report", jobVersion: 1, tenantId: null, payload: "{}", cronExpression: "0 * * * *", timezone: "UTC",
  overlapPolicy: "skip", misfirePolicy: "fire_now", nextRunAt: NOW, lastRunAt: null, lastStatus: "failed", claimToken: "ct", failureCount: 0, ...overrides,
})
const affected = (rowCount: number) => ({ rowCount })
const norm = (sql: string | undefined) => (sql ?? "").replace(/\s+/g, " ")
const claimArgs = { workerId: "w1", limit: 5, leaseDurationMs: 60_000, now: NOW }
const isQuarantine = (op: ScriptedOp) => op.kind === "update" && (op.set as Record<string, unknown>).quarantineReason !== undefined

function build(handler: ScriptedHandler, columns: Record<string, unknown> = allColumns) {
  const scripted = createScriptedDb("pg", handler)
  const store = createDrizzleScheduleStore(scripted.db as never, { schedulesTable: schedules as never, columnMap: { schedules: columns as never } })
  return { store, ops: scripted.ops }
}
/** A scan that finds `rows`, claims that win every race, and a re-read that returns the rows as running. */
const responder = (rows: Record<string, unknown>[], quarantineAffected = 1): ScriptedHandler => (op) => {
  if (op.kind === "update" && op.returning) return rows.map((row) => ({ ...row, lastStatus: "running", "~leaseHeld": true }))
  if (op.kind === "update") return affected(isQuarantine(op) ? quarantineAffected : 1)
  return rows
}

describe("PostgreSQL schedule quarantine", () => {
  it("never scans or claims a quarantined schedule", async () => {
    const { store, ops } = build(responder([scheduleRow()]))
    await store.claimDueSchedules(claimArgs)
    expect(norm(ops[0]!.where!.sql)).toContain('"schedules"."quarantined_at" is null')
    expect(norm(ops[1]!.where!.sql)).toContain('"schedules"."quarantined_at" is null')
  })

  it("quarantines a row whose scope cannot be decoded, releasing the lease it just took, and claims the rest", async () => {
    const reported: Array<{ scheduleId: string; reason: string }> = []
    const { store, ops } = build(responder([scheduleRow({ id: "a" }), scheduleRow({ id: "bad", scope: "bogus", lastStatus: "failed" }), scheduleRow({ id: "c", scope: "tenant", tenantId: null }), scheduleRow({ id: "d" })]))
    const claims = await store.claimDueSchedules({ ...claimArgs, onQuarantined: (entry) => { reported.push(entry) } })
    expect(claims.map((claim) => claim.scheduleId)).toEqual(["a", "d"])
    expect(reported).toEqual([{ scheduleId: "bad", reason: "invalid_scope" }, { scheduleId: "c", reason: "invalid_scope" }])
    const quarantines = ops.filter(isQuarantine)
    expect(quarantines).toHaveLength(2)
    const [first] = quarantines
    expect(Object.keys(first!.set as object)).toEqual(["quarantinedAt", "quarantineReason", "lastStatus", "leaseOwner", "claimToken", "leaseExpiresAt"])
    expect(first!.set).toMatchObject({ quarantineReason: "invalid_scope", lastStatus: "failed", leaseOwner: null, claimToken: null, leaseExpiresAt: null })
    expect(renderSql("pg", (first!.set as Record<string, unknown>).quarantinedAt)).toEqual({ sql: "now()", params: [] })
    expect(norm(first!.where!.sql)).toBe('("schedules"."id" = $1 and "schedules"."claim_token" = $2)')
    expect(first!.where!.params).toEqual(["bad", expect.any(String)])
  })

  it("restores a missing prior status as null", async () => {
    const { store, ops } = build(responder([scheduleRow({ id: "bad", scope: null, lastStatus: null })]))
    await store.claimDueSchedules(claimArgs)
    expect(ops.find(isQuarantine)!.set).toMatchObject({ lastStatus: null })
  })

  it("does not report a quarantine whose fenced write lost the row", async () => {
    const reported: string[] = []
    const { store } = build(responder([scheduleRow({ id: "bad", scope: "bogus" })], 0))
    await expect(store.claimDueSchedules({ ...claimArgs, onQuarantined: (entry) => { reported.push(entry.scheduleId) } })).resolves.toEqual([])
    expect(reported).toEqual([])
  })

  it("does not let a throwing observer fail the claim", async () => {
    const { store } = build(responder([scheduleRow({ id: "bad", scope: "bogus" }), scheduleRow({ id: "ok" })]))
    await expect(store.claimDueSchedules({ ...claimArgs, onQuarantined: () => { throw new Error("observer down") } })).resolves.toHaveLength(1)
  })

  it("keeps failing the claim for a corrupt row that is not a scope problem", async () => {
    await expect(build(responder([scheduleRow({ failureCount: -1 })])).store.claimDueSchedules(claimArgs)).rejects.toThrow("missing or invalid failure_count")
  })

  it("refuses at construction a column map without the quarantine columns (required since 0.5.0)", () => {
    expect(() => build(() => affected(1), withoutQuarantine())).toThrow(new ConfigurationError("Schedule store is missing the required 'quarantinedAt' column in its column map, so schedules could not be stored. Fix: map 'quarantinedAt' to a table column (see the reference schema)."))
    for (const key of ["quarantinedAt", "quarantineReason"]) {
      const partial = Object.fromEntries(Object.entries(allColumns).filter(([name]) => name !== key))
      expect(() => build(() => affected(1), partial), key).toThrow(new ConfigurationError(`Schedule store is missing the required '${key}' column in its column map, so schedules could not be stored. Fix: map '${key}' to a table column (see the reference schema).`))
    }
  })

  it("types the quarantine columns as required in the column map", () => {
    // @ts-expect-error a column map without quarantinedAt and quarantineReason is no longer a valid schedule column map
    const withoutColumns: DrizzleScheduleStoreConfig["columnMap"] = { schedules: {} }
    expect(withoutColumns.schedules).toEqual({})
  })

  it("clears a quarantine, reporting whether a quarantined row was found", async () => {
    const { store, ops } = build(() => affected(1))
    await expect(store.clearScheduleQuarantine("bad")).resolves.toBe(true)
    expect(ops[0]!.set).toEqual({ quarantinedAt: null, quarantineReason: null })
    expect(norm(ops[0]!.where!.sql)).toBe('("schedules"."id" = $1 and "schedules"."quarantined_at" is not null)')
    expect(ops[0]!.where!.params).toEqual(["bad"])
    await expect(build(() => affected(0)).store.clearScheduleQuarantine("ok")).resolves.toBe(false)
  })
})
