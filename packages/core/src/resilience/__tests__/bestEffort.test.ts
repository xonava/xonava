import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { dispatchDueJobs, type DispatcherConfig, type JobStore } from "../../execution"
import { createJobRegistry } from "../../execution/jobRegistry"
import { checkRateLimit } from "../../rate-limit"
import { createWorkflowRegistry, dispatchWorkflows, type WorkflowStore } from "../../workflow"
import { TimeoutError } from "../../domain/errors"
import { BEST_EFFORT_WAIT_MS, waitForBestEffort } from "../bestEffort"

const never = () => new Promise<never>(() => undefined)

/** Whether `work` is still open after `ms` of fake time. */
async function openAfter(work: Promise<unknown>, ms: number): Promise<boolean> {
  let open = true
  work.then(() => { open = false }, () => { open = false })
  await vi.advanceTimersByTimeAsync(ms)
  return open
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe("waitForBestEffort", () => {
  it("answers and fails as the work does, and leaves no timer behind", async () => {
    await expect(waitForBestEffort(Promise.resolve(7))).resolves.toBe(7)
    await expect(waitForBestEffort(Promise.reject(new Error("no")))).rejects.toThrow("no")
    expect(vi.getTimerCount()).toBe(0)
  })

  it("stops waiting at the limit, and drops a failure that comes later", async () => {
    let fail!: (error: Error) => void
    const waited = waitForBestEffort(new Promise((_resolve, reject) => { fail = reject }), 100)
    const outcome = expect(waited).rejects.toThrow(new TimeoutError("Best-effort work did not finish in time, so it is no longer waited for"))
    expect(await openAfter(waited, 99)).toBe(true)
    expect(await openAfter(waited, 1)).toBe(false)
    await outcome
    fail(new Error("late"))
    await vi.advanceTimersByTimeAsync(1)
  })

  it("waits five seconds by default", async () => {
    expect(BEST_EFFORT_WAIT_MS).toBe(5_000)
    const waited = waitForBestEffort(never())
    waited.catch(() => undefined)
    expect(await openAfter(waited, 4_999)).toBe(true)
    expect(await openAfter(waited, 1)).toBe(false)
  })
})

describe("best-effort calls that never answer", () => {
  const jobs = (leaseDurationMs: number) => dispatchDueJobs({
    store: { capabilities: { reserveStart: true }, start: never, claimDue: async () => [], countWithoutAuthority: never } as unknown as JobStore, registry: createJobRegistry(), workerId: "worker", leaseDurationMs, claimLimit: 1, requester: { scope: "system" },
  } as DispatcherConfig)
  const workflows = (leaseDurationMs: number) => dispatchWorkflows({ store: { claimDue: async () => [], countWithoutAuthority: never } as unknown as WorkflowStore, registry: createWorkflowRegistry(), workerId: "worker", leaseDurationMs, claimLimit: 1 })

  it.each([["jobs", jobs], ["workflows", workflows]])("the count of %s without authority holds dispatch back for a third of the lease, at most five seconds", async (_name, dispatch) => {
    const short = dispatch(3_000)
    expect(await openAfter(short, 999)).toBe(true)
    expect(await openAfter(short, 1)).toBe(false)
    await expect(short).resolves.toMatchObject({ claimed: 0 })
    const long = dispatch(60_000)
    expect(await openAfter(long, 4_999)).toBe(true)
    expect(await openAfter(long, 1)).toBe(false)
  })

  it("a rate-limit store is given up only where the limit is declared fail-open", async () => {
    const check = (failureMode: "fail-open" | "fail-closed") => checkRateLimit({ store: { increment: never }, key: "key", limit: 3, windowMs: 1_000, consistency: "best-effort", failureMode, nowMs: () => 5_000 })
    const open = check("fail-open")
    expect(await openAfter(open, 5_000)).toBe(false)
    await expect(open).resolves.toEqual({ allowed: true, remaining: 3, resetAt: 6_000 })
    expect(await openAfter(check("fail-closed"), 60_000)).toBe(true)
  })
})
