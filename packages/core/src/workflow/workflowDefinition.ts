import { cloneAndFreezeDefinition } from "../kernel/definitionIntegrity"
import { canonicalJsonString } from "../serialization/canonicalJson"
import type { WorkflowDefinition } from "./types"
import { WorkflowDefinitionError } from "./workflowErrors"
import { validateBackoffPolicy } from "../resilience/backoff"

export const MAX_WORKFLOW_DURABLE_BYTES = 65_536
export function assertWorkflowDurableValue(value: Readonly<Record<string, unknown>>, label = "Workflow variables"): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new WorkflowDefinitionError(`${label} must be an object`)
  const bytes = new TextEncoder().encode(canonicalJsonString(value)).byteLength
  if (bytes > MAX_WORKFLOW_DURABLE_BYTES) throw new WorkflowDefinitionError(`${label} refused: it exceeds ${MAX_WORKFLOW_DURABLE_BYTES} durable bytes. Fix: keep less state in the workflow variables, and store bulk data elsewhere.`)
}

export function defineWorkflow(definition: WorkflowDefinition): WorkflowDefinition {
  // Definitions often come from untyped JavaScript: every malformed field is a WorkflowDefinitionError, never a TypeError.
  if (!definition || typeof definition !== "object") throw new WorkflowDefinitionError("Workflow definition must be an object with type, version, steps, initialStep and decodeVariables")
  if (typeof definition.type !== "string" || !definition.type.trim()) throw new WorkflowDefinitionError("Workflow type must be non-empty")
  if (!Number.isSafeInteger(definition.version) || definition.version < 1) throw new WorkflowDefinitionError("Workflow version must be a positive integer")
  if (!definition.steps || typeof definition.steps !== "object" || Array.isArray(definition.steps)) throw new WorkflowDefinitionError("Workflow steps must be an object")
  // Own properties only: "constructor" or "toString" are not steps.
  if (typeof definition.initialStep !== "string" || !Object.hasOwn(definition.steps, definition.initialStep) || !definition.steps[definition.initialStep]) throw new WorkflowDefinitionError("Workflow definition refused: initialStep does not name a defined step. Fix: set initialStep to a key of steps.")
  if (typeof definition.decodeVariables !== "function") throw new WorkflowDefinitionError("Workflow decodeVariables must be a function that validates stored variables")
  for (const [key, step] of Object.entries(definition.steps)) {
    if (!step || typeof step !== "object" || key !== step.name || typeof step.datasource !== "string" || !step.datasource.trim()) throw new WorkflowDefinitionError(`Workflow step "${key}" refused: its name must equal its key in steps and it must declare a datasource. Fix: set step.name to "${key}" and step.datasource to a registered datasource.`)
    if (typeof step.execute !== "function" || (step.compensate !== undefined && typeof step.compensate !== "function")) throw new WorkflowDefinitionError(`Workflow step ${key} handlers must be functions (execute, and optionally compensate)`)
    if (step.idempotent !== undefined && typeof step.idempotent !== "boolean") throw new WorkflowDefinitionError(`Workflow step ${key} idempotent must be a boolean`)
    try {
      if (step.retry !== undefined) validateBackoffPolicy(step.retry, `Workflow step ${key} retry`)
      if (step.compensationRetry !== undefined) validateBackoffPolicy(step.compensationRetry, `Workflow step ${key} compensationRetry`)
    } catch (error) {
      throw new WorkflowDefinitionError(error instanceof Error ? error.message : `Workflow step ${key} retry policy is invalid. Fix: use a retry policy with a positive maxAttempts and a valid backoff.`, error)
    }
  }
  return cloneAndFreezeDefinition(definition)
}
