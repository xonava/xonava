import { expect, it } from "vitest"
import { jobFence } from "../../src/fence-fixtures"
import type { JobStore, StoredJob } from "@xonava/core/execution"
import type { ReserveStartFixture } from "./reserveStartFixture.js"

const SYSTEM = { scope: "system" as const }
const SCOPE = { kind: "system" as const, systemKey: "framework" }
const HOUR = 3_600_000
const T0 = new Date("2030-06-01T00:00:00.000Z")
const NOW = new Date("2030-06-01T01:00:00.000Z")

/**
 * Reserve versus start on a real database, under contention (docs/spec/execution.md, "Reservation and start"):
 * concurrent claimers never reserve one job twice, concurrent starts of one reservation count one attempt, a start racing
 * a lease lapse or a cancel leaves a state the counters explain, and rows an older release left running keep working.
 */
export function defineReserveStartRaces(name: string, fixture: () => ReserveStartFixture): void {
  const store = (): JobStore => fixture().store
  const enqueue = async (count: number, overrides: { maxAttempts?: number; partitionKey?: string } = {}): Promise<string[]> => {
    const ids: string[] = []
    for (let index = 0; index < count; index++) {
      const job = await store().enqueue({ requester: SYSTEM, job: { executionScope: SCOPE, jobType: "reserve-start", jobVersion: 1, payload: { index }, runAt: new Date(T0.getTime() + index), ...overrides } })
      ids.push(job.id)
    }
    return ids
  }
  const claim = (workerId: string, limit = 1, leaseDurationMs = HOUR): Promise<StoredJob[]> => store().claimDue({ requester: SYSTEM, workerId, leaseDurationMs, limit, now: NOW })
  const start = (job: StoredJob, workerId: string) => store().start!({ jobId: job.id, fence: jobFence(job.id, workerId, job.claimToken!), now: NOW })
  const label = (): string => name

  it(`concurrent claimers reserve every job at most once and count no attempt (${label()})`, async () => {
    await fixture().reset()
    const ids = await enqueue(12)
    const batches = await Promise.all(["w1", "w2", "w3", "w4", "w5", "w6"].map((worker) => claim(worker, 3)))
    const claimed = batches.flat()
    expect(new Set(claimed.map((job) => job.id)).size, "no job is reserved by two claimers").toBe(claimed.length)
    expect(claimed.length).toBeGreaterThan(0)
    for (const job of claimed) expect(job, job.id).toMatchObject({ reserved: true, currentAttempt: 0, startedAt: null })
    for (const id of ids) {
      const row = await fixture().row(id)
      expect(row.attempts, id).toBe(0)
      if (claimed.some((job) => job.id === id)) expect(row, id).toMatchObject({ status: "running", startedAt: null })
    }
    // Nothing was started, so nothing may complete.
    for (const job of claimed) expect(await store().markSucceeded({ jobId: job.id, fence: job.fence!, attempt: 0 })).toMatchObject({ applied: false, reason: "fenced-out" })
  })

  it(`concurrent starts of one reservation count exactly one attempt (${label()})`, async () => {
    await fixture().reset()
    await enqueue(1)
    const [reserved] = await claim("w1")
    const results = await Promise.all(Array.from({ length: 8 }, () => start(reserved!, "w1")))
    expect(results.filter((result) => result.applied)).toHaveLength(1)
    for (const result of results.filter((entry) => !entry.applied)) expect(result).toEqual({ applied: false, reason: "INVALID_STATE" })
    expect(await fixture().row(reserved!.id)).toMatchObject({ attempts: 1 })
    expect(results.find((result) => result.applied)?.job).toMatchObject({ currentAttempt: 1, reserved: false, claimToken: reserved!.claimToken })
  })

  it(`a start racing a lease lapse either counts its attempt or leaves the job reservable with attempts unchanged (${label()})`, async () => {
    await fixture().reset()
    let applied = 0
    for (let round = 0; round < 12; round++) {
      const [id] = await enqueue(1, { maxAttempts: 2 })
      const [reserved] = await claim("w1")
      const [result] = await Promise.all([start(reserved!, "w1"), fixture().expireLease(id!)])
      const row = await fixture().row(id!)
      if (result.applied) {
        applied++
        expect(row.attempts, "an applied start counts one attempt").toBe(1)
      } else {
        expect(result.reason).toBe("fenced-out")
        expect(row.attempts, "a refused start spends nothing").toBe(0)
      }
      // Either way the job can be taken over: lapse it, claim it again, and the counter matches the starts so far.
      await fixture().expireLease(id!)
      const [again] = await claim("w2")
      expect(again, "the lapsed job is claimable again").toMatchObject({ id, reserved: true, currentAttempt: row.attempts })
      expect(await store().cancel({ jobId: id!, requester: SYSTEM })).toMatchObject({ applied: true })
    }
    expect(applied).toBeLessThanOrEqual(12)
  })

  it(`a start racing a cancel leaves one terminal history row that names the attempt the row ends with (${label()})`, async () => {
    await fixture().reset()
    for (let round = 0; round < 8; round++) {
      const [id] = await enqueue(1)
      const [reserved] = await claim("w1")
      const [started, cancelled] = await Promise.all([start(reserved!, "w1"), store().cancel({ jobId: id!, requester: SYSTEM, reason: "race" })])
      expect(cancelled.applied, "the cancel always applies to a job that is not terminal").toBe(true)
      const row = await fixture().row(id!)
      expect(row.status).toBe("cancelled")
      const history = (await fixture().history(id!)).filter((entry) => entry.status === "cancelled")
      expect(history).toHaveLength(1)
      // A start that lost to the cancel is refused; one that won counted its attempt before the cancel recorded it.
      if (started.applied) expect(row.attempts).toBe(1)
      expect(history[0]!.attempt).toBe(row.attempts)
    }
  })

  it(`expired reservations never spend an attempt, even on the last one (${label()})`, async () => {
    await fixture().reset()
    const [id] = await enqueue(1, { maxAttempts: 1 })
    for (let round = 0; round < 5; round++) {
      const [reserved] = await claim(`w${round}`)
      expect(reserved, `reservation ${round}`).toMatchObject({ id, reserved: true, currentAttempt: 0 })
      await fixture().expireLease(id!)
      expect(await start(reserved!, `w${round}`)).toEqual({ applied: false, reason: "fenced-out" })
    }
    expect(await fixture().row(id!)).toMatchObject({ status: "running", attempts: 0 })
    expect(await fixture().history(id!)).toEqual([])
    const [final] = await claim("final")
    const started = await start(final!, "final")
    expect(started).toMatchObject({ applied: true, job: { currentAttempt: 1 } })
    expect(await store().markSucceeded({ jobId: id!, fence: { ...final!.fence!, owner: "final" }, attempt: 1 })).toMatchObject({ applied: true })
    expect(await fixture().history(id!)).toEqual([{ attempt: 1, workerId: "final", status: "succeeded" }])
  })

  it(`a started final attempt that lapses is dead-lettered by the next claim with its history row (${label()})`, async () => {
    await fixture().reset()
    const [id] = await enqueue(1, { maxAttempts: 1 })
    const [reserved] = await claim("w1")
    await start(reserved!, "w1")
    await fixture().expireLease(id!)
    expect(await claim("w2")).toEqual([])
    expect(await fixture().row(id!)).toMatchObject({ status: "dead_letter", attempts: 1, claimToken: null, leaseOwner: null, lastError: fixture().expiredFinalAttemptError })
    expect(await fixture().history(id!)).toEqual([{ attempt: 1, workerId: "w1", status: "dead_letter" }])
    // Concurrent claimers dead-letter it once: a second sweep neither fails nor writes another row.
    await Promise.all([claim("w3"), claim("w4")])
    expect((await fixture().history(id!)).filter((entry) => entry.status === "dead_letter")).toHaveLength(1)
  })

  it(`concurrent claimers dead-letter an exhausted lease exactly once (${label()})`, async () => {
    await fixture().reset()
    const ids = await enqueue(4, { maxAttempts: 1 })
    for (const id of ids) {
      const [reserved] = await claim("w1")
      expect(reserved!.id).toBe(id)
      await start(reserved!, "w1")
      await fixture().expireLease(id)
    }
    await Promise.all(["a", "b", "c", "d", "e"].map((worker) => claim(worker, 4)))
    for (const id of ids) {
      expect(await fixture().row(id), id).toMatchObject({ status: "dead_letter", attempts: 1 })
      expect(await fixture().history(id), id).toEqual([{ attempt: 1, workerId: "w1", status: "dead_letter" }])
    }
  })

  it(`rows an older release left running (attempt counted at claim) keep working under reserve/start (${label()})`, async () => {
    await fixture().reset()
    const [active, lapsed, handedBack, finalAttempt] = await enqueue(4, { maxAttempts: 3 })
    const [last] = await enqueue(1, { maxAttempts: 1 })
    // An older release counted the attempt at claim time: running, attempts = 1, started_at set, a lease and a token.
    await fixture().forceLegacyClaim(active!, "w-old", "legacy-active", 1)
    await fixture().forceLegacyClaim(lapsed!, "w-old", "legacy-lapsed", 1)
    await fixture().forceLegacyClaim(handedBack!, "w-old", "legacy-handed-back", 1)
    await fixture().forceLegacyClaim(finalAttempt!, "w-old", "legacy-final", 1)
    await fixture().forceLegacyClaim(last!, "w-old", "legacy-last", 1)

    // A live legacy claim is a started attempt: it renews and completes with the attempt it already counted.
    expect(await store().getById({ id: active!, requester: SYSTEM })).toMatchObject({ status: "running", reserved: false, currentAttempt: 1, attemptsCompleted: 0 })
    expect(await store().renewLease({ jobId: active!, fence: jobFence(active!, "w-old", "legacy-active"), extendByMs: 1_000 })).toBe(true)
    expect(await store().markSucceeded({ jobId: active!, fence: jobFence(active!, "w-old", "legacy-active"), attempt: 1 })).toMatchObject({ applied: true })
    expect(await fixture().history(active!)).toEqual([{ attempt: 1, workerId: "w-old", status: "succeeded" }])

    // It cannot be started again (that would count the attempt twice).
    expect(await store().start!({ jobId: handedBack!, fence: jobFence(handedBack!, "w-old", "legacy-handed-back")})).toEqual({ applied: false, reason: "INVALID_STATE" })
    // Handing it back returns the attempt it counted.
    expect(await store().release!({ jobId: handedBack!, fence: jobFence(handedBack!, "w-old", "legacy-handed-back"), nextAttemptAt: new Date(0), reason: "handed back" })).toMatchObject({ applied: true })
    expect(await fixture().row(handedBack!)).toMatchObject({ status: "retrying", attempts: 0 })

    // A lapsed legacy claim already spent its attempt: the reclaim reserves the next one.
    await fixture().expireLease(lapsed!)
    await fixture().expireLease(finalAttempt!)
    await fixture().expireLease(last!)
    const reclaimed = await claim("w-new", 10)
    const byId = new Map(reclaimed.map((job) => [job.id, job]))
    expect(byId.get(lapsed!)).toMatchObject({ reserved: true, currentAttempt: 1 })
    expect(byId.get(handedBack!)).toMatchObject({ reserved: true, currentAttempt: 0 })
    // maxAttempts 1 with its only attempt spent is dead-lettered with a history row, not reclaimed.
    expect(byId.has(last!)).toBe(false)
    expect(await fixture().row(last!)).toMatchObject({ status: "dead_letter", attempts: 1 })
    expect(await fixture().history(last!)).toEqual([{ attempt: 1, workerId: "w-old", status: "dead_letter" }])
    expect(await start(byId.get(lapsed!)!, "w-new")).toMatchObject({ applied: true, job: { currentAttempt: 2 } })
  })
}
