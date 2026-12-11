import { describe, expect, it } from "vitest"
import { ConfigurationError } from "../../domain/errors"
import { createRetentionRunner } from "../retentionRunner"
import { assertionRetentionPrune } from "../retentionPrunes"

const HOUR = 3_600_000

function guardStore(ages: number[]) {
  const calls: { olderThanMs: number; limit: number; signal?: AbortSignal }[] = []
  let rows = [...ages]
  return {
    calls,
    get rows() { return rows },
    async prune(request: { olderThanMs: number; limit?: number }, io?: { signal?: AbortSignal }) {
      const limit = request.limit ?? 1000
      calls.push({ olderThanMs: request.olderThanMs, limit, ...(io?.signal ? { signal: io.signal } : {}) })
      const victims = rows.map((age, index) => ({ age, index })).filter((row) => row.age > request.olderThanMs).slice(0, limit)
      rows = rows.filter((_, index) => !victims.some((victim) => victim.index === index))
      return { deleted: victims.length }
    },
  }
}

describe("assertion retention prune", () => {
  it("is named assertions by default and keeps the audit prune's window and batch rules", () => {
    const prune = assertionRetentionPrune(guardStore([]), { olderThanMs: HOUR })
    expect(prune.name).toBe("assertions")
    expect(prune.limit).toBe(1000)
    expect(assertionRetentionPrune(guardStore([]), { olderThanMs: HOUR, limit: 7, name: "guards-hourly" })).toMatchObject({ name: "guards-hourly", limit: 7 })
  })

  it("fails closed on a missing, non-positive or fractional window and on a bad limit, without calling the store", () => {
    const store = guardStore([2 * HOUR])
    for (const options of [{ olderThanMs: 0 }, { olderThanMs: -1 }, { olderThanMs: 1.5 }, { olderThanMs: HOUR, limit: 0 }, { olderThanMs: HOUR, limit: 10_001 }]) {
      expect(() => assertionRetentionPrune(store, options as never), JSON.stringify(options)).toThrow(ConfigurationError)
    }
    expect(store.calls).toHaveLength(0)
    expect(store.rows).toEqual([2 * HOUR])
  })

  it("passes its window and batch size to the store, and the runner stops when a batch is not full", async () => {
    const store = guardStore([2 * HOUR, 2 * HOUR, 2 * HOUR, 10])
    const runner = createRetentionRunner({ prunes: [assertionRetentionPrune(store, { olderThanMs: HOUR, limit: 2 })] })
    const report = await runner.run()
    expect(store.calls.every((call) => call.olderThanMs === HOUR && call.limit === 2)).toBe(true)
    expect(report).toMatchObject({ ok: true, complete: true, deleted: 3 })
    expect(report.prunes[0]).toMatchObject({ name: "assertions", deleted: 3, batches: 2, stoppedBy: "drained" })
    expect(store.rows).toEqual([10])
  })

  it("hands the runner's stop signal to the store", async () => {
    const store = guardStore([2 * HOUR])
    const controller = new AbortController()
    controller.abort()
    const report = await createRetentionRunner({ prunes: [assertionRetentionPrune(store, { olderThanMs: HOUR })] }).run({ signal: controller.signal })
    expect(report.prunes[0]).toMatchObject({ deleted: 0, stoppedBy: "aborted" })
    expect(store.calls).toHaveLength(0)
  })
})
