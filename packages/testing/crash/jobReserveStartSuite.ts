import { expect, it } from "vitest"
import type { StoredJob } from "@xonava/core/execution"
import type { ReserveStartFixture } from "../integration/shared/reserveStartFixture.js"
import { crashWorkerAfter } from "./jobReserveStartHarness.js"
import { resolveRunAuthority } from "@xonava/core/security"
import { authorityFor } from "../integration/shared/executionAuthority.js"

const SYSTEM = { scope: "system" as const }
const SCOPE = { kind: "system" as const, systemKey: "framework" }

export interface JobCrashDriver {
  readonly label: string
  readonly dialect: "pg" | "mysql" | "d1"
  /** The current fixture; D1 reopens it around every child process, which owns the persisted database while it runs. */
  fixture(): ReserveStartFixture
  /** Runs `work` while no other process holds the database (D1 closes its Miniflare around the child). */
  whileDetached<T>(work: () => Promise<T>): Promise<T>
  persistPath?: string
}

/**
 * A worker process is killed (SIGKILL) while it holds a reservation, or a started attempt, and a second process takes over
 * (docs/spec/execution.md, "Reservation and start"): a reservation that never started leaves the job due again with its
 * attempts unchanged, a started attempt stays counted, and an exhausted one is dead-lettered with its history row.
 */
export function defineJobReserveStartCrashTests(driver: () => JobCrashDriver): void {
  const label = (): string => driver().label
  const enqueue = async (maxAttempts: number, authority?: ReturnType<typeof authorityFor>): Promise<string> => {
    const { store } = driver().fixture()
    return (await store.enqueue({ requester: SYSTEM, job: { executionScope: SCOPE, jobType: "crash", jobVersion: 1, payload: {}, runAt: new Date(0), maxAttempts }, ...(authority ? { authority } : {}) })).id
  }
  const crash = (phase: "reserve" | "start") => driver().whileDetached(() => crashWorkerAfter({
    dialect: driver().dialect, phase, workerId: "crashed", leaseMs: 600_000, ...(driver().persistPath ? { persistPath: driver().persistPath! } : {}),
  }))
  const claim = (workerId: string): Promise<StoredJob[]> => driver().fixture().store.claimDue({ requester: SYSTEM, workerId, leaseDurationMs: 600_000, limit: 5 })

  it(`a worker killed after reserving, before start: the job is due again after its lease lapses with attempts unchanged (${label()})`, async () => {
    await driver().fixture().reset()
    const id = await enqueue(1)
    const { token } = await crash("reserve")
    const { store, row, expireLease, history } = driver().fixture()
    expect(await row(id)).toMatchObject({ status: "running", attempts: 0, startedAt: null, leaseOwner: "crashed", claimToken: token })
    // The reservation holds the job while its lease is live ...
    expect(await claim("survivor")).toEqual([])
    expect(await store.start!({ jobId: id, workerId: "survivor", claimToken: token })).toEqual({ applied: false, reason: "LEASE_LOST" })
    // ... and spends nothing when the lease lapses: even with a budget of one attempt the job is runnable.
    await expireLease(id)
    const [reserved] = await claim("survivor")
    expect(reserved).toMatchObject({ id, reserved: true, currentAttempt: 0, leaseOwner: "survivor" })
    expect(reserved!.claimToken).not.toBe(token)
    expect(await store.start!({ jobId: id, workerId: "crashed", claimToken: token })).toEqual({ applied: false, reason: "LEASE_LOST" })
    expect(await store.start!({ jobId: id, workerId: "survivor", claimToken: reserved!.claimToken! })).toMatchObject({ applied: true, job: { currentAttempt: 1 } })
    expect(await store.markSucceeded({ jobId: id, workerId: "survivor", claimToken: reserved!.claimToken!, attempt: 1 })).toMatchObject({ applied: true })
    expect(await history(id)).toEqual([{ attempt: 1, workerId: "survivor", status: "succeeded" }])
  })

  it(`a job's authority survives the killed worker: the survivor derives the same identity and scope (${label()})`, async () => {
    await driver().fixture().reset()
    const authority = authorityFor(SCOPE, { actorId: "enqueuing-operation" })
    const id = await enqueue(2, authority)
    const { token } = await crash("start")
    const { store, row, expireLease } = driver().fixture()
    expect(await row(id)).toMatchObject({ status: "running", attempts: 1, claimToken: token })
    await expireLease(id)
    const [reserved] = await claim("survivor")
    expect(reserved!.authority).toEqual(authority)
    const context = resolveRunAuthority({ stored: reserved!.authority, recordScope: reserved!.executionScope, recordDefinitionVersion: reserved!.jobVersion, runDefinitionVersion: 1, now: () => new Date() })
    expect(context).toMatchObject({ source: "stored", identity: { actor: { id: "enqueuing-operation" }, subject: { id: "enqueuing-operation" } }, scope: SCOPE })
    expect(await store.start!({ jobId: id, workerId: "survivor", claimToken: reserved!.claimToken! })).toMatchObject({ applied: true, job: { authority } })
    expect(await store.markSucceeded({ jobId: id, workerId: "survivor", claimToken: reserved!.claimToken!, attempt: 2 })).toMatchObject({ applied: true })
  })

  it(`a worker killed after start: the attempt stays counted and the survivor reserves the next one (${label()})`, async () => {
    await driver().fixture().reset()
    const id = await enqueue(2)
    const { token } = await crash("start")
    const { store, row, expireLease, history } = driver().fixture()
    const started = await row(id)
    expect(started).toMatchObject({ status: "running", attempts: 1, leaseOwner: "crashed", claimToken: token })
    expect(started.startedAt).not.toBeNull()
    await expireLease(id)
    const [reserved] = await claim("survivor")
    expect(reserved).toMatchObject({ id, reserved: true, currentAttempt: 1 })
    expect(await store.start!({ jobId: id, workerId: "survivor", claimToken: reserved!.claimToken! })).toMatchObject({ applied: true, job: { currentAttempt: 2 } })
    expect(await store.markSucceeded({ jobId: id, workerId: "survivor", claimToken: reserved!.claimToken!, attempt: 2 })).toMatchObject({ applied: true })
    expect(await history(id)).toEqual([{ attempt: 2, workerId: "survivor", status: "succeeded" }])
  })

  it(`a worker killed during its final attempt: the next claim dead-letters the job with its history row (${label()})`, async () => {
    await driver().fixture().reset()
    const id = await enqueue(1)
    const { token } = await crash("start")
    const { row, expireLease, history, expiredFinalAttemptError } = driver().fixture()
    expect(await row(id)).toMatchObject({ status: "running", attempts: 1, claimToken: token })
    await expireLease(id)
    expect(await claim("survivor")).toEqual([])
    expect(await row(id)).toMatchObject({ status: "dead_letter", attempts: 1, claimToken: null, leaseOwner: null, lastError: expiredFinalAttemptError })
    expect(await history(id)).toEqual([{ attempt: 1, workerId: "crashed", status: "dead_letter" }])
    // A later claim finds nothing more to do and writes no further row.
    expect(await claim("late")).toEqual([])
    expect(await history(id)).toHaveLength(1)
  })
}
