import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { TelemetryEvent } from "@xonava/core/telemetry"
import { writeReadAudit } from "../crudHandlers/readAudit"

/** The list, detail and include handlers write their read audits through this; packages/testing/tests/faults breaks it in the handlers. */
describe("read audit", () => {
  const events: TelemetryEvent[] = []
  const telemetry = { emit: (event: TelemetryEvent) => { events.push(event) } }
  beforeEach(() => { vi.useFakeTimers(); events.length = 0 })
  afterEach(() => { vi.useRealTimers() })

  it("waits for the record, and reports nothing when it is written", async () => {
    let written = false
    await writeReadAudit(telemetry, async () => { await Promise.resolve(); written = true })
    expect(written).toBe(true)
    expect(events).toEqual([])
  })

  it.each([
    ["rejects", () => Promise.reject(new TypeError("the sink is down")), "TypeError"],
    ["throws", () => { throw new RangeError("the sink is down") }, "RangeError"],
    ["fails with something that is no error", () => Promise.reject("down" as never), "unknown"],
    ["never answers", () => new Promise<never>(() => undefined), "TimeoutError"],
  ])("never fails the read when the sink %s, and reports the lost record without its text", async (_how, write, errorType) => {
    const audit = writeReadAudit(telemetry, write)
    await vi.advanceTimersByTimeAsync(5_000)
    await expect(audit).resolves.toBeUndefined()
    expect(events).toEqual([{ name: "audit.read.failure", severity: "warn", timestamp: expect.any(Date), attributes: { phase: "read-audit", errorType } }])
  })

  it("needs no telemetry", async () => {
    await expect(writeReadAudit(undefined, () => Promise.reject(new Error("down")))).resolves.toBeUndefined()
  })
})
