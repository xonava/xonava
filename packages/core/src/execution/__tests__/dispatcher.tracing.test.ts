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
})
