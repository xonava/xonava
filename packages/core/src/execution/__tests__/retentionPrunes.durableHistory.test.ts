import { describe, expect, it } from "vitest"
import { ConfigurationError } from "../../domain/errors"
import { sequenceRetentionCutoff, validateSequencePrune } from "../../sequence/retention"
import { validateTemporalPrune } from "../../temporal/retention"
import { validateWorkflowInstancePrune, WORKFLOW_PRUNABLE_STATUSES } from "../../workflow/instanceRetention"
import { sequenceRetentionPrune, temporalRetentionPrune, workflowInstanceRetentionPrune } from "../retentionPrunes"

const DAY = 24 * 60 * 60 * 1000
const at = (iso: string) => new Date(iso)

describe("workflow instance and temporal prune windows", () => {
  it("refuses a window under a day, a non-integer window and an out-of-range limit", () => {
    for (const validate of [validateWorkflowInstancePrune, validateTemporalPrune]) {
      expect(validate({ olderThanMs: DAY })).toEqual({ olderThanMs: DAY, limit: 1000 })
      for (const olderThanMs of [DAY - 1, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) expect(() => validate({ olderThanMs })).toThrow(ConfigurationError)
      for (const limit of [0, -1, 1.5, 10_001]) expect(() => validate({ olderThanMs: DAY, limit })).toThrow(ConfigurationError)
      expect(validate({ olderThanMs: DAY, limit: 10_000 }).limit).toBe(10_000)
    }
  })

  it("only finished statuses are prunable", () => {
    expect([...WORKFLOW_PRUNABLE_STATUSES].sort()).toEqual(["cancelled", "compensation_failed", "failed", "succeeded"])
    expect(Object.isFrozen(WORKFLOW_PRUNABLE_STATUSES)).toBe(true)
  })

  it("builds runner prunes that validate when built, pass the batch as the limit and keep the window in the closure", async () => {
    const seen: unknown[] = []
    const store = { prune: async (request: unknown) => { seen.push(request); return { deleted: 3 } }, pruneInstances: async (request: unknown) => { seen.push(request); return { deleted: 3 } } }
    const instances = workflowInstanceRetentionPrune(store, { olderThanMs: 2 * DAY, limit: 50 })
    expect(instances).toMatchObject({ name: "workflow-instances", limit: 50 })
    expect(await instances.run(7)).toEqual({ deleted: 3 })
    const temporal = temporalRetentionPrune(store, { olderThanMs: 2 * DAY, name: "history" })
    expect(temporal).toMatchObject({ name: "history", limit: 1000 })
    await temporal.run(9)
    expect(seen).toEqual([{ olderThanMs: 2 * DAY, limit: 7 }, { olderThanMs: 2 * DAY, limit: 9 }])
    expect(() => workflowInstanceRetentionPrune(store, { olderThanMs: DAY - 1 })).toThrow(ConfigurationError)
    expect(() => temporalRetentionPrune(store, { olderThanMs: DAY, limit: 0 })).toThrow(ConfigurationError)
  })
})

describe("sequenceRetentionCutoff", () => {
  const def = (reset: "year" | "month" | "day" | "never", timeZone?: string) => ({ name: "inv", reset, ...(reset === "never" ? {} : { periodFormat: "iso" as const }), ...(timeZone === undefined ? {} : { timeZone }) })

  it("keeps the current period and the ones before it, counted in calendar units", () => {
    expect(sequenceRetentionCutoff(def("year"), 2, at("2026-12-21T00:00:00Z"))).toBe("2025")
    expect(sequenceRetentionCutoff(def("year"), 5, at("2026-12-21T00:00:00Z"))).toBe("2022")
    expect(sequenceRetentionCutoff(def("month"), 2, at("2026-12-21T00:00:00Z"))).toBe("2026-11")
    expect(sequenceRetentionCutoff(def("month"), 2, at("2026-01-05T00:00:00Z"))).toBe("2025-12")
    expect(sequenceRetentionCutoff(def("month"), 14, at("2026-01-05T00:00:00Z"))).toBe("2024-12")
    expect(sequenceRetentionCutoff(def("day"), 2, at("2026-03-01T12:00:00Z"))).toBe("2026-02-28")
    expect(sequenceRetentionCutoff(def("day"), 2, at("2028-03-01T12:00:00Z"))).toBe("2028-02-29")
    expect(sequenceRetentionCutoff(def("day"), 31, at("2026-03-01T12:00:00Z"))).toBe("2026-01-30")
  })

  it("reads the current period in the sequence's time zone", () => {
    expect(sequenceRetentionCutoff(def("day", "Asia/Kolkata"), 2, at("2026-12-20T20:00:00Z"))).toBe("2026-12-20")
    expect(sequenceRetentionCutoff(def("day"), 2, at("2026-12-20T20:00:00Z"))).toBe("2026-12-19")
  })

  it("sorts like the periods it compares against and never goes below year 1", () => {
    expect(sequenceRetentionCutoff(def("year"), 2, at("0001-06-01T00:00:00Z"))).toBe("0000")
    expect("2025" < "2026" && "2026-09" < "2026-10" && "2026-02-28" < "2026-03-01").toBe(true)
  })

  it("refuses a sequence that never resets, fewer than two periods and a bad definition", () => {
    expect(() => sequenceRetentionCutoff(def("never"), 2, new Date())).toThrow(/never resets/)
    for (const keep of [1, 0, -1, 2.5, Number.NaN]) expect(() => sequenceRetentionCutoff(def("month"), keep, new Date())).toThrow(ConfigurationError)
    expect(() => sequenceRetentionCutoff({ name: "", reset: "month" }, 2, new Date())).toThrow(ConfigurationError)
  })
})

describe("sequenceRetentionPrune and its request", () => {
  it("computes the cutoff from the clock at each run and names the prune after the sequence", async () => {
    const seen: unknown[] = []
    let now = at("2026-12-21T00:00:00Z")
    const prune = sequenceRetentionPrune({ prune: async (request) => { seen.push(request); return { deleted: 0 } } }, { definition: { name: "inv", reset: "month", periodFormat: "iso" }, keepPeriods: 3, limit: 20, now: () => now })
    expect(prune).toMatchObject({ name: "sequence:inv", limit: 20 })
    await prune.run(5)
    now = at("2027-02-01T00:00:00Z")
    await prune.run(6)
    expect(seen).toEqual([{ name: "inv", beforePeriod: "2026-10", limit: 5 }, { name: "inv", beforePeriod: "2026-12", limit: 6 }])
  })

  it("fails when built or validated for a sequence it may not prune", () => {
    const store = { prune: async () => ({ deleted: 0 }) }
    const never = sequenceRetentionPrune(store, { definition: { name: "inv" }, keepPeriods: 2 })
    expect(() => never.validate?.()).toThrow(/never resets/)
    expect(() => sequenceRetentionPrune(store, { definition: { name: "inv", reset: "month", periodFormat: "iso" }, keepPeriods: 1 }).validate?.()).toThrow(/at least 2/)
    expect(() => sequenceRetentionPrune(store, { definition: { name: "inv", reset: "month", periodFormat: "iso" }, keepPeriods: 2, limit: 0 })).toThrow(ConfigurationError)
  })

  it("validates the request a store receives", () => {
    expect(validateSequencePrune({ name: "inv", beforePeriod: "2026-03" })).toEqual({ name: "inv", beforePeriod: "2026-03", limit: 1000 })
    for (const beforePeriod of ["", "all", "2026-3", "2026-03-09-01", "26", "2026/03"]) expect(() => validateSequencePrune({ name: "inv", beforePeriod })).toThrow(ConfigurationError)
    expect(() => validateSequencePrune({ name: "", beforePeriod: "2026" })).toThrow(ConfigurationError)
    expect(() => validateSequencePrune({ name: "inv", beforePeriod: "2026", limit: 10_001 })).toThrow(ConfigurationError)
  })
})
