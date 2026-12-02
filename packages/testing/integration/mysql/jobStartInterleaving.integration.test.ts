import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { jobFence } from "../../src/fence-fixtures"
import type { Pool } from "mysql2/promise"
import { DrizzleMySqlJobStore } from "@xonava/adapters/drizzle-mysql"
import { openMySqlReserveStartFixture } from "./reserveStartFixture.js"

const SYSTEM = { scope: "system" as const }
const SCOPE = { kind: "system" as const, systemKey: "framework" }
const NOW = new Date("2030-06-01T01:00:00.000Z")
/** Long enough for a competing statement to commit if nothing blocks it, short enough to keep the test quick. */
const SETTLE_MS = 250

type Query = (sql: string, params?: unknown[]) => Promise<unknown>
type Connection = { query: Query } & Record<string, unknown>

/**
 * Scripted interleaving: right after the statement that counts the attempt returns, `competitor` is started (not awaited,
 * so it may block on a row lock) and given time to finish before the start continues. A store that reads the started row
 * back in a separate, later statement sees the competitor's write and misreports the start; one that reads it back under
 * the lock of its own UPDATE answers before the competitor can run.
 */
function interleaved(pool: Pool, competitor: () => Promise<unknown>): { pool: Pool; fired: () => Promise<unknown> } {
  let fired: Promise<unknown> | undefined
  const isStartUpdate = (sql: unknown): boolean => typeof sql === "string" && /SET attempt=attempt\+1,started_at/.test(sql)
  const after = async (sql: unknown, result: unknown): Promise<unknown> => {
    if (isStartUpdate(sql) && fired === undefined) { fired = competitor(); await new Promise((resolve) => setTimeout(resolve, SETTLE_MS)) }
    return result
  }
  const wrapConnection = (connection: Connection): Connection => new Proxy(connection, {
    get: (target, key) => key === "query" ? async (sql: string, params?: unknown[]) => after(sql, await target.query(sql, params)) : Reflect.get(target, key),
  })
  const wrapped = new Proxy(pool, {
    get: (target, key) => {
      if (key === "query") return async (sql: string, params?: unknown[]) => after(sql, await target.query(sql, params))
      if (key === "getConnection") return async () => wrapConnection(await target.getConnection() as unknown as Connection)
      const value = Reflect.get(target, key) as unknown
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value
    },
  })
  return { pool: wrapped, fired: async () => fired }
}

for (const history of ["required", "best_effort"] as const) {
  describe(`MySQL job start read-back under a scripted interleaving (${history})`, () => {
    const fixture = openMySqlReserveStartFixture(history)
    beforeAll(async () => { await fixture.createDatabase() })
    afterAll(async () => { await fixture.close(); await fixture.dropDatabase() })

    const reserve = async (): Promise<{ id: string; token: string }> => {
      await fixture.reset()
      const job = await fixture.store.enqueue({ requester: SYSTEM, job: { executionScope: SCOPE, jobType: "start-interleave", jobVersion: 1, payload: {}, runAt: new Date(NOW.getTime() - 1000), maxAttempts: 2 } })
      const [reserved] = await fixture.store.claimDue({ requester: SYSTEM, workerId: "w1", leaseDurationMs: 3_600_000, limit: 1, now: NOW })
      return { id: job.id, token: reserved!.claimToken! }
    }

    it("a release that commits right after the start is counted does not turn the applied start into INVALID_STATE", async () => {
      const { id, token } = await reserve()
      const { pool, fired } = interleaved(fixture.pool, () => fixture.store.release!({ jobId: id, fence: jobFence(id, "w1", token), nextAttemptAt: new Date(NOW.getTime() + 60_000), reason: "handed back" }))
      const store = new DrizzleMySqlJobStore(pool, { executionHistory: history })
      const started = await store.start!({ jobId: id, fence: jobFence(id, "w1", token), now: NOW })
      // Serial order: start, then release. The start applied and returns the row it started.
      expect(started).toMatchObject({ applied: true, job: { id, currentAttempt: 1, reserved: false, claimToken: token } })
      expect(await fired(), "the release ran after the start").toMatchObject({ applied: true })
      // The release saw a started attempt, so it handed that attempt back.
      expect(await fixture.row(id)).toMatchObject({ status: "retrying", attempts: 0, claimToken: null })
    })

    it("a cancel that commits right after the start is counted does not turn the applied start into INVALID_STATE", async () => {
      const { id, token } = await reserve()
      const { pool, fired } = interleaved(fixture.pool, () => fixture.store.cancel({ jobId: id, requester: SYSTEM, reason: "race" }))
      const store = new DrizzleMySqlJobStore(pool, { executionHistory: history })
      const started = await store.start!({ jobId: id, fence: jobFence(id, "w1", token), now: NOW })
      expect(started).toMatchObject({ applied: true, job: { id, currentAttempt: 1, claimToken: token } })
      expect(await fired()).toMatchObject({ applied: true })
      expect(await fixture.row(id)).toMatchObject({ status: "cancelled", attempts: 1 })
      expect(await fixture.history(id)).toEqual([{ attempt: 1, workerId: "cancellation", status: "cancelled" }])
    })
  })
}
