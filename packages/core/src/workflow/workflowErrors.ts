import { FrameworkCoreError } from "../domain/errors"
import { FencedOutError } from "../domain/fencing"

export class WorkflowDefinitionError extends FrameworkCoreError {
  constructor(message: string, details?: unknown) { super(message, "CONFIGURATION_ERROR", details) }
}
export class WorkflowStateError extends FrameworkCoreError {
  constructor(message: string, details?: unknown) { super(message, "CONFLICT", details) }
}
/** The workflow dispatcher's lease-loss error: a `FencedOutError` (code `STALE_CLAIM`), so one handler covers every component. */
export class WorkflowLeaseLostError extends FencedOutError {
  constructor(message = "Workflow lease was lost", details?: unknown) { super(message, undefined, details); this.name = "WorkflowLeaseLostError" }
}
export class WorkflowVersionError extends FrameworkCoreError {
  constructor(message: string, details?: unknown) { super(message, "VALIDATION_ERROR", details) }
}
