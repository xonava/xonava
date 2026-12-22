import { afterEach, describe, expect, it, vi } from "vitest"
import { aggregateHealth } from "../../health/health"
import { createShutdownCoordinator, type ShutdownReport } from "../shutdown"

afterEach(() => { vi.useRealTimers() })

const outcomes = (report: ShutdownReport): Record<string, string> => Object.fromEntries(report.stages.map((stage) => [stage.stage, stage.outcome]))
const never = () => new Promise<never>(() => undefined)

describe("shutdown coordinator", () => {
  it("runs the stages in order and reports a clean shutdown", async () => {
    vi.useFakeTimers()
    const log: string[] = []
    let finish: () => void = () => undefined
    const shutdown = createShutdownCoordinator({
      readinessDelayMs: 100,
      flush: [{ name: "telemetry", run: () => { log.push("flush") } }],
      close: [{ name: "pool-a", run: async () => { await Promise.resolve(); log.push("close-a") } }, { name: "pool-b", run: () => { log.push("close-b") } }],
    })
    shutdown.register("server", { stop: () => { log.push("stop"); return new Promise<void>((resolve) => { finish = resolve }) }, force: () => { log.push("force") } })
    shutdown.signal.addEventListener("abort", () => log.push("signal"))
    shutdown.releaseSignal.addEventListener("abort", () => log.push("releaseSignal"))
    const ready = async () => aggregateHealth([], await shutdown.health.checkReadiness())
    expect((await ready()).ready).toBe(true)
    expect(shutdown.stopping).toBe(false)
    const running = shutdown.run()
    expect(shutdown.run()).toBe(running)
    expect(shutdown.stopping).toBe(true)
    expect((await ready()).ready).toBe(false)
    expect(await shutdown.health.checkLiveness()).toEqual([])
    await vi.advanceTimersByTimeAsync(99)
    expect(log).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(log).toEqual(["signal", "stop"])
    finish()
    const report = await running
    expect(log).toEqual(["signal", "stop", "releaseSignal", "flush", "close-a", "close-b"])
    expect(report).toMatchObject({ clean: true, ok: true, forced: false, durationMs: 100 })
    expect(outcomes(report)).toEqual({ readiness: "completed", drain: "completed", release: "skipped", flush: "completed", close: "completed" })
    expect(vi.getTimerCount()).toBe(0)
    expect(shutdown.run()).toBe(running)
  })

  it("skips what was not configured", async () => {
    const report = await createShutdownCoordinator().run()
    expect(outcomes(report)).toEqual({ readiness: "skipped", drain: "completed", release: "skipped", flush: "skipped", close: "skipped" })
    expect(report.clean).toBe(true)
  })

  it("forces what is left at the drain deadline and is ok when it then lets go", async () => {
    vi.useFakeTimers()
    const shutdown = createShutdownCoordinator({ drainTimeoutMs: 1_000 })
    let finish: () => void = () => undefined
    const force = vi.fn(() => finish())
    shutdown.register("server", { stop: () => new Promise<void>((resolve) => { finish = resolve }), force })
    shutdown.track("loop", new Promise<void>((resolve) => shutdown.releaseSignal.addEventListener("abort", () => resolve())))
    const running = shutdown.run()
    await vi.advanceTimersByTimeAsync(999)
    expect(force).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    const report = await running
    expect(force).toHaveBeenCalledOnce()
    expect(report).toMatchObject({ clean: false, ok: true, forced: false })
    expect(report.stages[1]).toMatchObject({ stage: "drain", outcome: "timed_out", unfinished: ["server", "loop"] })
    expect(outcomes(report).release).toBe("completed")
    expect(vi.getTimerCount()).toBe(0)
  })

  it("goes on past a participant or step that hangs or throws, and names it", async () => {
    vi.useFakeTimers()
    const log: string[] = []
    const signals: AbortSignal[] = []
    const shutdown = createShutdownCoordinator({
      drainTimeoutMs: 10, releaseTimeoutMs: 20, flushTimeoutMs: 30, closeTimeoutMs: 40,
      flush: [{ name: "stuck-exporter", run: (signal) => { signals.push(signal); return never() } }, { name: "logs", run: () => { log.push("logs") } }],
      close: [{ name: "stuck-pool", run: (signal) => { signals.push(signal); return never() } }, { name: "bad-pool", run: () => { throw new TypeError("gone") } }, { name: "last-pool", run: () => { log.push("last") } }],
    })
    shutdown.register("stuck", { stop: never, force: never })
    shutdown.register("broken", { stop: () => { throw new Error("no") } })
    const running = shutdown.run()
    await vi.advanceTimersByTimeAsync(100)
    const report = await running
    expect(log).toEqual(["logs", "last"])
    expect(report).toMatchObject({ clean: false, ok: false })
    expect(report.stages[1]).toMatchObject({ outcome: "timed_out", unfinished: ["stuck"], failures: [{ name: "broken", error: "Error: no" }] })
    expect(report.stages[2]).toMatchObject({ outcome: "timed_out", unfinished: ["stuck", "stuck (force)"] })
    expect(report.stages[3]).toMatchObject({ outcome: "timed_out", unfinished: ["stuck-exporter"] })
    expect(report.stages[4]).toMatchObject({ outcome: "timed_out", unfinished: ["stuck-pool"], failures: [{ name: "bad-pool", error: "TypeError: gone" }] })
    expect(report.durationMs).toBeLessThanOrEqual(10 + 20 + 30 + 40)
    expect(signals.every((signal) => signal.aborted)).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("is not ok when something failed although nothing hung", async () => {
    const shutdown = createShutdownCoordinator()
    shutdown.register("broken", { stop: () => Promise.reject("text") })
    const report = await shutdown.run()
    expect(report).toMatchObject({ clean: false, ok: false })
    expect(report.stages[1]).toMatchObject({ outcome: "failed", failures: [{ name: "broken", error: "text" }] })
  })

  it("skips the waiting when forced, before or during the shutdown", async () => {
    vi.useFakeTimers()
    for (const delayFirst of [true, false]) {
      const shutdown = createShutdownCoordinator({ readinessDelayMs: 60_000, drainTimeoutMs: 60_000 })
      shutdown.track("loop", new Promise<void>((resolve) => shutdown.releaseSignal.addEventListener("abort", () => resolve())))
      if (delayFirst) void shutdown.run()
      await vi.advanceTimersByTimeAsync(0)
      const report = await shutdown.force()
      expect(report).toMatchObject({ forced: true, clean: false, ok: false })
      expect(shutdown.releaseSignal.aborted).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
      expect(await shutdown.force()).toBe(report)
    }
  })

  it("reports a tracked loop that already failed, without an unhandled rejection", async () => {
    const shutdown = createShutdownCoordinator()
    shutdown.track("loop", Promise.reject(new Error("died")))
    await new Promise((resolve) => setImmediate(resolve))
    expect((await shutdown.run()).stages[1]!.failures).toEqual([{ name: "loop", error: "Error: died" }])
  })

  it("refuses registrations that would be ignored and settings that could not work", async () => {
    const shutdown = createShutdownCoordinator()
    shutdown.register("a", { stop: () => undefined })
    expect(() => shutdown.register("a", { stop: () => undefined })).toThrow(/already has/)
    expect(() => shutdown.register("b", {} as never)).toThrow(/stop function/)
    void shutdown.run()
    expect(() => shutdown.register("c", { stop: () => undefined })).toThrow(/has started/)
    for (const name of ["readinessDelayMs", "drainTimeoutMs", "releaseTimeoutMs", "flushTimeoutMs", "closeTimeoutMs"]) {
      for (const value of [-1, 1.5, 2_147_483_648]) expect(() => createShutdownCoordinator({ [name]: value })).toThrow(name)
    }
  })

  it("tells telemetry what did not complete", async () => {
    const events: { severity: string; attributes?: unknown }[] = []
    const shutdown = createShutdownCoordinator({ telemetry: { emit: (event) => { events.push(event) } } })
    shutdown.register("broken", { stop: () => { throw new Error("no") } })
    await shutdown.run()
    expect(events.map((event) => event.severity)).toEqual(["info", "warn", "info"])
    expect(JSON.stringify(events[1])).toContain("broken")
  })
})
