import { setFlagsFromString } from "node:v8"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { ConfigurationError } from "@xonava/core/domain"
import { createJobRegistry, dispatchDueJobs, JobCapacityError, type DispatcherConfig, type JobDefinition, type JobResult, type JobStore, type StoredJob } from "@xonava/core/execution"
import { createShutdownCoordinator } from "@xonava/core/execution"
import { withTestAuthority } from "../../../../core/src/execution/__tests__/authorityFixtures"
import type { NumberSettingRule } from "@xonava/core/domain"
import { WORKER_THREAD_POOL_RULES, createWorkerThreadPool, threadedJob, ThreadJobError, type ThreadedJobOptions, type WorkerThreadPool, type WorkerThreadPoolOptions } from "../workerThreads"
import { respawnDelayMs } from "../respawnDelay"

const MODULE = new URL("./fixtures/tasks.mjs", import.meta.url)
const pools: WorkerThreadPool[] = []

async function pool(options: Partial<WorkerThreadPoolOptions> = {}): Promise<WorkerThreadPool> {
  const created = await createWorkerThreadPool({ module: MODULE, size: 1, stopGraceMs: 100, ...options })
  pools.push(created)
  return created
}

const workerHandles = (): number => process.getActiveResourcesInfo().filter((name) => name === "Worker").length

// Node ignores a thread's memory limit while a process-wide heap flag is set, as NODE_OPTIONS may do for this run.
beforeAll(() => { setFlagsFromString("--max-old-space-size=0") })

afterEach(async () => {
  await Promise.all(pools.splice(0).map(async (created) => {
    await created.terminate()
    expect(created.threads).toBe(0)
  }))
})

const failure = (promise: Promise<unknown>): Promise<ThreadJobError> => promise.then(() => { throw new Error("expected a failure") }, (error: unknown) => error as ThreadJobError)

/** A one-job store with the real stores' reserve, start and release rules, and a lease the test can take away. */
function memoryStore() {
  let job: StoredJob = withTestAuthority({
    id: "job-1", jobType: "job", jobVersion: 1, tenantId: null, scope: "system", executionScope: { kind: "system", systemKey: "framework" }, payload: "{}",
    status: "pending", priority: 0, attemptsCompleted: 0, currentAttempt: 0, maxAttempts: 3, runAt: new Date(0), nextAttemptAt: new Date(0), leaseOwner: null, leaseExpiresAt: null, claimToken: null,
    idempotencyKey: null, fingerprint: "fp", correlationId: null, lastError: null, resultPayload: null, metadata: null, partitionKey: null, createdAt: new Date(0), startedAt: null, completedAt: null,
  })
  const state = { lost: false, renewals: 0, outcome: "" as string, error: "" }
  const held = () => ({ ...job, reserved: job.startedAt === null, fence: { token: "1", resource: `job:${job.id}`, ownerId: "worker" } }) as unknown as StoredJob
  const end = (outcome: string) => vi.fn(async (args: { error?: string; reason?: string }) => {
    if (state.lost) return { applied: false as const, reason: "fenced-out" as const }
    state.outcome = outcome
    state.error = args.error ?? args.reason ?? ""
    return { applied: true as const }
  })
  const store = {
    capabilities: { reserveStart: true as const, atomicTerminalHistory: false },
    claimDue: vi.fn(async () => { job = { ...job, status: "running" }; return [held()] }),
    start: vi.fn(async () => { job = { ...job, currentAttempt: 1, startedAt: new Date() }; return { applied: true as const, job: held() } }),
    renewLease: vi.fn(async () => { state.renewals += 1; return !state.lost }),
    markSucceeded: end("succeeded"),
    markRetrying: end("retrying"),
    markFailed: end("failed"),
    release: end("released"),
  }
  return { store: store as unknown as JobStore, state }
}

function run<TInput, TOutput>(options: ThreadedJobOptions<Record<string, unknown>, TInput, TOutput>, config: Partial<DispatcherConfig> = {}, definition: Partial<JobDefinition> = {}) {
  const { store, state } = memoryStore()
  const registry = createJobRegistry()
  registry.register({ type: "job", version: 1, scope: "system", maxAttempts: 3, retryDelayMs: 10, retryBackoffMultiplier: 1, decodePayload: (input: unknown) => input as Record<string, unknown>, execute: threadedJob(options), ...definition })
  const done = dispatchDueJobs({ store, registry, workerId: "worker", leaseDurationMs: 30_000, claimLimit: 1, requester: { scope: "system" }, ...config })
  return { done, state }
}

const commit = () => vi.fn((_context: unknown, _output: unknown): JobResult => ({ success: true }))

describe("threaded jobs under the dispatcher", () => {
  it("keeps the parent's event loop free, which the same work inline does not", async () => {
    const threads = await pool()
    const ticks = async (work: () => Promise<unknown>): Promise<number> => {
      let count = 0
      const timer = setInterval(() => { count += 1 }, 10)
      await work()
      clearInterval(timer)
      return count
    }
    const threaded = await ticks(() => threads.run("burn", { ms: 500 }))
    const { burn } = await import(MODULE.href) as { burn: (input: { ms: number }) => unknown }
    const inline = await ticks(async () => burn({ ms: 500 }))
    expect(inline).toBeLessThanOrEqual(1)
    expect(threaded).toBeGreaterThan(15)
  })

  it("renews the lease while the thread computes, then commits in the parent", async () => {
    const threads = await pool()
    const committed = commit()
    const world = run({ pool: threads, task: "burn", prepare: () => ({ ms: 600 }), commit: committed }, { leaseDurationMs: 300 }, { timeoutMs: 5_000 })
    expect(await world.done).toMatchObject({ succeeded: 1 })
    expect(world.state.renewals).toBeGreaterThan(3)
    expect(committed).toHaveBeenCalledWith(expect.objectContaining({ jobId: "job-1" }), { burnt: 600 })
  })

  it.each(["polite", "stubborn"])("never commits a task that timed out (%s)", async (task) => {
    const threads = await pool()
    const committed = commit()
    const world = run({ pool: threads, task, prepare: () => ({}), commit: committed }, {}, { timeoutMs: 200 })
    expect(await world.done).toMatchObject({ retried: 1, succeeded: 0 })
    expect(committed).not.toHaveBeenCalled()
    // The thread is usable again: kept if it stopped by itself, replaced if it had to be terminated.
    expect(await threads.run("echo", 1)).toBe(1)
  })

  it("stops the thread and commits nothing when the lease is lost", async () => {
    const threads = await pool()
    const committed = commit()
    const world = run({ pool: threads, task: "stubborn", prepare: () => ({}), commit: committed }, { leaseDurationMs: 300 }, { timeoutMs: 10_000 })
    await vi.waitFor(() => expect(world.state.renewals).toBeGreaterThan(0))
    world.state.lost = true
    expect(await world.done).toMatchObject({ leaseLost: 1, succeeded: 0 })
    expect(committed).not.toHaveBeenCalled()
    expect(await threads.run("echo", 2)).toBe(2)
  })

  it("refuses the commit when the lease went without the heartbeat having noticed", async () => {
    const threads = await pool()
    const committed = commit()
    let lose = () => {}
    const world = run({ pool: threads, task: "sleep", prepare: () => { lose(); return { ms: 10 } }, commit: committed })
    lose = () => { world.state.lost = true }
    expect(await world.done).toMatchObject({ leaseLost: 1 })
    expect(committed).not.toHaveBeenCalled()
  })

  it("releases the claim of a job stopped by the shutdown deadline", async () => {
    const threads = await pool()
    const release = new AbortController()
    const committed = commit()
    const world = run({ pool: threads, task: "stubborn", prepare: () => { setTimeout(() => release.abort(), 50); return {} }, commit: committed }, { releaseSignal: release.signal })
    expect(await world.done).toMatchObject({ released: 1, unsettled: 0 })
    expect(world.state.outcome).toBe("released")
    expect(committed).not.toHaveBeenCalled()
  })

  it("releases the job, spending no attempt, when the pool is full or closed", async () => {
    const threads = await pool({ maxQueue: 0 })
    const busy = threads.run("sleep", { ms: 200 })
    const full = run({ pool: threads, task: "echo", prepare: () => 1, commit: commit() })
    expect(await full.done).toMatchObject({ retried: 1 })
    expect(full.state.outcome).toBe("released")
    await busy
    await threads.close()
    const closed = run({ pool: threads, task: "echo", prepare: () => 1, commit: commit() })
    await closed.done
    expect(closed.state.outcome).toBe("released")
  })

  it.each([
    ["fail", "retrying", "Thread task fail threw TypeError"],
    ["refuse", "failed", "Thread task refuse threw RangeError"],
    ["crash", "retrying", "Thread task crash failed: the thread stopped unexpectedly"],
  ])("records %s with a sanitized message", async (task, outcome, message) => {
    const threads = await pool()
    const world = run({ pool: threads, task, prepare: () => ({}), commit: commit() })
    await world.done
    expect(world.state).toMatchObject({ outcome, error: message })
  })

  it("passes progress to the parent in order, without overlapping calls", async () => {
    const threads = await pool()
    const seen: unknown[] = []
    let active = 0
    const world = run({ pool: threads, task: "progress", prepare: () => ({ count: 5 }), commit: commit(), onProgress: async (_context, value) => {
      expect(++active).toBe(1)
      await new Promise((resolve) => setTimeout(resolve, 1))
      active -= 1
      seen.push(value)
    } })
    await world.done
    expect(seen.at(-1)).toBe(5)
    expect(seen).toEqual([...seen].sort())
  })

  it("keeps only the latest report while one is being written", async () => {
    const threads = await pool()
    const seen: unknown[] = []
    await run({ pool: threads, task: "progressFlood", prepare: () => ({ count: 200 }), commit: commit(), onProgress: async (_context, value) => {
      seen.push(value)
      await new Promise((resolve) => setTimeout(resolve, 100))
    } }).done
    expect(seen).toEqual([1, 200])
  })

  it("fails the job, committing nothing, when progress cannot be recorded", async () => {
    const threads = await pool()
    const committed = commit()
    const world = run({ pool: threads, task: "progress", prepare: () => ({ count: 3 }), commit: committed, onProgress: () => { throw new Error("progress refused") } })
    await world.done
    expect(world.state).toMatchObject({ outcome: "retrying", error: "progress refused" })
    expect(committed).not.toHaveBeenCalled()
  })

  it("refuses the context, its authority and anything that is not plain data", async () => {
    const threads = await pool()
    class Session { token = "wf-1" }
    const shared = new Uint8Array(new SharedArrayBuffer(1))
    const inputs: ((context: { authority: unknown }) => unknown)[] = [
      (context) => context,
      (context) => ({ nested: [context.authority] }),
      () => ({ call: () => 1 }),
      () => new Session(),
      () => new Map([["a", new Session()]]),
      () => new Set([Symbol("a")]),
      () => ({ [Symbol("a")]: 1 }),
      () => ({ get secret() { return "wf-1" } }),
      () => shared,
      () => ({ pending: Promise.resolve() }),
    ]
    for (const prepare of inputs) {
      const committed = commit()
      const world = run({ pool: threads, task: "echo", prepare, commit: committed })
      await world.done
      expect(world.state.outcome).toBe("failed")
      expect(world.state.error).toMatch(/^Thread input.* is .*Fix:/)
      expect(committed).not.toHaveBeenCalled()
    }
  })

  it("drains under the shutdown coordinator", async () => {
    const threads = await pool()
    const shutdown = createShutdownCoordinator({ drainTimeoutMs: 100 })
    shutdown.register("threads", { stop: () => threads.close(), force: () => threads.terminate() })
    const running = failure(threads.run("stubborn", {}))
    const report = await shutdown.run()
    expect(report.ok).toBe(true)
    expect(await running).toBeInstanceOf(JobCapacityError)
    expect(threads.threads).toBe(0)
  })
})

describe("worker thread pool", () => {
  it("lists only the module's functions and refuses any other name", async () => {
    const threads = await pool()
    expect(threads.tasks).toContain("echo")
    expect(threads.tasks).not.toContain("notAFunction")
    expect(() => threadedJob({ pool: threads, task: "toString", prepare: () => 1, commit: commit() })).toThrow(ConfigurationError)
    await expect(threads.run("missing", 1)).rejects.toThrow(ConfigurationError)
  })

  it("copies plain data, taken when the task is submitted", async () => {
    const threads = await pool()
    const input = { list: [1], map: new Map([["a", 1]]), set: new Set([2]), at: new Date(0), bytes: new Uint8Array([3]), pattern: /a/, buffer: new ArrayBuffer(1), none: null, bare: Object.assign(Object.create(null) as object, { a: 1 }) }
    const first = threads.run("echo", input)
    const second = threads.run("echo", input)
    input.list.push(2)
    expect(await first).toEqual({ ...input, list: [1], bare: { a: 1 } })
    expect(await second).toMatchObject({ list: [1] })
    const cycle: { self?: unknown } = {}
    cycle.self = cycle
    await expect(threads.run("echo", cycle)).resolves.toBeDefined()
    await expect(threads.run("echo", { call: () => 1 })).rejects.toMatchObject({ reason: "input", kind: "permanent" })
  })

  it("gives the thread no environment, arguments or flags unless listed", async () => {
    vi.stubEnv("THREAD_HIDDEN", "wf-1")
    vi.stubEnv("THREAD_SHOWN", "wf-2")
    try {
      const bare = await (await pool()).run("environment", null)
      expect(bare).toEqual({ env: {}, argv: [], execArgv: [] })
      const listed = await (await pool({ env: ["THREAD_SHOWN", "THREAD_UNSET"] })).run("environment", null)
      expect(listed).toMatchObject({ env: { THREAD_SHOWN: "wf-2" } })
      expect(Object.keys((listed as { env: object }).env)).toEqual(["THREAD_SHOWN"])
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it.each([["crash", "crash"], ["exit", "crash"], ["reject", "crash"], ["exhaust", "out_of_memory"]])("replaces the thread after %s", async (task, reason) => {
    const onError = vi.fn()
    const threads = await pool({ onError, resourceLimits: { maxOldGenerationSizeMb: 32 } })
    const error = await failure(threads.run(task, null))
    expect(error).toMatchObject({ reason, kind: "retryable" })
    expect(error.message).not.toMatch(/boom|unhandled/)
    expect(onError).toHaveBeenCalledWith(expect.anything(), { task, reason })
    expect(await threads.run("echo", 3)).toBe(3)
    expect(threads.threads).toBe(1)
  }, 30_000)

  it("refuses to start when a process-wide heap flag makes Node ignore the memory limit", async () => {
    setFlagsFromString("--max-old-space-size=1024")
    try {
      const limited = { resourceLimits: { maxOldGenerationSizeMb: 32 } }
      await expect(pool(limited)).rejects.toThrow(/resourceLimits have no effect: a Node heap flag gives each thread 1072 MB\. Fix: remove --max-old-space-size/)
      expect(workerHandles()).toBe(0)
      // Without a heap limit, or with one the flag stays under, there is nothing to refuse.
      expect(await (await pool()).run("echo", 1)).toBe(1)
      expect(await (await pool({ resourceLimits: { stackSizeMb: 2 } })).run("echo", 2)).toBe(2)
      expect(await (await pool({ resourceLimits: { maxOldGenerationSizeMb: 2048 } })).run("echo", 3)).toBe(3)
    } finally {
      setFlagsFromString("--max-old-space-size=0")
    }
  })

  it.each([[{ maxOldGenerationSizeMb: 8 }], [{ maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 1 }], [{ maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 100 }], [{ maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 16 }]])("accepts a limit Node applies: %j", async (resourceLimits) => {
    expect(await (await pool({ resourceLimits })).run("echo", 1)).toBe(1)
  })

  it("keeps the thread after a task throws or returns something uncopyable, even with a failing logger", async () => {
    const onError = vi.fn(() => { throw new Error("logger down") })
    const threads = await pool({ onError })
    await expect(threads.run("fail", null)).rejects.toThrow("Thread task fail threw TypeError")
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "row wf-1 is bad" }), { task: "fail", reason: "task" })
    await expect(threads.run("oddName", null)).rejects.toThrow("Thread task oddName threw Error")
    await expect(threads.run("throwUncopyable", null)).rejects.toMatchObject({ reason: "task" })
    await expect(threads.run("returnFunction", null)).rejects.toMatchObject({ reason: "output", kind: "permanent" })
  })

  it("doubles the wait with each crash in a row, up to the longest", () => {
    expect([0, 1, 2, 3, 4, 5, 6, 60].map((crashes) => respawnDelayMs(crashes, 100, 1_000))).toEqual([0, 0, 100, 200, 400, 800, 1_000, 1_000])
  })

  it("replaces a thread it ended itself at once, even after a crash loop", async () => {
    const wait = vi.spyOn(globalThis, "setTimeout")
    try {
      const threads = await pool({ maxQueue: 5, baseDelayMs: 321, maxDelayMs: 321 })
      for (let crash = 0; crash < 2; crash++) await failure(threads.run("exit", null))
      const stop = new AbortController()
      const running = failure(threads.run("stubborn", null, { signal: stop.signal }))
      setTimeout(() => stop.abort(), 1_000)
      expect((await running).reason).toBe("cancelled")
      expect(await threads.run("echo", 1)).toBe(1)
      // Only the second crash waited.
      expect(wait.mock.calls.filter(([, ms]) => ms === 321)).toHaveLength(1)
    } finally { wait.mockRestore() }
  }, 30_000)

  it("starts no thread after it was terminated while one was waiting to be replaced", async () => {
    const threads = await pool({ maxQueue: 5, baseDelayMs: 200, maxDelayMs: 200 })
    for (let crash = 0; crash < 2; crash++) await failure(threads.run("exit", null))
    await threads.terminate()
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(threads.threads).toBe(0)
    expect(workerHandles()).toBe(0)
  })

  it("backs off a crash loop and recovers", async () => {
    const threads = await pool({ maxQueue: 5 })
    const started = Date.now()
    for (let crash = 0; crash < 5; crash++) await failure(threads.run("exit", null))
    // Replacements wait 0, 100, 200 and 400 ms before the fifth task can run.
    expect(Date.now() - started).toBeGreaterThanOrEqual(700)
    expect(await threads.run("echo", 4)).toBe(4)
    // A success ends the loop: the next replacement is immediate again.
    const again = Date.now()
    await failure(threads.run("exit", null))
    await threads.run("echo", 5)
    expect(Date.now() - again).toBeLessThan(700)
  }, 30_000)

  it("waits between crashes as long as it is told", async () => {
    const threads = await pool({ maxQueue: 5, baseDelayMs: 10, maxDelayMs: 100 })
    const started = Date.now()
    for (let crash = 0; crash < 5; crash++) await failure(threads.run("exit", null))
    // 0, 10, 20 and 40 ms.
    expect(Date.now() - started).toBeGreaterThanOrEqual(70)
    const capped = await pool({ maxQueue: 5, baseDelayMs: 100, maxDelayMs: 100 })
    const again = Date.now()
    for (let crash = 0; crash < 6; crash++) await failure(capped.run("exit", null))
    // 0 and four times 100 ms; without the cap it would be 1500 ms.
    expect(Date.now() - again).toBeGreaterThanOrEqual(400)
  }, 30_000)

  it.each(Object.entries(WORKER_THREAD_POOL_RULES) as [string, NumberSettingRule][])("refuses %s outside its range", async (name, { min, max }) => {
    for (const value of [min - 1, max + 1, min + 0.5]) await expect(pool({ [name]: value })).rejects.toThrow(`Worker thread pool.${name} must be a whole number from ${min} to ${max}`)
    await expect(pool({ baseDelayMs: 200, maxDelayMs: 100 })).rejects.toThrow("baseDelayMs is 200, more than maxDelayMs 100")
  })

  it("bounds the queue and drops a waiting task that is cancelled", async () => {
    const threads = await pool({ maxQueue: 1 })
    const running = threads.run("sleep", { ms: 100 })
    const cancel = new AbortController()
    const waiting = failure(threads.run("echo", 1, { signal: cancel.signal }))
    await expect(threads.run("echo", 2)).rejects.toThrow(JobCapacityError)
    cancel.abort()
    expect(await waiting).toMatchObject({ reason: "cancelled" })
    await expect(threads.run("echo", 3, { signal: cancel.signal })).rejects.toMatchObject({ reason: "cancelled" })
    await expect(threads.run("echo", 4)).resolves.toBe(4)
    await running
  })

  it("close lets running and waiting tasks finish, then ends every thread", async () => {
    const before = workerHandles()
    const threads = await pool({ size: 2 })
    const work = Promise.all([1, 2, 3].map((value) => threads.run("sleep", { ms: 50 * value })))
    const closed = threads.close()
    expect(threads.close()).toBe(closed)
    await expect(threads.run("echo", 1)).rejects.toThrow(JobCapacityError)
    await closed
    expect(await work).toEqual([50, 100, 150])
    expect(threads.threads).toBe(0)
    await vi.waitFor(() => expect(workerHandles()).toBeLessThanOrEqual(before))
  })

  it("terminate stops running tasks and hands waiting ones back", async () => {
    const threads = await pool()
    const running = failure(threads.run("stubborn", null))
    const waiting = failure(threads.run("echo", 1))
    await threads.terminate()
    expect(await running).toBeInstanceOf(JobCapacityError)
    expect(await waiting).toBeInstanceOf(JobCapacityError)
    expect(threads.threads).toBe(0)
  })

  it("refuses settings and modules that could not work, leaving no thread behind", async () => {
    const before = workerHandles()
    for (const options of [
      { size: 0 }, { size: 65 }, { size: 1.5 }, { maxQueue: -1 }, { stopGraceMs: 60_001 }, { env: [""] },
      { module: "./tasks.mjs" as unknown as URL }, { module: new URL("data:text/javascript,export function a(){}") },
      { module: new URL("./fixtures/absent.mjs", import.meta.url) }, { module: new URL("./fixtures/empty.mjs", import.meta.url) },
    ]) {
      await expect(pool(options)).rejects.toThrow(ConfigurationError)
    }
    await vi.waitFor(() => expect(workerHandles()).toBeLessThanOrEqual(before))
  })
})
