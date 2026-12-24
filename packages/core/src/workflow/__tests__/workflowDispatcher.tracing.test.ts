import { describe, expect, it } from "vitest"
import { workflowFence } from "../../execution/__tests__/fenceFixtures"
import { defineWorkflow } from "../workflowDefinition"
import { dispatchWorkflows, type WorkflowDispatcherClock } from "../workflowDispatcher"
import { createWorkflowRegistry } from "../workflowRegistry"
import type { WorkflowClaim, WorkflowInstance, WorkflowStepContext, WorkflowStepResult } from "../types"
import type { WorkflowStore } from "../store"
import { ValidationError } from "../../domain/errors"
import { SPAN_ATTRIBUTES, SPAN_NAMES, type TracingPort } from "../../telemetry/tracing"
import { createRecordingTracing } from "../../telemetry/__tests__/recordingTracing"
import { testAuthority } from "../../execution/__tests__/authorityFixtures"

const clock = { now: () => new Date("2026-10-01T00:00:00.000Z"), setTimeout: (callback: () => void, ms: number) => setTimeout(callback, ms), clearTimeout: (handle: unknown) => clearTimeout(handle as never) } as unknown as WorkflowDispatcherClock

function instance(): WorkflowInstance {
  const at = clock.now()
  return { id: "wf-SECRET-1", workflowType: "order", workflowVersion: 2, executionScope: { kind: "tenant", tenantId: "tenant-SECRET" }, status: "pending", currentStep: "reserve", variables: { note: "variables-SECRET" }, stepAttempt: 1, compensationStack: [], waitingSignal: null, wakeAt: null, outcome: null, revision: 1, leaseOwner: "worker", claimToken: "token", leaseExpiresAt: new Date(at.getTime() + 600), createdAt: at, updatedAt: at, failure: null, authority: testAuthority({ kind: "tenant", tenantId: "tenant-SECRET" }) } as WorkflowInstance
}

function run(execute: (context: WorkflowStepContext) => Promise<WorkflowStepResult>, tracing: TracingPort | undefined, failClaim = false, stored: Partial<WorkflowInstance> = {}, metrics?: import("../../telemetry/metrics").MetricsPort) {
  const claim: WorkflowClaim = { instance: { ...instance(), ...stored }, fence: workflowFence("wf-SECRET-1", "worker", "token") }
  const store = {
    claimDue: async () => { if (failClaim) throw new TypeError("db down"); return [claim] },
    renewLease: async () => true, assertLease: async () => true, commit: async () => true,
  } as unknown as WorkflowStore
  const registry = createWorkflowRegistry()
  registry.register(defineWorkflow({ type: "order", version: 2, initialStep: "reserve", steps: { reserve: { name: "reserve", datasource: "primary", execute, retry: { maxAttempts: 1, initialDelayMs: 1, backoffMultiplier: 1, maxDelayMs: 1, jitter: "none" } } }, decodeVariables: (value) => value as Record<string, unknown> }))
  return dispatchWorkflows({ store, registry, workerId: "worker", claimLimit: 5, leaseDurationMs: 600, stepTimeoutMs: 50, clock, ...(tracing === undefined ? {} : { tracing }), ...(metrics === undefined ? {} : { metrics }) })
}

describe("workflow dispatcher spans", () => {
  it("traces the claim and a step with the workflow type and version only", async () => {
    const tracing = createRecordingTracing()
    await expect(run(async () => ({ kind: "complete" }), tracing)).resolves.toMatchObject({ claimed: 1, advanced: 1 })
    expect(tracing.spans.map((span) => [span.name, span.status])).toEqual([[SPAN_NAMES.workflowClaim, "ok"], [SPAN_NAMES.workflowStep, "ok"]])
    expect(tracing.byName(SPAN_NAMES.workflowStep)[0]!.attributes).toEqual({ [SPAN_ATTRIBUTES.workflowType]: "order", [SPAN_ATTRIBUTES.workflowVersion]: 2, [SPAN_ATTRIBUTES.outcome]: "ok" })
    const serialized = JSON.stringify(tracing.spans)
    for (const secret of ["wf-SECRET-1", "tenant-SECRET", "variables-SECRET", "token"]) expect(serialized).not.toContain(secret)
  })

  it("records a failed step with an outcome code and not the step's message", async () => {
    const tracing = createRecordingTracing()
    await expect(run(async () => { throw new ValidationError("input-SECRET") }, tracing)).resolves.toMatchObject({ failed: 1 })
    expect(tracing.byName(SPAN_NAMES.workflowStep)[0]).toMatchObject({ status: "error", attributes: { [SPAN_ATTRIBUTES.outcome]: "error", [SPAN_ATTRIBUTES.errorCode]: "WORKFLOW_FAILED", [SPAN_ATTRIBUTES.errorClass]: "WorkflowOutcome" } })
    expect(JSON.stringify(tracing.spans)).not.toContain("input-SECRET")
  })

  it("ends the claim span as an error when the store cannot claim", async () => {
    const tracing = createRecordingTracing()
    await expect(run(async () => ({ kind: "complete" }), tracing, true)).rejects.toThrow("db down")
    expect(tracing.byName(SPAN_NAMES.workflowClaim)[0]).toMatchObject({ status: "error", attributes: { [SPAN_ATTRIBUTES.errorClass]: "TypeError" } })
  })

  it("is unaffected by a tracer that throws", async () => {
    const throwing: TracingPort = { startSpan: () => { throw new Error("down") }, inject: () => { throw new Error("down") }, extract: () => { throw new Error("down") } }
    await expect(run(async () => ({ kind: "complete" }), throwing)).resolves.toMatchObject({ claimed: 1, advanced: 1 })
  })

  it("runs a step as a child of the context the instance was started in, and hands the step its own", async () => {
    const tracing = createRecordingTracing()
    const traceparent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"
    let seen: unknown
    await run(async (context) => { seen = context.traceContext; return { kind: "complete" } }, tracing, false, { traceContext: { traceparent } })
    const span = tracing.byName(SPAN_NAMES.workflowStep)[0]!
    expect(span).toMatchObject({ traceId: "0af7651916cd43dd8448eb211c80319c", parentSpanId: "b7ad6b7169203331" })
    expect(seen).toEqual({ traceparent: `00-${span.traceId}-${span.spanId}-01` })
  })

  it("starts a new trace for a malformed stored context, and gives no context without a port", async () => {
    const tracing = createRecordingTracing()
    await run(async () => ({ kind: "complete" }), tracing, false, { traceContext: { traceparent: "junk" } })
    expect(tracing.byName(SPAN_NAMES.workflowStep)[0]!.parentSpanId).toBeUndefined()
    let present = true
    await run(async (context) => { present = "traceContext" in context; return { kind: "complete" } }, undefined)
    expect(present).toBe(false)
  })
})

describe("workflow dispatcher metrics", () => {
  it("records the step duration by workflow type and outcome", async () => {
    const records: [string, Record<string, string>][] = []
    await run(async () => ({ kind: "complete" }), undefined, false, {}, { record: (metric, _value, labels) => { records.push([metric.name, { ...labels } as Record<string, string>]) } })
    expect(records).toEqual([["xonava.workflow.step.duration", { "xonava.workflow.type": "order", "xonava.outcome": "advanced" }]])
  })
})
