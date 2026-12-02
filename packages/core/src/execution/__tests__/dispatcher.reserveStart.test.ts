import { describe, expect, it, vi } from "vitest"
import { jobFence } from "./fenceFixtures"
import { dispatchDueJobs } from "../dispatcher"
import { ConfigurationError } from "../../domain/errors"
import { createJobRegistry } from "../jobRegistry"
import type { ClaimDueJobsArgs, JobDefinition, JobStore, JobTransitionResult, StartJobArgs, JobStartResult, StoredJob } from "../types"
import { holdsJobFence, jobFenceOf } from "./fenceFixtures"
import type { FencingToken } from "../../domain/fencing"
import { withTestAuthority } from "./authorityFixtures"

const requester = { scope: "system" as const }
const T0 = new Date("2030-01-01T00:00:00.000Z")

/**
 * A reserve/start job store following the port contract: claimDue reserves (lease and token, attempt not counted),
 * start counts the attempt fenced on the reservation token, an expired reservation spends nothing, and completing,
 * retrying or failing needs a started attempt.
 */
class ReservingStore implements JobStore {
  readonly calls: string[] = []
  readonly capabilities = { reserveStart: true as const, atomicTerminalHistory: false }
  clock = T0.getTime()
  job: StoredJob
  private seq = 0
  constructor(maxAttempts = 3, overrides: Partial<StoredJob> = {}) {
    this.job = withTestAuthority({
      id: "job-1", jobType: "job", jobVersion: 1, tenantId: null, scope: "system", executionScope: { kind: "system", systemKey: "framework" }, payload: "{}",
      status: "pending", priority: 0, attemptsCompleted: 0, currentAttempt: 0, maxAttempts, runAt: T0, nextAttemptAt: T0, leaseOwner: null, leaseExpiresAt: null, claimToken: null,
      idempotencyKey: null, fingerprint: "fp", correlationId: null, lastError: null, resultPayload: null, metadata: null, partitionKey: null, createdAt: T0, startedAt: null, completedAt: null,
      ...overrides,
    })
  }
  private live(fence: FencingToken): boolean {
    return this.job.status === "running" && holdsJobFence(this.job, fence) && this.job.leaseExpiresAt!.getTime() > this.clock
  }
  private snapshot(): StoredJob {
    const reserved = this.job.status === "running" && this.job.startedAt === null
    return { ...this.job, fence: jobFenceOf(this.job), reserved, attemptsCompleted: reserved ? this.job.currentAttempt : Math.max(0, this.job.currentAttempt - 1) }
  }
  enqueue = vi.fn()
  getById = vi.fn()
  getByCorrelationId = vi.fn()
  getLatestPriorScheduleExecution = vi.fn()
  getByIdempotencyKey = vi.fn()
  findPending = vi.fn()
  cancel = vi.fn()
  async claimDue(args: ClaimDueJobsArgs): Promise<StoredJob[]> {
    this.calls.push("claimDue")
    const due = (this.job.status === "pending" || this.job.status === "retrying") && this.job.currentAttempt < (this.job.maxAttempts ?? 3)
    const lapsed = this.job.status === "running" && this.job.leaseExpiresAt!.getTime() <= this.clock && this.job.currentAttempt < (this.job.maxAttempts ?? 3)
    if (!due && !lapsed) return []
    this.job = { ...this.job, status: "running", leaseOwner: args.workerId, claimToken: `token-${++this.seq}`, leaseExpiresAt: new Date(this.clock + args.leaseDurationMs), startedAt: null }
    return [this.snapshot()]
  }
  async start(args: StartJobArgs): Promise<JobStartResult> {
    this.calls.push("start")
    if (!this.live(args.fence)) return { applied: false, reason: "fenced-out" }
    if (this.job.startedAt !== null) return { applied: false, reason: "INVALID_STATE" }
    this.job = { ...this.job, currentAttempt: this.job.currentAttempt + 1, startedAt: args.now ?? new Date(this.clock) }
    return { applied: true, job: this.snapshot() }
  }
  async renewLease(args: { jobId: string; fence: FencingToken; extendByMs: number }): Promise<boolean> {
    this.calls.push("renewLease")
    if (!this.live(args.fence)) return false
    this.job = { ...this.job, leaseExpiresAt: new Date(this.clock + args.extendByMs) }
    return true
  }
  private end(args: { fence: FencingToken; attempt: number }, apply: () => void): JobTransitionResult {
    if (!this.live(args.fence) || this.job.startedAt === null || this.job.currentAttempt !== args.attempt) return { applied: false, reason: "fenced-out" }
    apply()
    this.job = { ...this.job, leaseOwner: null, claimToken: null, leaseExpiresAt: null }
    return { applied: true, transitionToken: `transition-${++this.seq}` }
  }
  async markSucceeded(args: Parameters<JobStore["markSucceeded"]>[0]): Promise<JobTransitionResult> {
    this.calls.push(`markSucceeded:${args.attempt}`)
    return this.end(args, () => { this.job = { ...this.job, status: "succeeded", completedAt: new Date(this.clock) } })
  }
  async markRetrying(args: Parameters<JobStore["markRetrying"]>[0]): Promise<JobTransitionResult> {
    this.calls.push(`markRetrying:${args.attempt}`)
    return this.end(args, () => { this.job = { ...this.job, status: "retrying", nextAttemptAt: args.nextAttemptAt, lastError: args.error } })
  }
  async markFailed(args: Parameters<JobStore["markFailed"]>[0]): Promise<JobTransitionResult> {
    this.calls.push(`markFailed:${args.attempt}`)
    return this.end(args, () => { this.job = { ...this.job, status: args.status, lastError: args.error, completedAt: new Date(this.clock) } })
  }
  async release(args: Parameters<NonNullable<JobStore["release"]>>[0]): Promise<JobTransitionResult> {
    this.calls.push("release")
    if (!this.live(args.fence)) return { applied: false, reason: "fenced-out" }
    const started = this.job.startedAt !== null
    this.job = { ...this.job, status: "retrying", currentAttempt: started ? Math.max(0, this.job.currentAttempt - 1) : this.job.currentAttempt, nextAttemptAt: args.nextAttemptAt, lastError: args.reason, leaseOwner: null, claimToken: null, leaseExpiresAt: null }
    return { applied: true }
  }
}

function definition(execute: JobDefinition["execute"], overrides: Partial<JobDefinition> = {}): JobDefinition {
  return { type: "job", version: 1, scope: "system", maxAttempts: 3, retryDelayMs: 0, retryBackoffMultiplier: 1, decodePayload: (input) => input as Record<string, unknown>, execute, ...overrides }
}

function dispatch(store: JobStore, registry = createJobRegistry(), options: { workerId?: string; leaseDurationMs?: number } = {}) {
  return dispatchDueJobs({ store, registry, workerId: options.workerId ?? "w1", leaseDurationMs: options.leaseDurationMs ?? 30_000, claimLimit: 5, requester, clock: { now: () => new Date(0), sleep: () => new Promise(() => undefined) } })
}

describe("dispatcher with a reserve/start store", () => {
  it("re-fences, starts the reservation and only then runs the handler with the counted attempt", async () => {
    const store = new ReservingStore()
    const registry = createJobRegistry()
    const seen: { attempt: number; calls: string[] }[] = []
    registry.register(definition(async (context) => { seen.push({ attempt: context.attempt, calls: [...store.calls] }); return { success: true } }))
    const result = await dispatch(store, registry)
    expect(result).toMatchObject({ claimed: 1, succeeded: 1, leaseLost: 0 })
    expect(seen).toEqual([{ attempt: 1, calls: ["claimDue", "renewLease", "start"] }])
    expect(store.calls).toContain("markSucceeded:1")
    expect(store.job).toMatchObject({ status: "succeeded", currentAttempt: 1 })
  })

  it("hands the started instant from the dispatcher clock to start", async () => {
    const store = new ReservingStore()
    const spy = vi.spyOn(store, "start")
    const registry = createJobRegistry()
    registry.register(definition(async () => ({ success: true })))
    await dispatchDueJobs({ store, registry, workerId: "w1", leaseDurationMs: 30_000, claimLimit: 1, requester, clock: { now: () => new Date(12_345), sleep: () => new Promise(() => undefined) } })
    expect(spy).toHaveBeenCalledWith({ jobId: "job-1", fence: jobFence("job-1", "w1", "token-1"), now: new Date(12_345) })
  })

  it("never runs the handler for a reservation that cannot start, and spends no attempt", async () => {
    const execute = vi.fn(async () => ({ success: true as const }))
    for (const failure of ["rejected", "invalid", "throws", "no-job"] as const) {
      const store = new ReservingStore()
      const registry = createJobRegistry()
      registry.register(definition(execute))
      store.start = async (): Promise<JobStartResult> => {
        if (failure === "throws") throw new Error("database down")
        if (failure === "no-job") return { applied: true }
        return failure === "rejected" ? { applied: false, reason: "fenced-out" } : { applied: false, reason: "INVALID_STATE" }
      }
      const result = await dispatch(store, registry)
      expect(result, failure).toMatchObject({ claimed: 1, leaseLost: 1, succeeded: 0 })
      expect(result.errors[0], failure).toMatchObject({ action: "lease_lost" })
      expect(store.job.currentAttempt, failure).toBe(0)
    }
    expect(execute).not.toHaveBeenCalled()
  })

  it("refuses a store without start before claiming anything: attempts are only ever counted at start", async () => {
    const store = new ReservingStore()
    const bare = { ...store, claimDue: vi.fn(store.claimDue.bind(store)), renewLease: store.renewLease.bind(store), markSucceeded: store.markSucceeded.bind(store), markRetrying: store.markRetrying.bind(store), markFailed: store.markFailed.bind(store) }
    delete (bare as { start?: unknown }).start
    const execute = vi.fn(async () => ({ success: true as const }))
    const registry = createJobRegistry()
    registry.register(definition(execute))
    // @ts-expect-error start is required on JobStore
    const refused: JobStore = bare
    await expect(dispatch(refused, registry)).rejects.toThrow(ConfigurationError)
    await expect(dispatch(refused, registry)).rejects.toThrow(/implement start\(\).*counted at start/)
    expect(bare.claimDue).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
    expect(store.job).toMatchObject({ status: "pending", currentAttempt: 0 })
  })

  it("refuses a store that does not declare the reserve/start capability", async () => {
    const registry = createJobRegistry()
    registry.register(definition(async () => ({ success: true })))
    const missing = new ReservingStore() as unknown as { capabilities?: unknown }
    delete missing.capabilities
    await expect(dispatch(missing as never, registry)).rejects.toThrow(ConfigurationError)
    const counted = new ReservingStore()
    const atClaim = Object.assign(Object.create(counted) as JobStore, { capabilities: { reserveStart: false, atomicTerminalHistory: false } })
    await expect(dispatch(atClaim, registry)).rejects.toThrow(ConfigurationError)
    const nulled = Object.assign(Object.create(counted) as JobStore, { capabilities: null })
    await expect(dispatch(nulled, registry)).rejects.toThrow(ConfigurationError)
    await expect(dispatch(undefined as never, registry)).rejects.toThrow(ConfigurationError)
    expect(counted.calls).toEqual([])
  })

  it("never runs a claimed job that is not a reservation: it reports a store contract violation and leaves the lease to lapse", async () => {
    const store = new ReservingStore()
    const claimed = await store.claimDue({ limit: 1, workerId: "w1", leaseDurationMs: 30_000, requester })
    // A store that counted the attempt at claim time and returned a started job, or one that forgot the flag.
    for (const unreserved of [{ ...claimed[0]!, reserved: false, currentAttempt: 1 }, (({ reserved: _reserved, ...rest }) => rest)(claimed[0]!) as StoredJob]) {
      const calls = { start: vi.fn(), renewLease: vi.fn(), markFailed: vi.fn(), markRetrying: vi.fn(), markSucceeded: vi.fn(), release: vi.fn() }
      const execute = vi.fn(async () => ({ success: true as const }))
      const registry = createJobRegistry()
      registry.register(definition(execute))
      const errors: string[] = []
      const bad: JobStore = { ...store, claimDue: async () => [unreserved], ...calls, capabilities: store.capabilities }
      const result = await dispatchDueJobs({ store: bad, registry, workerId: "w1", leaseDurationMs: 30_000, claimLimit: 5, requester, clock: { now: () => new Date(0), sleep: () => new Promise(() => undefined) }, telemetry: { emit: (event: { severity: string; attributes?: Record<string, unknown> }) => { if (event.severity === "error") errors.push(JSON.stringify(event)) } } as never })
      expect(result).toMatchObject({ claimed: 1, succeeded: 0, failed: 0, retried: 0, deadLettered: 0, leaseLost: 1 })
      expect(result.errors).toEqual([{ jobId: "job-1", jobType: "job", action: "store_contract_violation", error: expect.stringMatching(/^STORE_CONTRACT_VIOLATION: claimDue returned job job-1 without reserved: true/) }])
      expect(execute).not.toHaveBeenCalled()
      for (const [name, call] of Object.entries(calls)) expect(call, name).not.toHaveBeenCalled()
      expect(errors.join("")).toContain("Job store contract violation")
      expect(errors.join("")).toContain('"jobId":"job-1"')
    }
  })

  it("a reserved claim always goes through start, and start is what counts the attempt", async () => {
    const store = new ReservingStore()
    const start = vi.spyOn(store, "start")
    const registry = createJobRegistry()
    const attempts: number[] = []
    registry.register(definition(async (context) => { attempts.push(context.attempt); return { success: true } }))
    const claimed = (await store.claimDue({ limit: 1, workerId: "w1", leaseDurationMs: 30_000, requester }))[0]!
    expect(claimed).toMatchObject({ reserved: true, currentAttempt: 0 })
    const bridge: JobStore = { ...store, claimDue: async () => [claimed], start: store.start.bind(store), renewLease: store.renewLease.bind(store), markSucceeded: store.markSucceeded.bind(store), markRetrying: store.markRetrying.bind(store), markFailed: store.markFailed.bind(store), capabilities: store.capabilities }
    expect(await dispatch(bridge, registry)).toMatchObject({ claimed: 1, succeeded: 1 })
    expect(start).toHaveBeenCalledOnce()
    expect(attempts).toEqual([1])
    expect(store.job.currentAttempt).toBe(1)
  })

  it("a reservation that expires before start spends nothing: the job runs as attempt 1 for the next worker", async () => {
    const store = new ReservingStore(1)
    // Worker one reserves and never starts (killed, or queued behind a slow job until its lease lapsed).
    const [reserved] = await store.claimDue({ limit: 1, workerId: "w1", leaseDurationMs: 1_000, requester })
    expect(reserved).toMatchObject({ reserved: true, currentAttempt: 0, startedAt: null })
    store.clock += 1_001
    await expect(store.start({ jobId: reserved!.id, fence: reserved!.fence! })).resolves.toEqual({ applied: false, reason: "fenced-out" })
    expect(store.job.currentAttempt).toBe(0)
    // Even with a budget of one attempt the job is still runnable.
    const registry = createJobRegistry()
    const attempts: number[] = []
    registry.register(definition(async (context) => { attempts.push(context.attempt); return { success: true } }, { maxAttempts: 1 }))
    expect(await dispatch(store, registry, { workerId: "w2" })).toMatchObject({ claimed: 1, succeeded: 1 })
    expect(attempts).toEqual([1])
    expect(store.job.status).toBe("succeeded")
  })

  it("counts one attempt per start across retries", async () => {
    const store = new ReservingStore(3)
    const registry = createJobRegistry()
    const attempts: number[] = []
    registry.register(definition(async (context) => { attempts.push(context.attempt); return context.attempt < 3 ? { success: false, error: new Error("again") } : { success: true } }))
    for (let round = 0; round < 3; round++) {
      await dispatch(store, registry)
      store.job = { ...store.job, nextAttemptAt: T0 }
    }
    expect(attempts).toEqual([1, 2, 3])
    expect(store.job).toMatchObject({ status: "succeeded", currentAttempt: 3 })
    expect(store.calls.filter((call) => call === "start")).toHaveLength(3)
  })

  it("an unknown definition is handed back without consuming an attempt", async () => {
    const store = new ReservingStore(3, { jobType: "retired" })
    const registry = createJobRegistry()
    registry.register(definition(async () => ({ success: true })))
    const result = await dispatch(store, registry)
    expect(result).toMatchObject({ claimed: 1, retried: 1 })
    expect(store.job).toMatchObject({ status: "retrying", currentAttempt: 0 })
    expect(store.calls).toEqual(["claimDue", "renewLease", "start", "release"])
  })

  it("dead-letters an unknown definition past its window with the started attempt", async () => {
    const store = new ReservingStore(3, { jobType: "retired", lastError: "Unknown job definition: retired@1 (unrunnable since 1970-01-01T00:00:00.000Z)" })
    const registry = createJobRegistry()
    registry.register(definition(async () => ({ success: true })))
    const result = await dispatchDueJobs({ store, registry, workerId: "w1", leaseDurationMs: 30_000, claimLimit: 1, requester, clock: { now: () => new Date(48 * 3_600_000), sleep: () => new Promise(() => undefined) } })
    expect(result).toMatchObject({ claimed: 1, deadLettered: 1 })
    expect(store.calls).toContain("markFailed:1")
    expect(store.job).toMatchObject({ status: "dead_letter", currentAttempt: 1 })
  })
})
