import { describe, expect, it } from "vitest"
import { DrizzlePgWorkflowStore } from "../drizzle-pg/drizzleWorkflowStore"
import { DrizzlePgTemporalHistoryStore } from "../drizzle-pg/drizzleTemporalHistoryStore"
import { DrizzlePgSequenceStore } from "../drizzle-pg/drizzleSequenceStore"
import { DrizzleMySqlWorkflowStore } from "../drizzle-mysql/drizzleWorkflowStore"
import { DrizzleMySqlTemporalHistoryStore } from "../drizzle-mysql/drizzleTemporalHistoryStore"
import { DrizzleMySqlSequenceStore } from "../drizzle-mysql/drizzleSequenceStore"
import { createScriptedMySqlPool, createScriptedPgPool } from "./support/scriptedPool"

const DAY = 86_400_000
const sq = (sql: string) => sql.replace(/\s+/g, " ").replace(/`/g, "")
const deadlock = Object.assign(new Error("deadlock"), { code: "ER_LOCK_DEADLOCK", errno: 1213 })

describe("PostgreSQL history retention", () => {
  it("prunes workflow instances in one statement with the window and limit as parameters", async () => {
    const pg = createScriptedPgPool(() => [{ deleted: 3 }])
    const result = await new DrizzlePgWorkflowStore(pg.pool, { schema: "s1" }).pruneInstances({ olderThanMs: 2 * DAY, limit: 7 })
    expect(result).toEqual({ deleted: 3 })
    expect(pg.calls).toHaveLength(1)
    expect(pg.calls[0]!.params).toEqual([2 * DAY, 7])
    const sql = sq(pg.calls[0]!.sql)
    for (const status of ["succeeded", "failed", "cancelled", "compensation_failed"]) expect(sql).toContain(`'${status}'`)
    expect(sql).not.toContain("'running'")
    expect(sql).toContain("s1.workflows")
    expect(sql).toContain("FOR UPDATE SKIP LOCKED")
    expect(sql).toContain("workflow_signals")
  })
  it("refuses a window under 24 hours and an invalid limit before any query", async () => {
    const pg = createScriptedPgPool(() => [])
    const store = new DrizzlePgWorkflowStore(pg.pool)
    await expect(store.pruneInstances({ olderThanMs: DAY - 1, limit: 1 })).rejects.toThrow()
    await expect(store.pruneInstances({ olderThanMs: DAY, limit: 0 })).rejects.toThrow()
    await expect(store.pruneInstances({ olderThanMs: Number.NaN, limit: 1 })).rejects.toThrow()
    expect(pg.calls).toHaveLength(0)
  })
  it("deletes temporal revisions first and only touches snapshots when budget remains", async () => {
    const full = createScriptedPgPool(() => [{ deleted: 5 }])
    expect(await new DrizzlePgTemporalHistoryStore(full.pool).prune({ olderThanMs: DAY, limit: 5 })).toEqual({ deleted: 5 })
    expect(full.calls).toHaveLength(1)
    expect(sq(full.calls[0]!.sql)).toContain("temporal_revisions")
    const partial = createScriptedPgPool(({ sql }) => [{ deleted: sql.includes("DELETE FROM public.temporal_revisions") ? 2 : 1 }])
    expect(await new DrizzlePgTemporalHistoryStore(partial.pool).prune({ olderThanMs: DAY, limit: 5 })).toEqual({ deleted: 3 })
    expect(partial.calls.map((c) => /DELETE FROM public\.(\w+)/.exec(sq(c.sql))![1])).toEqual(["temporal_revisions", "temporal_snapshots"])
    expect(partial.calls.every((c) => c.params[0] === DAY)).toBe(true)
    expect(partial.calls[0]!.params[1]).toBe(5)
    expect(partial.calls[1]!.params[1]).toBe(3)
  })
  it("rejects invalid temporal windows", async () => {
    const pg = createScriptedPgPool(() => [])
    await expect(new DrizzlePgTemporalHistoryStore(pg.pool).prune({ olderThanMs: 0, limit: 1 })).rejects.toThrow()
    expect(pg.calls).toHaveLength(0)
  })
  it("prunes one sequence name before a period", async () => {
    const pg = createScriptedPgPool(() => [{ deleted: 4 }])
    expect(await new DrizzlePgSequenceStore(pg.pool).prune({ name: "inv", beforePeriod: "2026-03", limit: 9 })).toEqual({ deleted: 4 })
    expect(pg.calls[0]!.params).toEqual(["inv", "2026-03", 9])
    await expect(new DrizzlePgSequenceStore(pg.pool).prune({ name: "", beforePeriod: "2026-03", limit: 9 })).rejects.toThrow()
    expect(pg.calls).toHaveLength(1)
  })
})

describe("MySQL history retention", () => {
  it("deletes signals then instances in one transaction", async () => {
    const my = createScriptedMySqlPool(({ sql }) => sql.startsWith("SELECT") ? [{ id: "a" }, { id: "b" }] : { affectedRows: 2 })
    const pool = my.pool as never
    expect(await new DrizzleMySqlWorkflowStore(pool).pruneInstances({ olderThanMs: DAY, limit: 10 })).toEqual({ deleted: 2 })
    expect(my.events).toEqual(["begin", "commit", "release"])
    const sql = my.calls.map((c) => sq(c.sql))
    expect(sql[0]).toContain("FOR UPDATE SKIP LOCKED")
    expect(sql[0]).toContain("LIMIT 10")
    expect(my.calls[0]!.params).toEqual([DAY])
    expect(sql[1]).toContain("DELETE FROM workflow_signals")
    expect(sql[2]).toContain("DELETE FROM workflows")
    expect(my.calls[1]!.params).toEqual([["a", "b"]])
  })
  it("deletes nothing and skips the deletes when no instance is eligible", async () => {
    const my = createScriptedMySqlPool(() => [])
    expect(await new DrizzleMySqlWorkflowStore(my.pool as never).pruneInstances({ olderThanMs: DAY, limit: 10 })).toEqual({ deleted: 0 })
    expect(my.calls).toHaveLength(1)
  })
  it("retries a deadlock with a rollback and gives up after the budget", async () => {
    let first = true
    const retry = createScriptedMySqlPool(({ sql }) => { if (sql.startsWith("SELECT") && first) { first = false; throw deadlock } return sql.startsWith("SELECT") ? [] : { affectedRows: 0 } })
    expect(await new DrizzleMySqlWorkflowStore(retry.pool as never).pruneInstances({ olderThanMs: DAY, limit: 1 })).toEqual({ deleted: 0 })
    expect(retry.events).toEqual(["begin", "rollback", "release", "begin", "commit", "release"])
    const always = createScriptedMySqlPool(() => { throw deadlock })
    await expect(new DrizzleMySqlWorkflowStore(always.pool as never).pruneInstances({ olderThanMs: DAY, limit: 1 })).rejects.toBe(deadlock)
    const other = createScriptedMySqlPool(() => { throw new Error("boom") })
    await expect(new DrizzleMySqlWorkflowStore(other.pool as never).pruneInstances({ olderThanMs: DAY, limit: 1 })).rejects.toThrow("boom")
    expect(other.calls).toHaveLength(1)
  })
  it("refuses short windows before connecting", async () => {
    const my = createScriptedMySqlPool(() => [])
    await expect(new DrizzleMySqlWorkflowStore(my.pool as never).pruneInstances({ olderThanMs: 1, limit: 1 })).rejects.toThrow()
    expect(my.calls).toHaveLength(0)
    expect(my.events).toEqual([])
  })
  it("temporal prune: revisions first, snapshots with the remaining budget, deadlock retried", async () => {
    const full = createScriptedMySqlPool(() => ({ affectedRows: 4 }))
    expect(await new DrizzleMySqlTemporalHistoryStore(full.pool as never).prune({ olderThanMs: DAY, limit: 4 })).toEqual({ deleted: 4 })
    expect(full.calls).toHaveLength(1)
    const partial = createScriptedMySqlPool(({ sql }) => ({ affectedRows: sq(sql).startsWith("DELETE t FROM temporal_revisions") ? 1 : 2 }))
    expect(await new DrizzleMySqlTemporalHistoryStore(partial.pool as never).prune({ olderThanMs: DAY, limit: 4 })).toEqual({ deleted: 3 })
    expect(partial.calls.map((c) => c.params)).toEqual([[DAY, 4], [DAY, 3]])
    let n = 0
    const flaky = createScriptedMySqlPool(() => { if (n++ < 2) throw deadlock; return { affectedRows: 0 } })
    expect(await new DrizzleMySqlTemporalHistoryStore(flaky.pool as never).prune({ olderThanMs: DAY, limit: 4 })).toEqual({ deleted: 0 })
    const dead = createScriptedMySqlPool(() => { throw deadlock })
    await expect(new DrizzleMySqlTemporalHistoryStore(dead.pool as never).prune({ olderThanMs: DAY, limit: 4 })).rejects.toBe(deadlock)
    expect(dead.calls).toHaveLength(6)
  })
  it("sequence prune binds name, period and limit and retries deadlocks", async () => {
    const my = createScriptedMySqlPool(() => ({ affectedRows: 6 }))
    expect(await new DrizzleMySqlSequenceStore(my.pool as never).prune({ name: "inv", beforePeriod: "2026-03", limit: 9 })).toEqual({ deleted: 6 })
    expect(my.calls[0]!.params).toEqual(["inv", "2026-03", 9])
    let n = 0
    const flaky = createScriptedMySqlPool(() => { if (n++ === 0) throw deadlock; return { affectedRows: 1 } })
    expect(await new DrizzleMySqlSequenceStore(flaky.pool as never).prune({ name: "inv", beforePeriod: "2026-03", limit: 9 })).toEqual({ deleted: 1 })
    const dead = createScriptedMySqlPool(() => { throw deadlock })
    await expect(new DrizzleMySqlSequenceStore(dead.pool as never).prune({ name: "inv", beforePeriod: "2026-03", limit: 9 })).rejects.toBe(deadlock)
    expect(dead.calls).toHaveLength(6)
  })
})
