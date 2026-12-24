import { describe, expect, it, vi } from "vitest"
import type { FencingToken } from "../../domain/fencing"
import { dispatchDueJobs, type DispatcherConfig } from "../dispatcher"
import { createJobRegistry } from "../jobRegistry"
import { collectUnsettled, JobCapacityError } from "../release"
import { materializeDueSchedules } from "../scheduleDispatcher"
import type { FencedScheduleClaim, ScheduleStore } from "../scheduleStore"
import type { ClaimDueJobsArgs, JobDefinition, JobResult, JobStore, StoredJob } from "../types"
import { withTestAuthority } from "./authorityFixtures"
import { holdsJobFence, jobFenceOf, scheduleFence } from "./fenceFixtures"

const T0 = new Date("2030-01-01T00:00:00.000Z")

/** An in-memory job store with the real stores' reserve, start and release rules. */
function memoryStore(count = 1, extra: Partial<JobStore> = {}) {
  const jobs = new Map<string, StoredJob>()
  for (let index = 1; index <= count; index++) {
    jobs.set(`job-${index}`, withTestAuthority({
      id: `job-${index}`, jobType: "job", jobVersion: 1, tenantId: null, scope: "system", executionScope: { kind: "system", systemKey: "framework" }, payload: "{}",
      status: "pending", priority: 0, attemptsCompleted: 0, currentAttempt: 0, maxAttempts: 3, runAt: T0, nextAttemptAt: T0, leaseOwner: null, leaseExpiresAt: null, claimToken: null,
      idempotencyKey: null, fingerprint: "fp", correlationId: null, lastError: null, resultPayload: null, metadata: null, partitionKey: null, createdAt: T0, startedAt: null, completedAt: null,
    }))
  }
  let token = 0
  const live = (id: string, fence: FencingToken): StoredJob | undefined => {
    const job = jobs.get(id)!
    return job.status === "running" && holdsJobFence(job, fence) ? job : undefined
  }
  const end = (id: string, fence: FencingToken, patch: Partial<StoredJob>) => {
    const job = live(id, fence)
    if (!job) return { applied: false as const, reason: "fenced-out" as const }
    jobs.set(id, { ...job, ...patch, leaseOwner: null, claimToken: null, leaseExpiresAt: null })
    return { applied: true as const }
  }
  const snapshot = (job: StoredJob): StoredJob => ({ ...job, fence: jobFenceOf(job), reserved: job.startedAt === null, attemptsCompleted: job.startedAt === null ? job.currentAttempt : Math.max(0, job.currentAttempt - 1) })
  const store = {
    capabilities: { reserveStart: true as const, atomicTerminalHistory: false },
    claimDue: vi.fn(async (args: ClaimDueJobsArgs) => [...jobs.values()].filter((job) => job.status === "pending" || job.status === "retrying").slice(0, args.limit).map((job) => {
      const claimed: StoredJob = { ...job, status: "running", leaseOwner: args.workerId, claimToken: `token-${++token}`, leaseExpiresAt: new Date(T0.getTime() + args.leaseDurationMs), startedAt: null }
      jobs.set(job.id, claimed)
      return snapshot(claimed)
    })),
    start: vi.fn(async (args: { jobId: string; fence: FencingToken }) => {
      const job = live(args.jobId, args.fence)
      if (!job) return { applied: false as const, reason: "fenced-out" as const }
      const started = { ...job, currentAttempt: job.currentAttempt + 1, startedAt: T0 }
      jobs.set(job.id, started)
      return { applied: true as const, job: snapshot(started) }
    }),
    renewLease: vi.fn(async (args: { jobId: string; fence: FencingToken }) => live(args.jobId, args.fence) !== undefined),
    markSucceeded: vi.fn(async (args: { jobId: string; fence: FencingToken }) => end(args.jobId, args.fence, { status: "succeeded" })),
    markRetrying: vi.fn(async (args: { jobId: string; fence: FencingToken }) => end(args.jobId, args.fence, { status: "retrying" })),
    markFailed: vi.fn(async (args: { jobId: string; fence: FencingToken }) => end(args.jobId, args.fence, { status: "failed" })),
    release: vi.fn(async (args: { jobId: string; fence: FencingToken }) => {
      const job = jobs.get(args.jobId)!
      return end(args.jobId, args.fence, { status: "retrying", currentAttempt: job.startedAt !== null ? job.currentAttempt - 1 : job.currentAttempt })
    }),
    ...extra,
  }
  return { store: store as typeof store & JobStore, jobs }
}

function setup(execute: JobDefinition["execute"], count = 1, extra: Partial<JobStore> = {}, config: Partial<DispatcherConfig> = {}) {
  const { store, jobs } = memoryStore(count, extra)
  const registry = createJobRegistry()
  registry.register({ type: "job", version: 1, scope: "system", maxAttempts: 3, retryDelayMs: 10, retryBackoffMultiplier: 1, decodePayload: (input: unknown) => input as Record<string, unknown>, execute } as JobDefinition)
  const stop = new AbortController()
  const release = new AbortController()
  const run = () => dispatchDueJobs({ store, registry, workerId: "worker", leaseDurationMs: 30_000, claimLimit: 5, requester: { scope: "system" }, signal: stop.signal, releaseSignal: release.signal, releaseGraceMs: 20, ...config })
  return { store, jobs, stop, release, run }
}

/** A handler that waits until its signal aborts, then settles as told. */
const interruptible = (started: () => void, settle: "reject" | "fail" | "succeed" | "ignore") => async (context: { signal?: AbortSignal }): Promise<JobResult> =>
  new Promise((resolve, reject) => {
    context.signal!.addEventListener("abort", () => {
      if (settle === "reject") reject(context.signal!.reason)
      else if (settle === "fail") resolve({ success: false, error: new Error("interrupted") as never })
      else if (settle === "succeed") resolve({ success: true })
    })
    started()
  })

describe("job dispatcher release at shutdown", () => {
  it.each(["reject", "fail"] as const)("releases a job that stopped at the deadline without spending an attempt (handler: %s)", async (settle) => {
    let signal: AbortSignal | undefined
    const world = setup((context) => interruptible(() => { signal = context.signal; world.release.abort(new Error("deadline")) }, settle)(context))
    const result = await world.run()
    expect(result).toMatchObject({ claimed: 1, released: 1, retried: 0, failed: 0, deadLettered: 0, leaseLost: 0, errors: [] })
    expect(signal!.aborted).toBe(true)
    expect(world.jobs.get("job-1")).toMatchObject({ status: "retrying", currentAttempt: 0, claimToken: null, leaseExpiresAt: null })
    expect(world.store.markRetrying).not.toHaveBeenCalled()
    expect(world.store.markFailed).not.toHaveBeenCalled()
  })

  it("keeps the claim of a handler that is still running, so no other process starts the job beside it", async () => {
    const world = setup((context) => interruptible(() => world.release.abort(), "ignore")(context))
    const unsettled = collectUnsettled(world.release.signal)
    const result = await world.run()
    expect(result).toMatchObject({ claimed: 1, released: 0, unsettled: 1, retried: 0, failed: 0, leaseLost: 0, errors: [] })
    expect(unsettled).toEqual([{ kind: "job", id: "job-1", type: "job" }])
    expect(world.store.release).not.toHaveBeenCalled()
    expect(world.jobs.get("job-1")).toMatchObject({ status: "running", currentAttempt: 1, leaseOwner: "worker", leaseExpiresAt: new Date(T0.getTime() + 30_000) })
    // Nothing can be claimed until that lease lapses.
    await expect(world.store.claimDue({ requester: { scope: "system" }, workerId: "other", leaseDurationMs: 1, limit: 5 })).resolves.toEqual([])
  })

  it("releases a handler that is still running only when asked to", async () => {
    const world = setup((context) => interruptible(() => world.release.abort(), "ignore")(context), 1, {}, { releaseUnsettled: true })
    const unsettled = collectUnsettled(world.release.signal)
    await expect(world.run()).resolves.toMatchObject({ released: 1, unsettled: 0 })
    expect(unsettled).toEqual([])
    expect(world.jobs.get("job-1")).toMatchObject({ status: "retrying", currentAttempt: 0, claimToken: null })
  })

  it("records a handler that succeeds inside the grace", async () => {
    const world = setup((context) => interruptible(() => world.release.abort(), "succeed")(context))
    await expect(world.run()).resolves.toMatchObject({ succeeded: 1, released: 0 })
    expect(world.jobs.get("job-1")).toMatchObject({ status: "succeeded" })
    expect(world.store.release).not.toHaveBeenCalled()
  })

  it("lets a running job finish after stop and hands the unstarted ones back at once", async () => {
    const world = setup(async () => { world.stop.abort(); return { success: true } }, 3)
    await expect(world.run()).resolves.toMatchObject({ claimed: 3, succeeded: 1, released: 2, leaseLost: 0 })
    expect([...world.jobs.values()].map((job) => [job.status, job.currentAttempt, job.claimToken])).toEqual([["succeeded", 1, null], ["retrying", 0, null], ["retrying", 0, null]])
  })

  it("never dead-letters a healthy job however often it is released", async () => {
    const world = setup(async () => ({ success: true }))
    for (let deploy = 0; deploy < 10; deploy++) {
      const release = new AbortController()
      const registry = createJobRegistry()
      registry.register({ type: "job", version: 1, scope: "system", maxAttempts: 3, retryDelayMs: 10, retryBackoffMultiplier: 1, decodePayload: (input: unknown) => input as Record<string, unknown>, execute: interruptible(() => release.abort(), "reject") } as JobDefinition)
      await expect(dispatchDueJobs({ store: world.store, registry, workerId: "worker", leaseDurationMs: 30_000, claimLimit: 5, requester: { scope: "system" }, releaseSignal: release.signal, releaseGraceMs: 0 })).resolves.toMatchObject({ released: 1 })
    }
    expect(world.jobs.get("job-1")).toMatchObject({ status: "retrying", currentAttempt: 0 })
    await expect(world.run()).resolves.toMatchObject({ succeeded: 1 })
  })

  it("claims nothing once either signal has aborted", async () => {
    for (const which of ["stop", "release"] as const) {
      const world = setup(async () => ({ success: true }))
      world[which].abort()
      await expect(world.run()).resolves.toMatchObject({ claimed: 0, released: 0 })
      expect(world.store.claimDue).not.toHaveBeenCalled()
    }
  })

  it("hands back a claim that was in flight when the stop arrived", async () => {
    const execute = vi.fn(async () => ({ success: true }))
    const world = setup(execute)
    const claim = vi.mocked(world.store.claimDue).getMockImplementation()!
    vi.mocked(world.store.claimDue).mockImplementation(async (args) => { const jobs = await claim(args); world.stop.abort(); return jobs })
    await expect(world.run()).resolves.toMatchObject({ claimed: 1, released: 1 })
    expect(execute).not.toHaveBeenCalled()
    expect(world.store.start).not.toHaveBeenCalled()
  })

  it.each(["renewLease", "start"] as const)("releases when the deadline arrives during %s", async (method) => {
    for (const fails of [false, true]) {
      const execute = vi.fn(async () => ({ success: true }))
      const world = setup(execute)
      const original = (world.store[method] as ReturnType<typeof vi.fn>).getMockImplementation()! as (args: unknown) => Promise<never>
      ;(world.store[method] as ReturnType<typeof vi.fn>).mockImplementation(async (args: unknown) => {
        const value = await original(args)
        world.release.abort()
        if (fails) throw new Error("cut off")
        return value
      })
      await expect(world.run()).resolves.toMatchObject({ released: 1, leaseLost: 0 })
      expect(execute).not.toHaveBeenCalled()
      expect(world.jobs.get("job-1")).toMatchObject({ status: "retrying", currentAttempt: 0 })
    }
  })

  it.each([false, true])("fences a late finish: the abandoned handler can neither renew nor record (releaseUnsettled: %s)", async (releaseUnsettled) => {
    let effect: (() => Promise<unknown>) | undefined
    const fn = vi.fn(async () => undefined)
    let finish: ((result: JobResult) => void) | undefined
    const world = setup((context) => new Promise((resolve) => { effect = () => context.fencedEffect.execute({ effectName: "send", idempotencyKey: "k", fn }); finish = resolve; world.release.abort() }), 1, {}, { releaseUnsettled })
    await expect(world.run()).resolves.toMatchObject(releaseUnsettled ? { released: 1, unsettled: 0 } : { released: 0, unsettled: 1 })
    await expect(effect!()).rejects.toThrow(/lease was lost/)
    expect(fn).not.toHaveBeenCalled()
    finish!({ success: true })
    await new Promise((resolve) => setImmediate(resolve))
    expect(world.store.markSucceeded).not.toHaveBeenCalled()
    expect(world.jobs.get("job-1")).toMatchObject({ status: releaseUnsettled ? "retrying" : "running" })
  })

  it("leaves the lease to lapse when the store cannot release, and reports a refused or failed release", async () => {
    for (const release of [undefined, async () => ({ applied: false as const, reason: "fenced-out" as const }), async () => { throw new Error("down") }]) {
      const world = setup((context) => interruptible(() => world.release.abort(), "reject")(context), 1, { release } as Partial<JobStore>, { releaseGraceMs: 0 })
      await expect(world.run()).resolves.toMatchObject({ released: 0, leaseLost: 1, errors: [{ action: "lease_lost" }] })
    }
  })

  it("refuses settings that could not work", async () => {
    const world = setup(async () => ({ success: true }))
    for (const bad of [{ releaseSignal: {} as AbortSignal }, { releaseGraceMs: -1 }, { releaseGraceMs: 1.5 }, { releaseGraceMs: 60_001 }, { releaseUnsettled: "false" as unknown as boolean }]) {
      await expect(dispatchDueJobs({ store: world.store, registry: createJobRegistry(), workerId: "worker", leaseDurationMs: 30_000, claimLimit: 1, requester: { scope: "system" }, ...bad })).rejects.toThrow(/release/)
    }
    expect(world.store.claimDue).not.toHaveBeenCalled()
  })

  it("adds nothing to a result without a releaseSignal", async () => {
    const world = setup(async () => ({ success: true }), 1, {}, { releaseSignal: undefined } as unknown as Partial<DispatcherConfig>)
    await expect(world.run()).resolves.not.toHaveProperty("released")
    await expect(world.run()).resolves.not.toHaveProperty("unsettled")
  })
})

const claim = (id: string): FencedScheduleClaim => ({
  scheduleId: id, scope: "platform", executionScope: { kind: "platform", platformKey: "default" }, jobType: "test.job", jobVersion: 1, tenantId: null, payload: "{}",
  cronExpression: "0 * * * *", timezone: "UTC", overlapPolicy: { type: "allow" }, misfirePolicy: { type: "fire_now" }, nextRunAt: new Date("2026-08-01T10:00:00Z"),
  lastRunAt: null, lastStatus: null, consecutiveFailures: 0, fence: scheduleFence(id, "worker-1", "claim-1"),
})

function schedules(config: { releaseUnsettled?: boolean; releaseGraceMs?: number } = {}) {
  const scheduleStore = {
    claimDueSchedules: vi.fn(async () => [claim("s-1"), claim("s-2")]), advanceSchedule: vi.fn(async (_args: unknown) => true), releaseSchedule: vi.fn(async (_args: unknown) => true), renewScheduleLease: vi.fn(async () => true),
  }
  const jobStore = { ...memoryStore(0).store, getLatestPriorScheduleExecution: vi.fn(async () => null), getByIdempotencyKey: vi.fn(async () => null), enqueue: vi.fn(async (_args: unknown) => ({}) as StoredJob) }
  const stop = new AbortController()
  const release = new AbortController()
  const run = () => materializeDueSchedules({ scheduleStore: scheduleStore as unknown as ScheduleStore, jobStore: jobStore as unknown as JobStore, workerId: "worker-1", signal: stop.signal, releaseSignal: release.signal, ...config })
  return { scheduleStore, jobStore, stop, release, run }
}

describe("schedule materialization release at shutdown", () => {
  it("finishes the schedule being processed after stop and releases the rest", async () => {
    const world = schedules()
    world.jobStore.enqueue.mockImplementation(async () => { world.stop.abort(); return {} as StoredJob })
    await expect(world.run()).resolves.toMatchObject({ schedulesProcessed: 1, jobsEnqueued: 1, released: 1, errors: [] })
    expect(world.scheduleStore.releaseSchedule).toHaveBeenCalledExactlyOnceWith({ scheduleId: "s-2", fence: claim("s-2").fence })
  })

  it("releases the one in flight at the deadline, charging no failure", async () => {
    const world = schedules()
    world.jobStore.enqueue.mockImplementation(async () => { world.release.abort(); throw new Error("cut off") })
    await expect(world.run()).resolves.toMatchObject({ schedulesProcessed: 0, released: 2, errors: [] })
    expect(world.scheduleStore.advanceSchedule).not.toHaveBeenCalled()
    expect(world.scheduleStore.releaseSchedule).toHaveBeenCalledTimes(2)
  })

  it.each([false, true])("a schedule whose processing hangs is released only when asked to (releaseUnsettled: %s)", async (releaseUnsettled) => {
    const world = schedules({ releaseGraceMs: 5, releaseUnsettled })
    const unsettled = collectUnsettled(world.release.signal)
    let finish: (() => void) | undefined
    // The store ignores the cut-off for longer than the grace, then fails.
    world.jobStore.enqueue.mockImplementation(() => new Promise((_resolve, reject) => { finish = () => reject(new Error("cut off")); world.release.abort() }))
    const running = world.run()
    await vi.waitFor(() => expect(releaseUnsettled ? world.scheduleStore.releaseSchedule.mock.calls.length : unsettled.length).toBe(1))
    finish!()
    await expect(running).resolves.toMatchObject(releaseUnsettled ? { released: 2, unsettled: 0, errors: [] } : { released: 1, unsettled: 1, errors: [] })
    expect(world.scheduleStore.releaseSchedule.mock.calls.map(([call]) => (call as { scheduleId: string }).scheduleId)).toEqual(releaseUnsettled ? ["s-1", "s-2"] : ["s-2"])
    expect(unsettled).toEqual(releaseUnsettled ? [] : [{ kind: "schedule", id: "s-1", type: "test.job" }])
    expect(world.scheduleStore.advanceSchedule).not.toHaveBeenCalled()
  })

  it("claims nothing once stopped, and survives a release that fails", async () => {
    const stopped = schedules()
    stopped.stop.abort()
    await expect(stopped.run()).resolves.toMatchObject({ released: 0 })
    expect(stopped.scheduleStore.claimDueSchedules).not.toHaveBeenCalled()
    const failing = schedules()
    failing.scheduleStore.releaseSchedule.mockImplementation(async () => { throw new Error("down") })
    failing.jobStore.enqueue.mockImplementation(async () => { failing.stop.abort(); return {} as StoredJob })
    await expect(failing.run()).resolves.toMatchObject({ released: 0, schedulesProcessed: 1 })
  })
})

describe("a handler without capacity", () => {
  const full = async (): Promise<JobResult> => { throw new JobCapacityError("The pool is full") }

  it("has its claim released for one lease duration without spending an attempt", async () => {
    const world = setup(full, 1, {}, { clock: { now: () => T0, sleep: () => new Promise<void>(() => {}) } })
    expect(await world.run()).toMatchObject({ claimed: 1, retried: 1, failed: 0, leaseLost: 0 })
    expect(world.store.release).toHaveBeenCalledWith(expect.objectContaining({ nextAttemptAt: new Date(T0.getTime() + 30_000), reason: "The pool is full" }))
    expect(world.jobs.get("job-1")).toMatchObject({ status: "retrying", currentAttempt: 0 })
    expect(world.store.markRetrying).not.toHaveBeenCalled()
  })

  it("leaves the claim to its lease when the store cannot release", async () => {
    const world = setup(full, 1, { release: undefined as never })
    expect(await world.run()).toMatchObject({ claimed: 1, leaseLost: 1, retried: 0 })
    expect(world.store.markRetrying).not.toHaveBeenCalled()
  })
})

describe("job dispatcher runWithin", () => {
  it("runs each handler inside a scope labelled with its job type, and settles as without it", async () => {
    const seen: unknown[] = []
    const world = setup(async () => { seen.push("handler"); return { success: true } }, 1, {}, {
      runWithin: (scope, run) => { seen.push(scope); const result = run(); seen.push("left"); return result },
    })
    await expect(world.run()).resolves.toMatchObject({ claimed: 1, succeeded: 1, failed: 0 })
    expect(seen).toEqual([{ kind: "job", key: "job" }, "handler", "left"])
  })
})
