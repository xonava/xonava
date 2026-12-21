import { describe, expect, it, vi } from "vitest"
import { authorityGapCheckDue, DEFAULT_AUTHORITY_GAP_CHECK_INTERVAL_MS } from "../authorityGapCheck"
import { dispatchDueJobs, type DispatcherConfig } from "../dispatcher"
import { abortableSleep } from "../abortableSleep"
import { runDispatchLoop } from "../dispatchLoop"
import { createJobRegistry } from "../jobRegistry"
import type { JobStore, StoredJob } from "../types"
import { withTestAuthority } from "./authorityFixtures"

const T0 = new Date("2030-01-01T00:00:00.000Z")
const job = (id: string): StoredJob => withTestAuthority({
  id, jobType: "job", jobVersion: 1, tenantId: null, scope: "system", executionScope: { kind: "system", systemKey: "framework" }, payload: "{}",
  status: "running", priority: 0, attemptsCompleted: 0, currentAttempt: 0, maxAttempts: 3, runAt: T0, nextAttemptAt: T0, leaseOwner: "worker", leaseExpiresAt: new Date(T0.getTime() + 60_000), claimToken: `token-${id}`,
  idempotencyKey: null, fingerprint: "fp", correlationId: null, lastError: null, resultPayload: null, metadata: null, partitionKey: null, createdAt: T0, startedAt: null, completedAt: null, reserved: true,
})

function store(claimed: () => StoredJob[], renew: () => Promise<boolean> = async () => true) {
  const value = {
    capabilities: { reserveStart: true as const, atomicTerminalHistory: false },
    enqueue: vi.fn(), getById: vi.fn(), getByCorrelationId: vi.fn(), getLatestPriorScheduleExecution: vi.fn(), getByIdempotencyKey: vi.fn(),
    claimDue: vi.fn(async () => claimed()), start: vi.fn(async () => ({ applied: false as const, reason: "fenced-out" as const })),
    renewLease: vi.fn(renew), markSucceeded: vi.fn(), markRetrying: vi.fn(), markFailed: vi.fn(), release: vi.fn(), cancel: vi.fn(), findPending: vi.fn(),
    countWithoutAuthority: vi.fn(async () => 0),
  }
  return value as typeof value & JobStore
}
const cfg = (s: JobStore, extra: Partial<DispatcherConfig> = {}, now = () => T0): DispatcherConfig => ({
  store: s, registry: createJobRegistry(), workerId: "worker", leaseDurationMs: 30_000, claimLimit: 5, requester: { scope: "system" },
  clock: { now, sleep: async () => undefined }, ...extra,
})

describe("authority gap check", () => {
  it("is due on the first call for a store and worker, then only once the interval has passed", () => {
    const target = {}
    const at = (ms: number) => new Date(T0.getTime() + ms)
    expect(authorityGapCheckDue(target, "a", at(0), 1000)).toBe(true)
    expect(authorityGapCheckDue(target, "a", at(999), 1000)).toBe(false)
    expect(authorityGapCheckDue(target, "a", at(1000), 1000)).toBe(true)
    expect(authorityGapCheckDue(target, "b", at(1000), 1000)).toBe(true)
    expect(authorityGapCheckDue({}, "a", at(1000), 1000)).toBe(true)
  })
  it("checks every tick at 0 and defaults to five minutes", () => {
    const target = {}
    expect(authorityGapCheckDue(target, "a", T0, 0)).toBe(true)
    expect(authorityGapCheckDue(target, "a", T0, 0)).toBe(true)
    const other = {}
    expect(authorityGapCheckDue(other, "a", T0, undefined)).toBe(true)
    expect(authorityGapCheckDue(other, "a", new Date(T0.getTime() + DEFAULT_AUTHORITY_GAP_CHECK_INTERVAL_MS - 1), undefined)).toBe(false)
    expect(authorityGapCheckDue(other, "a", new Date(T0.getTime() + DEFAULT_AUTHORITY_GAP_CHECK_INTERVAL_MS), undefined)).toBe(true)
  })
  it("treats a clock that moved backwards as due", () => {
    const target = {}
    authorityGapCheckDue(target, "a", new Date(T0.getTime() + 10_000), 60_000)
    expect(authorityGapCheckDue(target, "a", T0, 60_000)).toBe(true)
  })
  it("counts at the first tick only, then after the interval; 0 counts every tick", async () => {
    let clock = T0
    const s = store(() => [])
    const c = cfg(s, { authorityGapCheckIntervalMs: 60_000 }, () => clock)
    await dispatchDueJobs(c); await dispatchDueJobs(c)
    expect(s.countWithoutAuthority).toHaveBeenCalledTimes(1)
    clock = new Date(T0.getTime() + 60_000)
    await dispatchDueJobs(c)
    expect(s.countWithoutAuthority).toHaveBeenCalledTimes(2)
    const every = store(() => [])
    await dispatchDueJobs(cfg(every, { authorityGapCheckIntervalMs: 0 })); await dispatchDueJobs(cfg(every, { authorityGapCheckIntervalMs: 0 }))
    expect(every.countWithoutAuthority).toHaveBeenCalledTimes(2)
  })
  it("rejects a negative, fractional or non-numeric interval", async () => {
    for (const bad of [-1, 1.5, Number.NaN, Infinity]) await expect(dispatchDueJobs(cfg(store(() => []), { authorityGapCheckIntervalMs: bad }))).rejects.toThrow(/authorityGapCheckIntervalMs/)
  })
})

describe("job dispatcher concurrency", () => {
  async function peak(concurrency: number | undefined, jobs = 5): Promise<number> {
    let inFlight = 0
    let max = 0
    const s = store(() => Array.from({ length: jobs }, (_, i) => job(`job-${i}`)), async () => {
      inFlight++; max = Math.max(max, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 5))
      inFlight--
      return true
    })
    const result = await dispatchDueJobs(cfg(s, concurrency === undefined ? {} : { concurrency }))
    expect(result.claimed).toBe(jobs)
    expect(s.renewLease).toHaveBeenCalledTimes(jobs)
    return max
  }
  it("runs claimed jobs one after another by default", async () => { expect(await peak(undefined)).toBe(1) })
  it("runs up to `concurrency` claimed jobs at once and processes every one", async () => {
    expect(await peak(3)).toBe(3)
    expect(await peak(5, 2)).toBe(2)
  })
  it("rejects a concurrency that is not an integer from 1 to claimLimit", async () => {
    for (const bad of [0, -1, 1.5, 6, Number.NaN]) await expect(dispatchDueJobs(cfg(store(() => []), { concurrency: bad }))).rejects.toThrow(/concurrency/)
  })
})

describe("runDispatchLoop", () => {
  function harness(claims: number[], extra: Partial<Parameters<typeof runDispatchLoop>[0]> = {}) {
    const controller = new AbortController()
    const waits: number[] = []
    let ticks = 0
    const run = runDispatchLoop({
      tick: async () => { const claimed = claims[ticks++] ?? 0; if (ticks >= claims.length) controller.abort(); return { claimed } },
      pollIntervalMs: 100, signal: controller.signal, sleep: async (ms) => { waits.push(ms) }, ...extra,
    })
    return { run, waits, controller, ticks: () => ticks }
  }
  it("lengthens the wait after each empty tick up to the cap, and resets it when work is claimed", async () => {
    const h = harness([0, 0, 0, 0, 3, 0, 0], { maxIdleIntervalMs: 500 })
    await h.run
    expect(h.waits).toEqual([200, 400, 500, 500, 100, 200])
  })
  it("keeps a flat interval by default", async () => {
    const h = harness([0, 0, 0, 1])
    await h.run
    expect(h.waits).toEqual([100, 100, 100])
  })
  it("honours the multiplier and never waits less than the base", async () => {
    const h = harness([0, 0, 0], { maxIdleIntervalMs: 10_000, idleBackoffMultiplier: 1.5 })
    await h.run
    expect(h.waits).toEqual([150, 225])
    const flat = harness([0, 0, 0], { maxIdleIntervalMs: 10_000, idleBackoffMultiplier: 1 })
    await flat.run
    expect(flat.waits).toEqual([100, 100])
  })
  it("applies jitter around the wait", async () => {
    const low = harness([1, 1, 1], { jitter: 0.5, random: () => 0 })
    await low.run
    expect(low.waits).toEqual([50, 50])
    const high = harness([1, 1, 1], { jitter: 0.5, random: () => 0.999999 })
    await high.run
    expect(high.waits.every((ms) => ms >= 149 && ms <= 150)).toBe(true)
  })
  it("reports a failed tick, treats it as idle and keeps running", async () => {
    const controller = new AbortController()
    const errors: unknown[] = []
    const waits: number[] = []
    let ticks = 0
    await runDispatchLoop({
      tick: async () => { if (++ticks === 3) controller.abort(); throw new Error("db down") },
      pollIntervalMs: 100, maxIdleIntervalMs: 1000, signal: controller.signal, sleep: async (ms) => { waits.push(ms) }, onError: (error) => { errors.push(error); throw new Error("reporter failed") },
    })
    expect(errors).toHaveLength(3)
    expect(waits).toEqual([200, 400])
  })
  it("stops without ticking when already aborted, and does not sleep after the stop", async () => {
    const controller = new AbortController(); controller.abort()
    const tick = vi.fn(async () => ({ claimed: 0 }))
    await runDispatchLoop({ tick, pollIntervalMs: 10, signal: controller.signal })
    expect(tick).not.toHaveBeenCalled()
    const h = harness([0])
    await h.run
    expect(h.waits).toEqual([])
  })
  it("ends its real wait when the signal aborts", async () => {
    const controller = new AbortController()
    const started = Date.now()
    const run = runDispatchLoop({ tick: async () => ({ claimed: 0 }), pollIntervalMs: 60_000, signal: controller.signal })
    setTimeout(() => controller.abort(), 10)
    await run
    expect(Date.now() - started).toBeLessThan(5_000)
  })
  it("accepts the timer limit and a pollIntervalMs of 1, and names the option it refuses", async () => {
    const signal = new AbortController().signal
    const tick = async () => ({ claimed: 0 })
    const limit = 2_147_483_647
    for (const [options, name] of [
      [{ pollIntervalMs: 0 }, /pollIntervalMs/], [{ pollIntervalMs: limit + 1 }, /pollIntervalMs/], [{ maxIdleIntervalMs: 99 }, /maxIdleIntervalMs/], [{ maxIdleIntervalMs: limit + 1 }, /maxIdleIntervalMs/],
      [{ idleBackoffMultiplier: 0.99 }, /idleBackoffMultiplier/], [{ jitter: 1.01 }, /jitter/], [{ jitter: -0.01 }, /jitter/], [{ tick: "x" as never }, /tick/], [{ signal: {} as never }, /signal/],
    ] as const) await expect(runDispatchLoop({ tick, pollIntervalMs: 100, signal, ...options })).rejects.toThrow(name)
    const done = new AbortController(); done.abort()
    for (const options of [{ pollIntervalMs: 1 }, { pollIntervalMs: limit, maxIdleIntervalMs: limit }, { idleBackoffMultiplier: 1 }, { jitter: 1 }, { jitter: 0 }]) await expect(runDispatchLoop({ tick, pollIntervalMs: 100, signal: done.signal, ...options })).resolves.toBeUndefined()
  })
  it("never waits past the timer limit, even with jitter on a maximal interval", async () => {
    const controller = new AbortController()
    const waits: number[] = []
    await runDispatchLoop({ tick: async () => { controller.abort(); return { claimed: 1 } }, pollIntervalMs: 2_147_483_647, jitter: 1, random: () => 0.999999, signal: new AbortController().signal, sleep: async (ms) => { waits.push(ms); throw new Error("stop") } }).catch(() => undefined)
    expect(waits).toEqual([2_147_483_647])
  })
  it("rejects invalid options", async () => {
    const signal = new AbortController().signal
    const tick = async () => ({ claimed: 0 })
    const bad: Array<Partial<Parameters<typeof runDispatchLoop>[0]>> = [
      { pollIntervalMs: 0 }, { pollIntervalMs: 1.5 }, { pollIntervalMs: 2 ** 31 }, { maxIdleIntervalMs: 50 }, { maxIdleIntervalMs: 2 ** 31 },
      { idleBackoffMultiplier: 0.5 }, { idleBackoffMultiplier: Number.NaN }, { jitter: -0.1 }, { jitter: 1.1 }, { tick: undefined as never }, { signal: undefined as never },
    ]
    for (const options of bad) await expect(runDispatchLoop({ tick, pollIntervalMs: 100, signal, ...options })).rejects.toThrow()
  })
})

describe("abortableSleep", () => {
  it("resolves after the delay, and not before", async () => {
    vi.useFakeTimers()
    try {
      let done = false
      void abortableSleep(1000).then(() => { done = true })
      await vi.advanceTimersByTimeAsync(999)
      expect(done).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(done).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
    } finally { vi.useRealTimers() }
  })
  it("resolves at once when already aborted, without a timer", async () => {
    vi.useFakeTimers()
    try {
      const controller = new AbortController(); controller.abort()
      await abortableSleep(60_000, controller.signal)
      expect(vi.getTimerCount()).toBe(0)
    } finally { vi.useRealTimers() }
  })
  it("resolves early on abort and clears its timer; a finished sleep leaves no abort listener behind", async () => {
    vi.useFakeTimers()
    try {
      const controller = new AbortController()
      const pending = abortableSleep(60_000, controller.signal)
      controller.abort()
      await pending
      expect(vi.getTimerCount()).toBe(0)
      const added: string[] = []
      const removed: string[] = []
      const signal = { aborted: false, addEventListener: (type: string, _l: unknown, o: unknown) => { added.push(`${type}:${JSON.stringify(o)}`) }, removeEventListener: (type: string) => { removed.push(type) } } as unknown as AbortSignal
      const done = abortableSleep(10, signal)
      await vi.advanceTimersByTimeAsync(10)
      await done
      expect(added).toEqual(['abort:{"once":true}'])
      expect(removed).toEqual(["abort"])
    } finally { vi.useRealTimers() }
  })
})
