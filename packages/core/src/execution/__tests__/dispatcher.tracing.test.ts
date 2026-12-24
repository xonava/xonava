import { describe, expect, it } from "vitest"
import { SPAN_ATTRIBUTES, SPAN_NAMES, type TracingPort } from "../../telemetry/tracing"
import { createRecordingTracing } from "../../telemetry/__tests__/recordingTracing"
import { runOnce } from "./executionMutationHarness"

describe("job dispatcher spans", () => {
  it("traces the claim and a successful run with the job type and version only", async () => {
    const tracing = createRecordingTracing()
    const run = await runOnce({ job: { id: "job-SECRET-1", jobType: "job", jobVersion: 3 }, definition: { version: 3 }, config: { tracing } })
    expect(run.result).toMatchObject({ claimed: 1, succeeded: 1 })
    expect(tracing.spans.map((span) => [span.name, span.status])).toEqual([[SPAN_NAMES.jobClaim, "ok"], [SPAN_NAMES.jobRun, "ok"]])
    expect(tracing.byName(SPAN_NAMES.jobRun)[0]!.attributes).toEqual({ [SPAN_ATTRIBUTES.jobType]: "job", [SPAN_ATTRIBUTES.jobVersion]: 3, [SPAN_ATTRIBUTES.outcome]: "ok" })
    expect(JSON.stringify(tracing.spans)).not.toContain("job-SECRET-1")
  })

  it("records a failed run as an error with the outcome code and never the handler's message", async () => {
    const tracing = createRecordingTracing()
    const run = await runOnce({ definition: { execute: async () => { throw Object.assign(new Error("payload tenant-SECRET leaked"), { kind: "permanent" }) } }, config: { tracing } })
    expect(run.result.deadLettered + run.result.failed).toBe(1)
    const span = tracing.byName(SPAN_NAMES.jobRun)[0]!
    expect(span).toMatchObject({ status: "error", attributes: { [SPAN_ATTRIBUTES.outcome]: "error", [SPAN_ATTRIBUTES.errorCode]: expect.stringMatching(/^JOB_(FAILED|DEAD_LETTER)$/), [SPAN_ATTRIBUTES.errorClass]: "JobOutcome" } })
    expect(JSON.stringify(tracing.spans)).not.toContain("tenant-SECRET")
  })

  it("ends the claim span as an error and rethrows when the store cannot claim", async () => {
    const tracing = createRecordingTracing()
    await expect(runOnce({ prepare: (mocks) => mocks.claimDue.mockRejectedValue(new TypeError("db down")), config: { tracing } })).rejects.toThrow("db down")
    expect(tracing.byName(SPAN_NAMES.jobClaim)[0]).toMatchObject({ status: "error", attributes: { [SPAN_ATTRIBUTES.errorCode]: "UNKNOWN", [SPAN_ATTRIBUTES.errorClass]: "TypeError" } })
  })

  it("is unaffected by a tracer that throws", async () => {
    const throwing: TracingPort = { startSpan: () => { throw new Error("down") }, inject: () => { throw new Error("down") }, extract: () => { throw new Error("down") } }
    const plain = await runOnce({})
    const traced = await runOnce({ config: { tracing: throwing } })
    expect(traced.result).toEqual(plain.result)
  })

  it("continues the trace stored on the job and hands the handler the run span's context", async () => {
    const tracing = createRecordingTracing()
    const traceparent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"
    let seen: unknown
    await runOnce({ job: { traceContext: { traceparent } }, definition: { execute: async (execution) => { seen = execution.traceContext; return { success: true } } }, config: { tracing } })
    const span = tracing.byName(SPAN_NAMES.jobRun)[0]!
    expect(span).toMatchObject({ kind: "consumer", traceId: "0af7651916cd43dd8448eb211c80319c", parentSpanId: "b7ad6b7169203331" })
    expect(seen).toEqual({ traceparent: `00-${span.traceId}-${span.spanId}-01` })
  })

  it.each(["junk", { traceparent: "00-junk" }, { traceparent: `00-${"0".repeat(32)}-b7ad6b7169203331-01` }, 7])("starts a new trace for the stored context %j", async (traceContext) => {
    const tracing = createRecordingTracing()
    const run = await runOnce({ job: { traceContext: traceContext as never }, config: { tracing } })
    expect(run.result).toMatchObject({ succeeded: 1 })
    expect(tracing.byName(SPAN_NAMES.jobRun)[0]!.parentSpanId).toBeUndefined()
  })

  it("gives the handler no context without a tracing port", async () => {
    let seen: unknown = "unset"
    await runOnce({ job: { traceContext: { traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01" } }, definition: { execute: async (execution) => { seen = "traceContext" in execution; return { success: true } } } })
    expect(seen).toBe(false)
  })
})

describe("job dispatcher metrics", () => {
  const recordingMetrics = () => {
    const records: [string, number, Record<string, string>][] = []
    return { records, metrics: { record: (metric: { name: string }, value: number, labels: Record<string, string>) => { records.push([metric.name, value, { ...labels }]) } } }
  }

  it("records duration, attempts and the wait of a first attempt, by type and outcome", async () => {
    const { records, metrics } = recordingMetrics()
    await runOnce({ job: { id: "job-SECRET-1", jobType: "job", currentAttempt: 1, attemptsCompleted: 0, nextAttemptAt: null, runAt: new Date(0) }, config: { metrics } })
    expect(records.map(([name]) => name)).toEqual(["xonava.job.run.duration", "xonava.job.attempts", "xonava.job.wait.duration"])
    expect(records[1]).toEqual(["xonava.job.attempts", 1, { "xonava.job.type": "job", "xonava.outcome": "succeeded" }])
    expect(records[2]![1]).toBeGreaterThan(0)
    expect(JSON.stringify(records)).not.toContain("SECRET")
  })

  it("records no wait for a retry whose due time the claim cleared", async () => {
    const { records, metrics } = recordingMetrics()
    await runOnce({ job: { jobType: "job", currentAttempt: 2, attemptsCompleted: 1, nextAttemptAt: null }, config: { metrics } })
    expect(records.map(([name]) => name)).not.toContain("xonava.job.wait.duration")
  })

  it("is unaffected by a metrics port that throws", async () => {
    const plain = await runOnce({})
    const measured = await runOnce({ config: { metrics: { record: () => { throw new Error("down") } } } })
    expect(measured.result).toEqual(plain.result)
  })
})
