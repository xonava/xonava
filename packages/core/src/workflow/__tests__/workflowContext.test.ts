import { describe, expect, it } from "vitest"
import { createWorkflowContext } from "../workflowContext"
import type { WorkflowStepContext } from "../types"

const base = (patch: Partial<WorkflowStepContext> = {}): WorkflowStepContext => ({
  instanceId: "i1", executionScope: { kind: "tenant", tenantId: "t1" } as never, authority: undefined as never, attempt: 1,
  variables: { a: { b: [1] } }, datasource: "d", executionSignal: new AbortController().signal, deadline: 1, assertLease: async () => undefined, ...patch,
})

describe("createWorkflowContext", () => {
  it("deep-freezes copies of the variables and the scope, so a step cannot reach the stored row through them", () => {
    const source = base()
    const context = createWorkflowContext(source)
    expect(Object.isFrozen(context)).toBe(true)
    expect(Object.isFrozen(context.variables)).toBe(true)
    expect(Object.isFrozen((context.variables as { a: object }).a)).toBe(true)
    expect(Object.isFrozen(((context.variables as { a: { b: unknown[] } }).a.b))).toBe(true)
    expect(Object.isFrozen(context.executionScope)).toBe(true)
    expect(context.variables).not.toBe(source.variables)
    expect("childResult" in context).toBe(false)
    expect("signal" in context).toBe(false)
  })

  it("freezes the child result deeply, copies its failure time and keeps a null failure", () => {
    const at = new Date(5)
    const failed = createWorkflowContext(base({ childResult: { key: "k", childId: "c", outcome: "failed", variables: { x: { y: 1 } }, failure: { code: "E", message: "m", step: "s", phase: "execute", attempt: 1, at } } as never }))
    const result = failed.childResult!
    expect(Object.isFrozen(result)).toBe(true)
    expect(Object.isFrozen((result.variables as { x: object }).x)).toBe(true)
    expect(Object.isFrozen(result.variables)).toBe(true)
    expect(result.failure!.at).not.toBe(at)
    expect(result.failure!.at.getTime()).toBe(5)
    expect(Object.isFrozen(result.failure)).toBe(true)
    const ok = createWorkflowContext(base({ childResult: { key: "k", childId: "c", outcome: "succeeded", variables: {}, failure: null } }))
    expect(ok.childResult).toEqual({ key: "k", childId: "c", outcome: "succeeded", variables: {}, failure: null })
  })
})
