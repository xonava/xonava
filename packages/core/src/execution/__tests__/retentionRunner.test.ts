import { describe, expect, it } from "vitest"
import { ConfigurationError, ValidationError } from "../../domain/errors"
import {
  DEFAULT_RETENTION_JOB_TYPE, DEFAULT_RETENTION_MAX_BATCHES, DEFAULT_RETENTION_MAX_DURATION_MS, MAX_RETENTION_BATCHES,
  createRetentionRunner, type RetentionBatchResult, type RetentionPrune,
} from "../retentionRunner"
import {
  auditRetentionPrune, idempotencyRetentionPrune, inboxRetentionPrune, jobProgressRetentionPrune, jobRetentionPrune,
  outboxRetentionPrune, outboxTableRetentionPrune, workflowSignalRetentionPrune,
} from "../retentionPrunes"
import { MIN_JOB_RETENTION_MS } from "../jobRetention"

/** A prune over `rows` deletable rows: each batch deletes up to `limit`. */
function counted(name: string, rows: number, limit: number, calls: number[] = []): RetentionPrune & { remaining(): number } {
  let left = rows
  return {
    name, limit, remaining: () => left,
    async run(batch) { calls.push(batch); const deleted = Math.min(left, batch); left -= deleted; return { deleted } },
  }
}

const configError = (fn: () => unknown): string => {
  try { fn() } catch (error) { expect(error).toBeInstanceOf(ConfigurationError); return (error as Error).message }
  throw new Error("expected ConfigurationError")
}

describe("createRetentionRunner batching", () => {
  it("loops a prune in batches of its limit until a batch comes back short", async () => {
    const calls: number[] = []
    const prune = counted("audit", 25, 10, calls)
    const report = await createRetentionRunner({ prunes: [prune] }).run()
    expect(calls).toEqual([10, 10, 10])
    expect(report).toEqual({ ok: true, complete: true, deleted: 25, prunes: [{ name: "audit", deleted: 25, batches: 3, moreRemaining: false, stoppedBy: "drained" }] })
    expect(prune.remaining()).toBe(0)
  })

  it("stops after an exactly-full batch only when the next batch comes back empty", async () => {
    const calls: number[] = []
    const report = await createRetentionRunner({ prunes: [counted("a", 20, 10, calls)] }).run()
    expect(calls).toEqual([10, 10, 10])
    expect(report.prunes[0]).toMatchObject({ deleted: 20, batches: 3, stoppedBy: "drained", moreRemaining: false })
  })

  it("does nothing more for an empty prune after one call", async () => {
    const report = await createRetentionRunner({ prunes: [counted("a", 0, 5)] }).run()
    expect(report.prunes[0]).toMatchObject({ deleted: 0, batches: 1, stoppedBy: "drained" })
    expect(report.deleted).toBe(0)
  })

  it("stops at the batch budget and reports that more remains", async () => {
    const prune = counted("a", 100, 10)
    const report = await createRetentionRunner({ prunes: [prune], maxBatchesPerPrune: 3 }).run()
    expect(report).toMatchObject({ ok: true, complete: false, deleted: 30 })
    expect(report.prunes[0]).toEqual({ name: "a", deleted: 30, batches: 3, moreRemaining: true, stoppedBy: "batches" })
    expect(prune.remaining()).toBe(70)
  })

  it("a budget that is hit exactly as the data runs out still drains when the last batch is short", async () => {
    const report = await createRetentionRunner({ prunes: [counted("a", 25, 10)], maxBatchesPerPrune: 3 }).run()
    expect(report.prunes[0]).toMatchObject({ batches: 3, stoppedBy: "drained", moreRemaining: false })
  })

  it("stops at the time budget between batches, always running at least one batch", async () => {
    let clock = 0
    const prune: RetentionPrune = { name: "a", limit: 10, async run() { clock += 400; return { deleted: 10 } } }
    const report = await createRetentionRunner({ prunes: [prune], maxDurationMsPerPrune: 1000, now: () => clock }).run()
    expect(report.prunes[0]).toEqual({ name: "a", deleted: 30, batches: 3, moreRemaining: true, stoppedBy: "time" })
    const slow: RetentionPrune = { name: "slow", limit: 10, async run() { clock += 5000; return { deleted: 10 } } }
    expect((await createRetentionRunner({ prunes: [slow], maxDurationMsPerPrune: 1000, now: () => clock }).run()).prunes[0]).toMatchObject({ batches: 1, stoppedBy: "time" })
  })

  it("gives every prune its own budget so a large one cannot starve the next", async () => {
    const report = await createRetentionRunner({ prunes: [counted("big", 1000, 10), counted("small", 5, 10)], maxBatchesPerPrune: 2 }).run()
    expect(report.prunes.map((entry) => [entry.name, entry.deleted, entry.stoppedBy])).toEqual([["big", 20, "batches"], ["small", 5, "drained"]])
  })

  it("stops before the next batch when aborted", async () => {
    const controller = new AbortController()
    const prune: RetentionPrune = { name: "a", limit: 10, async run() { controller.abort(); return { deleted: 10 } } }
    const runner = createRetentionRunner({ prunes: [prune, counted("b", 5, 10)] })
    const report = await runner.run({ signal: controller.signal })
    expect(report.prunes[0]).toEqual({ name: "a", deleted: 10, batches: 1, moreRemaining: true, stoppedBy: "aborted" })
    expect(report.prunes[1]).toEqual({ name: "b", deleted: 0, batches: 0, moreRemaining: false, stoppedBy: "aborted" })
    expect(report).toMatchObject({ ok: true, complete: false })
  })

  it("sums undelivered counts and ends an outbox-table prune on a short batch", async () => {
    const results: RetentionBatchResult[] = [{ deleted: 10, undelivered: 0 }, { deleted: 4, undelivered: 6 }]
    const prune: RetentionPrune = { name: "t", limit: 10, async run() { return results.shift()! } }
    const report = await createRetentionRunner({ prunes: [prune] }).run()
    expect(report.prunes[0]).toEqual({ name: "t", deleted: 14, batches: 2, undelivered: 6, moreRemaining: false, stoppedBy: "drained" })
  })

  it("ignores a malformed undelivered value", async () => {
    const prune: RetentionPrune = { name: "t", limit: 10, run: async () => ({ deleted: 1, undelivered: -1 }) }
    expect((await createRetentionRunner({ prunes: [prune] }).run()).prunes[0]).not.toHaveProperty("undelivered")
    const fractional: RetentionPrune = { name: "t", limit: 10, run: async () => ({ deleted: 1, undelivered: 1.5 }) }
    expect((await createRetentionRunner({ prunes: [fractional] }).run()).prunes[0]).not.toHaveProperty("undelivered")
  })
})

describe("createRetentionRunner error isolation", () => {
  it("reports a failing prune, keeps what it deleted, runs the others and marks the run failed", async () => {
    let calls = 0
    const failing: RetentionPrune = { name: "bad", limit: 10, async run() { if (++calls === 2) throw new Error("db down"); return { deleted: 10 } } }
    const after = counted("after", 7, 10)
    const report = await createRetentionRunner({ prunes: [failing, after] }).run()
    expect(report).toMatchObject({ ok: false, complete: false, deleted: 17 })
    expect(report.prunes[0]).toEqual({ name: "bad", deleted: 10, batches: 1, moreRemaining: false, stoppedBy: "error", error: "db down" })
    expect(report.prunes[1]).toMatchObject({ name: "after", deleted: 7, stoppedBy: "drained" })
    expect(after.remaining()).toBe(0)
  })

  it("stringifies a non-Error throw and bounds the message", async () => {
    const prune: RetentionPrune = { name: "a", limit: 1, async run() { throw "x".repeat(600) } }
    const entry = (await createRetentionRunner({ prunes: [prune] }).run()).prunes[0]!
    expect(entry.error).toHaveLength(512)
  })

  it.each([
    ["null", null], ["negative", { deleted: -1 }], ["fractional", { deleted: 1.5 }], ["above the limit", { deleted: 11 }], ["not a number", { deleted: "3" }], ["missing", {}],
  ])("fails closed on an invalid result (%s)", async (_label, bad) => {
    const prune: RetentionPrune = { name: "a", limit: 10, run: async () => bad as RetentionBatchResult }
    const report = await createRetentionRunner({ prunes: [prune] }).run()
    expect(report.ok).toBe(false)
    expect(report.prunes[0]).toMatchObject({ deleted: 0, batches: 0, stoppedBy: "error", error: "prune a reported an invalid deleted count" })
  })
})

describe("createRetentionRunner selection", () => {
  it("runs only the named prunes, in the listed order", async () => {
    const a = counted("a", 3, 10); const b = counted("b", 3, 10); const c = counted("c", 3, 10)
    const report = await createRetentionRunner({ prunes: [a, b, c] }).run({ only: ["c", "a"] })
    expect(report.prunes.map((entry) => entry.name)).toEqual(["c", "a"])
    expect(b.remaining()).toBe(3)
  })

  it.each([[[]], [["nope"]], [["a", "a"]], [[1]], ["a"]])("rejects an invalid selection %j before deleting anything", async (only) => {
    const a = counted("a", 3, 10)
    await expect(createRetentionRunner({ prunes: [a] }).run({ only: only as never })).rejects.toBeInstanceOf(ValidationError)
    expect(a.remaining()).toBe(3)
  })

  it("exposes its names frozen", () => {
    const runner = createRetentionRunner({ prunes: [counted("a", 0, 1), counted("b", 0, 1)] })
    expect(runner.names).toEqual(["a", "b"])
    expect(Object.isFrozen(runner.names)).toBe(true)
    expect(Object.isFrozen(runner)).toBe(true)
  })
})

describe("createRetentionRunner misconfiguration", () => {
  const ok = (): RetentionPrune => counted("a", 0, 1)

  it("rejects an empty or missing prune list", () => {
    expect(configError(() => createRetentionRunner({ prunes: [] }))).toBe("A retention runner needs at least one prune")
    expect(configError(() => createRetentionRunner(undefined as never))).toBe("A retention runner needs at least one prune")
    expect(configError(() => createRetentionRunner({ prunes: "a" as never }))).toBe("A retention runner needs at least one prune")
  })

  it("rejects a duplicate prune name", () => {
    expect(configError(() => createRetentionRunner({ prunes: [ok(), ok()] }))).toBe("Retention prune \"a\" is registered twice. Fix: register each prune name once.")
  })

  it.each(["", " a", "a b", "-a", "a/b", "é", "x".repeat(129), 5, undefined])("rejects the prune name %j", (name) => {
    expect(configError(() => createRetentionRunner({ prunes: [{ ...ok(), name: name as string }] }))).toMatch(/^Retention prune name must be 1 to 128 characters/)
  })

  it("accepts names with dots, colons, dashes and underscores", () => {
    expect(() => createRetentionRunner({ prunes: [{ ...ok(), name: "a.b:c-d_e" }, { ...ok(), name: "x".repeat(128) }] })).not.toThrow()
  })

  it.each([0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, "10", undefined])("rejects the prune limit %j", (limit) => {
    expect(configError(() => createRetentionRunner({ prunes: [{ ...ok(), limit: limit as number }] }))).toMatch(/^Retention prune a limit must be an integer from 1 to /)
  })

  it("rejects a prune that is not an object with run, and a non-function validate", () => {
    expect(configError(() => createRetentionRunner({ prunes: [null as never] }))).toBe("A retention prune must provide run")
    expect(configError(() => createRetentionRunner({ prunes: [{ name: "a", limit: 1 } as never] }))).toBe("A retention prune must provide run")
    expect(configError(() => createRetentionRunner({ prunes: [{ ...ok(), validate: "x" as never }] }))).toBe("Retention prune a validate must be a function")
  })

  it("calls validate once at construction and lets it reject the window", () => {
    let calls = 0
    createRetentionRunner({ prunes: [{ ...ok(), validate: () => { calls++ } }] })
    expect(calls).toBe(1)
    expect(configError(() => createRetentionRunner({ prunes: [{ ...ok(), validate: () => { throw new ConfigurationError("window too short") } }] }))).toBe("window too short")
  })

  it.each([0, -1, 1.5, MAX_RETENTION_BATCHES + 1])("rejects maxBatchesPerPrune %j", (value) => {
    expect(configError(() => createRetentionRunner({ prunes: [ok()], maxBatchesPerPrune: value }))).toBe(`Retention maxBatchesPerPrune must be an integer from 1 to ${MAX_RETENTION_BATCHES}`)
  })

  it.each([0, -5, 0.5])("rejects maxDurationMsPerPrune %j", (value) => {
    expect(configError(() => createRetentionRunner({ prunes: [ok()], maxDurationMsPerPrune: value }))).toMatch(/^Retention maxDurationMsPerPrune must be an integer from 1 to /)
  })

  it("rejects an invalid job type, version, attempts and clock", () => {
    expect(configError(() => createRetentionRunner({ prunes: [ok()], jobType: " " }))).toBe("Retention jobType must be non-empty")
    expect(configError(() => createRetentionRunner({ prunes: [ok()], jobType: 3 as never }))).toBe("Retention jobType must be non-empty")
    expect(configError(() => createRetentionRunner({ prunes: [ok()], jobVersion: 0 }))).toMatch(/^Retention jobVersion must be an integer/)
    expect(configError(() => createRetentionRunner({ prunes: [ok()], maxAttempts: 0 }))).toMatch(/^Retention maxAttempts must be an integer/)
    expect(configError(() => createRetentionRunner({ prunes: [ok()], now: 5 as never }))).toBe("Retention now must be a function")
  })

  it("applies the documented defaults", () => {
    expect(DEFAULT_RETENTION_MAX_BATCHES).toBe(10)
    expect(DEFAULT_RETENTION_MAX_DURATION_MS).toBe(30_000)
    expect(DEFAULT_RETENTION_JOB_TYPE).toBe("xonava.retention")
    const runner = createRetentionRunner({ prunes: [ok()] })
    expect(runner).toMatchObject({ jobType: "xonava.retention", jobVersion: 1 })
    expect(runner.definition).toMatchObject({ type: "xonava.retention", version: 1, scope: "system", maxAttempts: 1, retryDelayMs: 0, retryBackoffMultiplier: 1 })
    expect(Object.isFrozen(runner.definition)).toBe(true)
  })

  it("is not affected by later mutation of the prune objects it was given", async () => {
    const prune = counted("a", 3, 10)
    const runner = createRetentionRunner({ prunes: [prune] })
    ;(prune as { name: string }).name = "renamed"
    expect(runner.names).toEqual(["a"])
    expect((await runner.run()).prunes[0]!.name).toBe("a")
  })

  it("uses the configured job identity", () => {
    const runner = createRetentionRunner({ prunes: [ok()], jobType: "app.retention", jobVersion: 3, maxAttempts: 2 })
    expect(runner.definition).toMatchObject({ type: "app.retention", version: 3, maxAttempts: 2 })
  })
})

describe("retention job definition", () => {
  const execution = (payload: unknown, signal?: AbortSignal) => ({ payload, ...(signal ? { signal } : {}) }) as never

  it("decodes an empty payload and a selection, and rejects anything else", () => {
    const { definition } = createRetentionRunner({ prunes: [counted("a", 0, 1), counted("b", 0, 1)] })
    expect(definition.decodePayload({})).toEqual({})
    expect(definition.decodePayload({ only: ["b"] })).toEqual({ only: ["b"] })
    for (const bad of [null, [], "x", 3, { other: 1 }, { only: [] }, { only: ["zzz"] }, { only: ["a", "a"] }, { only: "a" }]) {
      expect(() => definition.decodePayload(bad), JSON.stringify(bad)).toThrow(ValidationError)
    }
  })

  it("succeeds with the report as data", async () => {
    const { definition } = createRetentionRunner({ prunes: [counted("a", 3, 10)] })
    const result = await definition.execute(execution({}))
    expect(result).toEqual({ success: true, data: { ok: true, complete: true, deleted: 3, prunes: [{ name: "a", deleted: 3, batches: 1, moreRemaining: false, stoppedBy: "drained" }] } })
  })

  it("runs only the selected prunes", async () => {
    const a = counted("a", 3, 10); const b = counted("b", 3, 10)
    await createRetentionRunner({ prunes: [a, b] }).definition.execute(execution({ only: ["b"] }))
    expect([a.remaining(), b.remaining()]).toEqual([3, 0])
  })

  it("fails the job, with the report, when any prune failed", async () => {
    const failing: RetentionPrune = { name: "bad", limit: 1, run: async () => { throw new Error("boom") } }
    const result = await createRetentionRunner({ prunes: [failing, counted("good", 1, 10)] }).definition.execute(execution({}))
    expect(result.success).toBe(false)
    expect(result.error?.message).toBe("Retention prunes failed: bad: boom")
    expect(result.data).toMatchObject({ ok: false, deleted: 1 })
  })

  it("passes the job's abort signal to the run", async () => {
    const controller = new AbortController()
    controller.abort()
    const a = counted("a", 3, 10)
    const result = await createRetentionRunner({ prunes: [a] }).definition.execute(execution({}, controller.signal))
    expect(result).toMatchObject({ success: true, data: { complete: false, prunes: [{ stoppedBy: "aborted" }] } })
    expect(a.remaining()).toBe(3)
  })
})

describe("built-in retention prunes", () => {
  const recorder = () => {
    const requests: unknown[] = []
    return { requests, port: { async prune(request: unknown) { requests.push(request); return { deleted: 0, undelivered: 0 } } } }
  }
  const DAY = MIN_JOB_RETENTION_MS

  it("job prune forwards the explicit window and each batch size", async () => {
    const { requests, port } = recorder()
    const prune = jobRetentionPrune(port, { completedTtlMs: DAY, limit: 50 })
    expect(prune).toMatchObject({ name: "jobs", limit: 50 })
    await prune.run(50)
    expect(requests).toEqual([{ completedTtlMs: DAY, limit: 50 }])
    expect(jobRetentionPrune(port, { completedTtlMs: DAY }).limit).toBe(1000)
  })

  it("job progress prune has no window and a default limit", async () => {
    const { requests, port } = recorder()
    const prune = jobProgressRetentionPrune(port)
    expect(prune).toMatchObject({ name: "job-progress", limit: 1000 })
    await jobProgressRetentionPrune(port, { limit: 7, name: "p" }).run(7)
    expect(requests).toEqual([{ limit: 7 }])
  })

  it("idempotency, outbox, inbox, outbox table and audit prunes forward their windows", async () => {
    const { requests, port } = recorder()
    const retention = { completedTtlMs: 1000, abandonedTtlMs: DAY }
    const prunes = [
      idempotencyRetentionPrune(port, { retention, limit: 5 }),
      outboxRetentionPrune(port, { publishedTtlMs: 1000, limit: 5 }),
      inboxRetentionPrune(port, { processedTtlMs: 7 * DAY, limit: 5 }),
      outboxTableRetentionPrune(port, { olderThanMs: 1000, limit: 5 }),
      auditRetentionPrune(port, { olderThanMs: 1000, limit: 5 }),
    ]
    expect(prunes.map((entry) => [entry.name, entry.limit])).toEqual([["idempotency", 5], ["outbox", 5], ["inbox", 5], ["outbox-table", 5], ["audit", 5]])
    for (const entry of prunes) await entry.run(5)
    expect(requests).toEqual([
      { retention, limit: 5 }, { publishedTtlMs: 1000, limit: 5 }, { processedTtlMs: 7 * DAY, limit: 5 }, { olderThanMs: 1000, limit: 5 }, { olderThanMs: 1000, limit: 5 },
    ])
    expect(auditRetentionPrune(port, { olderThanMs: 1, name: "audit-short" }).name).toBe("audit-short")
    expect(auditRetentionPrune(port, { olderThanMs: 1 }).limit).toBe(1000)
  })

  it("workflow signal prune forwards its window, defaults its name and limit, and rejects a window below the minimum", async () => {
    const { requests, port } = recorder()
    const prune = workflowSignalRetentionPrune(port, { olderThanMs: 2 * DAY, limit: 5 })
    expect([prune.name, prune.limit]).toEqual(["workflow-signals", 5])
    await prune.run(3)
    expect(requests).toEqual([{ olderThanMs: 2 * DAY, limit: 3 }])
    expect(workflowSignalRetentionPrune(port, { olderThanMs: DAY }).limit).toBe(1000)
    expect(workflowSignalRetentionPrune(port, { olderThanMs: DAY, name: "signals-30d" }).name).toBe("signals-30d")
    expect(configError(() => workflowSignalRetentionPrune(port, { olderThanMs: DAY - 1 }))).toContain("at least")
    expect(configError(() => workflowSignalRetentionPrune(port, { olderThanMs: DAY, limit: 10_001 }))).toContain("limit")
    expect(configError(() => workflowSignalRetentionPrune(port, {} as never))).toContain("olderThanMs")
  })

  it("rejects missing, non-positive or too-short windows and bad limits when built", () => {
    const { port } = recorder()
    const rejects = (fn: () => unknown): void => { expect(configError(fn)).toBeTruthy() }
    rejects(() => jobRetentionPrune(port, {} as never))
    rejects(() => jobRetentionPrune(port, { completedTtlMs: DAY - 1 }))
    rejects(() => jobRetentionPrune(port, { completedTtlMs: DAY, limit: 0 }))
    rejects(() => jobProgressRetentionPrune(port, { limit: 10_001 }))
    rejects(() => idempotencyRetentionPrune(port, { retention: { completedTtlMs: 0, abandonedTtlMs: DAY } }))
    rejects(() => idempotencyRetentionPrune(port, {} as never))
    rejects(() => outboxRetentionPrune(port, { publishedTtlMs: 0 }))
    rejects(() => inboxRetentionPrune(port, { processedTtlMs: 1000 }))
    rejects(() => outboxTableRetentionPrune(port, { olderThanMs: -1 }))
    rejects(() => auditRetentionPrune(port, {} as never))
    rejects(() => auditRetentionPrune(port, { olderThanMs: 1, limit: 10_001 }))
  })

  it("can register one port twice under different names", () => {
    const { port } = recorder()
    const runner = createRetentionRunner({ prunes: [auditRetentionPrune(port, { olderThanMs: 1000 }), auditRetentionPrune(port, { olderThanMs: 5000, name: "audit-long" })] })
    expect(runner.names).toEqual(["audit", "audit-long"])
  })
})

describe("createRetentionRunner mutation-hardening", () => {
  const msg = async (fn: () => unknown): Promise<string> => { try { await fn() } catch (error) { return (error as Error).message } throw new Error("expected a throw") }

  it("accepts the largest batch budget and rejects one above it", () => {
    expect(() => createRetentionRunner({ prunes: [counted("a", 0, 1)], maxBatchesPerPrune: MAX_RETENTION_BATCHES })).not.toThrow()
  })

  it("always runs one batch, even when the clock is already past the budget before the first call", async () => {
    let clock = 0
    const prune: RetentionPrune = { name: "a", limit: 10, async run() { return { deleted: 10 } } }
    const runner = createRetentionRunner({ prunes: [prune], maxDurationMsPerPrune: 1000, maxBatchesPerPrune: 5, now: () => (clock += 2000) })
    expect((await runner.run()).prunes[0]).toMatchObject({ batches: 1, stoppedBy: "time", deleted: 10 })
  })

  it("stops when the elapsed time equals the budget exactly, and continues one millisecond short", async () => {
    for (const [step, expected] of [[1000, "time"], [999, "batches"]] as const) {
      let clock = 0
      const prune: RetentionPrune = { name: "a", limit: 10, async run() { clock += step; return { deleted: 10 } } }
      const report = await createRetentionRunner({ prunes: [prune], maxDurationMsPerPrune: 1000, maxBatchesPerPrune: 2, now: () => clock }).run()
      expect(report.prunes[0]!.stoppedBy, `step ${step}`).toBe(expected)
    }
  })

  it("keeps a zero undelivered count and leaves the key out when no batch reports one", async () => {
    const zero: RetentionPrune = { name: "t", limit: 10, run: async () => ({ deleted: 0, undelivered: 0 }) }
    expect((await createRetentionRunner({ prunes: [zero] }).run()).prunes[0]).toStrictEqual({ name: "t", deleted: 0, batches: 1, undelivered: 0, moreRemaining: false, stoppedBy: "drained" })
    const plain = (await createRetentionRunner({ prunes: [counted("a", 0, 1)] }).run()).prunes[0]!
    expect(Object.keys(plain)).toEqual(["name", "deleted", "batches", "moreRemaining", "stoppedBy"])
  })

  it("reports an error entry with exactly its fields", async () => {
    const prune: RetentionPrune = { name: "a", limit: 1, run: async () => { throw new Error("x") } }
    expect((await createRetentionRunner({ prunes: [prune] }).run()).prunes[0]).toStrictEqual({ name: "a", deleted: 0, batches: 0, moreRemaining: false, stoppedBy: "error", error: "x" })
  })

  it("says what is wrong with a selection or payload", async () => {
    const runner = createRetentionRunner({ prunes: [counted("a", 0, 1)] })
    expect(await msg(() => runner.run({ only: [] }))).toBe("Retention 'only' must be a non-empty list of prune names")
    expect(await msg(() => runner.run({ only: ["zzz"] }))).toBe("Unknown retention prune: zzz")
    expect(await msg(() => runner.run({ only: [7 as never] }))).toBe("Unknown retention prune: 7")
    expect(await msg(() => runner.run({ only: ["a", "a"] }))).toBe("Retention prune listed twice: a")
    expect(await msg(() => runner.definition.decodePayload(null))).toBe("Retention job payload must be an object")
    expect(await msg(() => runner.definition.decodePayload({ x: 1 }))).toBe("Retention job payload accepts only 'only'")
    expect(runner.definition.decodePayload({})).toStrictEqual({})
  })

  it("lists every failed prune in the job error", async () => {
    const bad = (name: string): RetentionPrune => ({ name, limit: 1, run: async () => { throw new Error(`${name} down`) } })
    const result = await createRetentionRunner({ prunes: [bad("a"), bad("b")] }).definition.execute({ payload: {} } as never)
    expect(result.error?.message).toBe("Retention prunes failed: a: a down; b: b down")
  })
})
