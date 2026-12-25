import type { AtomicBatchCommand } from "../persistence/atomicBatchCommands"

type Stage = (commands: readonly AtomicBatchCommand[]) => void

// Keyed by the context object the pipeline issued: a copy, a cast or a hand-built context stages nothing.
const stages = new WeakMap<object, Stage>()

/** Internal. The batch pipeline registers how the framework's own rows join the batch of this preparation context. */
export function registerFrameworkCommandStage(context: object, stage: Stage): void {
  stages.set(context, stage)
}

/**
 * Internal, not exported from the package. Rows of the framework's own tables that commit with a semantic batch. They are added
 * after the authorization plan has constrained the application's commands, because the plan speaks about the application's fields.
 * Undefined for a context the batch pipeline did not issue.
 */
export function frameworkCommandStage(context: object): Stage | undefined {
  return stages.get(context)
}
