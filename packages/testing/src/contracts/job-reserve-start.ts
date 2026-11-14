import { describe, expect, it } from "vitest"
import type { JobStore, StoredJob } from "@xonava/core/execution"

export interface JobStoreReserveStartContractOptions {
  /** A store that implements `start`: `claimDue` only reserves and `start` counts the attempt. */
  createStore: () => JobStore
  requester?: Parameters<JobStore["claimDue"]>[0]["requester"]
  /** The `now` handed to `claimDue`. The store must judge lease expiry against it (a caller-clocked store such as an in-memory one). */
  now?: Date
}

/**
 * Reserve versus start (docs/spec/execution.md, "Reservation and start"). A claim reserves a job: it holds a lease and a
 * claim token but spends no attempt. `start`, fenced on the reservation's token, counts the attempt and stamps `startedAt`.
 * A reservation that expires (a worker that died, or one queued behind a slow job) returns the job to due with its attempts
 * unchanged, and completing, retrying or failing needs a started attempt.
 */
export function runJobStoreReserveStartContractTests(label: string, options: JobStoreReserveStartContractOptions): void {
  const requester = options.requester ?? { scope: "system" as const }
  const executionScope = requester.scope === "tenant" ? { kind: "tenant" as const, tenantId: requester.tenantId } : requester.scope === "platform" ? { kind: "platform" as const, platformKey: "default" } : { kind: "system" as const, systemKey: "framework" }
  const at = (offsetMs = 0): Date => new Date((options.now ?? new Date("2026-08-10T12:00:00.000Z")).getTime() + offsetMs)

  async function seed(maxAttempts = 3): Promise<{ store: JobStore; start: NonNullable<JobStore["start"]>; id: string }> {
    const store = options.createStore()
    if (typeof store.start !== "function") throw new Error("A reserve/start job store must implement start")
    const job = await store.enqueue({ requester, job: { executionScope, jobType: "contract.reserve", jobVersion: 1, payload: {}, runAt: at(), maxAttempts } })
    return { store, start: store.start.bind(store), id: job.id }
  }
  const claim = async (store: JobStore, workerId: string, offsetMs = 0, leaseDurationMs = 1_000): Promise<StoredJob> => {
    const [claimed] = await store.claimDue({ requester, workerId, leaseDurationMs, limit: 1, now: at(offsetMs) })
    if (!claimed) throw new Error("expected a claimable job")
    return claimed
  }

  describe(`Job-store reserve/start contract: ${label}`, { concurrent: false }, () => {
    it("a claim only reserves: no attempt is counted until start, which keeps the token and stamps startedAt", async () => {
      const { store, start, id } = await seed()
      const reserved = await claim(store, "worker-1")
      expect(reserved).toMatchObject({ id, status: "running", reserved: true, currentAttempt: 0, attemptsCompleted: 0, startedAt: null, leaseOwner: "worker-1" })
      expect(reserved.claimToken).toEqual(expect.any(String))
      const started = await start({ jobId: id, workerId: "worker-1", claimToken: reserved.claimToken!, now: at(5) })
      expect(started.applied).toBe(true)
      expect(started.job).toMatchObject({ id, status: "running", reserved: false, currentAttempt: 1, claimToken: reserved.claimToken, leaseOwner: "worker-1" })
      expect(started.job?.startedAt).toEqual(at(5))
      await expect(store.getById({ id, requester })).resolves.toMatchObject({ reserved: false, currentAttempt: 1 })
    })

    it("completing, retrying or failing needs a started attempt", async () => {
      const { store, start, id } = await seed()
      const reserved = await claim(store, "worker-1")
      const base = { jobId: id, workerId: "worker-1", claimToken: reserved.claimToken! }
      for (const attempt of [0, 1]) {
        await expect(store.markSucceeded({ ...base, attempt })).resolves.toMatchObject({ applied: false, reason: "LEASE_LOST" })
        await expect(store.markRetrying({ ...base, attempt, error: "x", nextAttemptAt: at(10) })).resolves.toMatchObject({ applied: false, reason: "LEASE_LOST" })
        await expect(store.markFailed({ ...base, attempt, error: "x", status: "failed" })).resolves.toMatchObject({ applied: false, reason: "LEASE_LOST" })
      }
      await start({ jobId: id, workerId: "worker-1", claimToken: reserved.claimToken! })
      await expect(store.markSucceeded({ ...base, attempt: 1 })).resolves.toMatchObject({ applied: true })
    })

    it("a reservation that expires spends no attempt and the job is due again, even on its last attempt", async () => {
      const { store, start, id } = await seed(1)
      const first = await claim(store, "worker-1")
      // The lease lapses before worker-1 starts (it died, or waited behind a slow job).
      const second = await claim(store, "worker-2", 1_001)
      expect(second).toMatchObject({ id, reserved: true, currentAttempt: 0, leaseOwner: "worker-2" })
      expect(second.claimToken).not.toBe(first.claimToken)
      await expect(start({ jobId: id, workerId: "worker-1", claimToken: first.claimToken! })).resolves.toMatchObject({ applied: false, reason: "LEASE_LOST" })
      await expect(store.getById({ id, requester })).resolves.toMatchObject({ currentAttempt: 0, reserved: true })
      const started = await start({ jobId: id, workerId: "worker-2", claimToken: second.claimToken!, now: at(1_002) })
      expect(started.job?.currentAttempt).toBe(1)
    })

    it("start is fenced on the token and the worker", async () => {
      const { store, start, id } = await seed()
      const reserved = await claim(store, "worker-1")
      await expect(start({ jobId: id, workerId: "worker-1", claimToken: "not-the-token" })).resolves.toMatchObject({ applied: false, reason: "LEASE_LOST" })
      await expect(start({ jobId: id, workerId: "worker-2", claimToken: reserved.claimToken! })).resolves.toMatchObject({ applied: false, reason: "LEASE_LOST" })
      await expect(start({ jobId: "no-such-job", workerId: "worker-1", claimToken: reserved.claimToken! })).resolves.toMatchObject({ applied: false, reason: "LEASE_LOST" })
      await expect(store.getById({ id, requester })).resolves.toMatchObject({ currentAttempt: 0, reserved: true })
    })

    it("an attempt counts once per start: a second start of the same claim is refused", async () => {
      const { store, start, id } = await seed()
      const reserved = await claim(store, "worker-1")
      const args = { jobId: id, workerId: "worker-1", claimToken: reserved.claimToken! }
      await expect(start(args)).resolves.toMatchObject({ applied: true })
      await expect(start(args)).resolves.toMatchObject({ applied: false, reason: "INVALID_STATE" })
      await expect(store.getById({ id, requester })).resolves.toMatchObject({ currentAttempt: 1 })
      // A retry and its next reservation count the second attempt only when it starts.
      await store.markRetrying({ ...args, attempt: 1, error: "again", nextAttemptAt: at(0) })
      const next = await claim(store, "worker-1")
      expect(next).toMatchObject({ reserved: true, currentAttempt: 1 })
      await expect(start({ jobId: id, workerId: "worker-1", claimToken: next.claimToken! })).resolves.toMatchObject({ applied: true, job: { currentAttempt: 2 } })
    })

    it("release gives back a started attempt but a reservation never had one", async () => {
      const store = options.createStore()
      if (typeof store.start !== "function" || typeof store.release !== "function") return
      for (const begin of [false, true]) {
        const job = await store.enqueue({ requester, job: { executionScope, jobType: "contract.release", jobVersion: 1, payload: {}, runAt: at() } })
        const reserved = await claim(store, "worker-1")
        expect(reserved.id).toBe(job.id)
        if (begin) await store.start({ jobId: job.id, workerId: "worker-1", claimToken: reserved.claimToken! })
        await expect(store.release({ jobId: job.id, workerId: "worker-1", claimToken: reserved.claimToken!, nextAttemptAt: at(60_000), reason: "handed back" })).resolves.toMatchObject({ applied: true })
        await expect(store.getById({ id: job.id, requester })).resolves.toMatchObject({ status: "retrying", currentAttempt: 0 })
        await store.cancel({ jobId: job.id, requester })
      }
    })
  })
}
