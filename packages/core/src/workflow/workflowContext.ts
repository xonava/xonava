import type { WorkflowChildResult, WorkflowSignal, WorkflowStepContext } from "./types"
import { cloneAndFreezeDefinition } from "../kernel/definitionIntegrity"

function freezeSignal(signal: WorkflowSignal): WorkflowSignal {
  return Object.freeze({
    id: signal.id,
    instanceId: signal.instanceId,
    name: signal.name,
    payload: cloneAndFreezeDefinition(signal.payload, true),
    deliveredAt: new Date(signal.deliveredAt.getTime()),
  })
}

function freezeChildResult(result: WorkflowChildResult): WorkflowChildResult {
  return Object.freeze({
    key: result.key,
    childId: result.childId,
    outcome: result.outcome,
    variables: cloneAndFreezeDefinition(result.variables, true),
    failure: result.failure === null ? null : Object.freeze({ ...result.failure, at: new Date(result.failure.at.getTime()) }),
  })
}

export function createWorkflowContext(context: WorkflowStepContext): WorkflowStepContext {
  return Object.freeze({
    ...context,
    executionScope: cloneAndFreezeDefinition(context.executionScope, true),
    variables: cloneAndFreezeDefinition(context.variables, true),
    ...(context.signal !== undefined ? { signal: freezeSignal(context.signal) } : {}),
    ...(context.childResult !== undefined ? { childResult: freezeChildResult(context.childResult) } : {}),
  })
}
