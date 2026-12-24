import { withoutHoldGuard } from "./support/holdGuard"
import { describe, expect, it } from "vitest"
import { DrizzleD1SequenceStore } from "../drizzle-d1/drizzleSequenceStore"
import { DrizzleD1TemporalHistoryStore } from "../drizzle-d1/drizzleTemporalHistoryStore"
import { DrizzleD1WorkflowStore } from "../drizzle-d1/drizzleWorkflowStore"

const DAY = 86_400_000
interface Call { sql: string; binds: unknown[] }
/** A scripted D1: `run()` reports `changes[i]` for the i-th statement; `batch` runs them in order. */
function scripted(changes: readonly (number | undefined)[]) {
  const calls: Call[] = []
  let index = 0
  const db = {
    prepare(sql: string) {
      const call: Call = { sql, binds: [] }
      const statement = {
        bind(...binds: unknown[]) { call.binds = binds; calls.push(call); return statement },
        async run() { const value = changes[index++]; return { meta: value === undefined ? undefined : { changes: value } } },
        call,
      }
      return statement
    },
    async batch(statements: { run(): Promise<unknown> }[]) { const out: unknown[] = []; for (const statement of statements) out.push(await statement.run()); return out },
  }
  return { db: db as never, calls }
}

describe("D1 history retention", () => {
  it("sequence prune binds name, period and limit and reports the changed rows", async () => {
    const { db, calls } = scripted([4])
    expect(await new DrizzleD1SequenceStore(db).prune({ name: "inv", beforePeriod: "2026-03", limit: 9 })).toEqual({ deleted: 4 })
    expect(calls).toHaveLength(1)
    expect(withoutHoldGuard(calls[0]!.sql)).toContain("DELETE FROM framework_sequences WHERE (scope_id, name, period) IN (SELECT scope_id, name, period FROM framework_sequences WHERE name = ? AND period < ? LIMIT ?)")
    expect(calls[0]!.binds).toEqual(["inv", "2026-03", 9])
  })
  it("sequence prune reports zero when the driver gives no change count, and validates first", async () => {
    const none = scripted([undefined])
    expect(await new DrizzleD1SequenceStore(none.db).prune({ name: "inv", beforePeriod: "2026-03", limit: 9 })).toEqual({ deleted: 0 })
    await expect(new DrizzleD1SequenceStore(none.db).prune({ name: "", beforePeriod: "2026-03", limit: 9 })).rejects.toThrow()
    expect(none.calls).toHaveLength(1)
  })
  it("temporal prune: revisions first; snapshots only with the remaining budget", async () => {
    const full = scripted([5])
    expect(await new DrizzleD1TemporalHistoryStore(full.db).prune({ olderThanMs: DAY, limit: 5 })).toEqual({ deleted: 5 })
    expect(full.calls).toHaveLength(1)
    expect(full.calls[0]!.sql).toMatch(/^DELETE FROM framework_temporal_revisions WHERE/)
    expect(full.calls[0]!.sql).toContain("x.revision <= f.revision")
    expect(full.calls[0]!.sql).toContain("NOT EXISTS (SELECT 1 FROM framework_temporal_snapshots n")
    expect(full.calls[0]!.sql).toContain("unixepoch('subsec')*1000")
    expect(full.calls[0]!.binds).toEqual([DAY, DAY, 5])
    const partial = scripted([2, 1])
    expect(await new DrizzleD1TemporalHistoryStore(partial.db).prune({ olderThanMs: DAY, limit: 5 })).toEqual({ deleted: 3 })
    expect(partial.calls.map((c) => /^DELETE FROM (\w+)/.exec(c.sql)![1])).toEqual(["framework_temporal_revisions", "framework_temporal_snapshots"])
    expect(partial.calls[1]!.sql).toContain("x.revision < f.revision")
    expect(partial.calls[1]!.binds).toEqual([DAY, DAY, 3])
  })
  it("temporal prune counts a missing change count as zero and validates the window", async () => {
    const none = scripted([undefined, undefined])
    expect(await new DrizzleD1TemporalHistoryStore(none.db).prune({ olderThanMs: DAY, limit: 5 })).toEqual({ deleted: 0 })
    expect(none.calls).toHaveLength(2)
    await expect(new DrizzleD1TemporalHistoryStore(none.db).prune({ olderThanMs: 0, limit: 5 })).rejects.toThrow()
    expect(none.calls).toHaveLength(2)
  })
  it("workflow instance prune deletes signals and instances in one batch of finished, childless, leaf-first rows", async () => {
    const { db, calls } = scripted([7, 3])
    expect(await new DrizzleD1WorkflowStore(db).pruneInstances({ olderThanMs: 2 * DAY, limit: 8 })).toEqual({ deleted: 3 })
    expect(calls).toHaveLength(2)
    expect(calls[0]!.sql).toMatch(/^DELETE FROM framework_workflow_signals WHERE instance_id IN \(SELECT id FROM \(SELECT id,updated_at_ms FROM \(SELECT w\.id,w\.updated_at_ms FROM framework_workflows w/)
    expect(calls[1]!.sql).toMatch(/^DELETE FROM framework_workflows WHERE id IN \(SELECT id FROM \(SELECT id,updated_at_ms FROM \(SELECT w\.id,w\.updated_at_ms/)
    for (const call of calls) {
      // One ordered, limited read per finished status, then the oldest `limit` of them: a batch reads about its size, not the backlog.
      for (const status of ["succeeded", "failed", "cancelled", "compensation_failed"]) expect(call.sql).toContain(`w.status='${status}'`)
      expect(call.sql.match(/ UNION ALL /g)).toHaveLength(3)
      expect(call.sql.match(/ORDER BY w\.updated_at_ms,w\.id LIMIT \?/g)).toHaveLength(4)
      expect(call.sql).toMatch(/\) ORDER BY updated_at_ms,id LIMIT \?\)$/)
      expect(call.sql).toContain("p.status NOT IN ('succeeded','failed','cancelled','compensation_failed')")
      expect(call.sql).toContain("NOT EXISTS (SELECT 1 FROM framework_workflows c WHERE c.parent_id=w.id)")
      expect(call.sql).not.toContain("parent_id IS NULL OR")
      expect(call.binds).toEqual([2 * DAY, 8, 2 * DAY, 8, 2 * DAY, 8, 2 * DAY, 8, 8])
    }
  })
  it("workflow instance prune reports zero without a change count and refuses short windows", async () => {
    const { db, calls } = scripted([undefined, undefined])
    expect(await new DrizzleD1WorkflowStore(db).pruneInstances({ olderThanMs: DAY, limit: 8 })).toEqual({ deleted: 0 })
    await expect(new DrizzleD1WorkflowStore(db).pruneInstances({ olderThanMs: DAY - 1, limit: 8 })).rejects.toThrow()
    expect(calls).toHaveLength(2)
  })
})
