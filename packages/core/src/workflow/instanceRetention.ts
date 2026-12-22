import type { IoContext } from "../operation/deadline"
import type { PruneCount, PruneCountRequest } from "../operation/pruneCount"
import { ConfigurationError } from "../domain/errors"
import type { WorkflowStatus } from "./types"

/** The statuses of an instance that will never run again: the only instances a prune may delete. */
export const WORKFLOW_PRUNABLE_STATUSES: readonly WorkflowStatus[] = Object.freeze(["succeeded", "failed", "cancelled", "compensation_failed"])

/**
 * The shortest instance retention. An instance id deduplicates a start (a second start of the same id returns the existing instance), so a
 * pruned id can start a new run; the window keeps that far beyond any producer retry.
 */
export const MIN_WORKFLOW_INSTANCE_RETENTION_MS = 24 * 60 * 60 * 1000
export const DEFAULT_WORKFLOW_INSTANCE_PRUNE_LIMIT = 1000
export const MAX_WORKFLOW_INSTANCE_PRUNE_LIMIT = 10_000

/**
 * Deletes finished workflow instances whose last update is older than `olderThanMs` by the database clock, together with their signal
 * receipts. An instance is deleted only when it is finished (`succeeded`, `failed`, `cancelled`, `compensation_failed`), no instance names it as
 * its parent, and, when it is a child, its parent is finished too (a live parent replays its steps and must still find the child it
 * started). Children go before their parents: a tree is removed from the leaves up, across batches or runs. Live instances are never deleted.
 */
export interface WorkflowInstancePruneRequest {
  readonly olderThanMs: number
  /** Instances deleted at most by this call; defaults to `DEFAULT_WORKFLOW_INSTANCE_PRUNE_LIMIT`. */
  readonly limit?: number
}

export interface WorkflowInstancePruneResult {
  /** Instances deleted (their signal receipts go with them and are not counted). Fewer than the limit means no other instance was prunable when the call ran. */
  readonly deleted: number
}

/** A workflow store that can delete finished instances. Calls are safe to repeat and to overlap with dispatch, delivery and signal prunes. */
export interface WorkflowInstanceRetentionPort {
  pruneInstances(request: WorkflowInstancePruneRequest, io?: IoContext): Promise<WorkflowInstancePruneResult>
  /**
   * Dry run: how many rows `pruneInstances` would select now, at most `request.cap`, by the same selection (the same conditions, window and clock)
   * and without locking or changing anything. Optional: a port without it cannot answer a dry run, which then refuses.
   */
  countPrunableInstances?(request: WorkflowInstancePruneRequest & PruneCountRequest, io?: IoContext): Promise<PruneCount>
}

export function validateWorkflowInstancePrune(request: WorkflowInstancePruneRequest): { readonly olderThanMs: number; readonly limit: number } {
  const { olderThanMs } = request
  if (!Number.isSafeInteger(olderThanMs) || olderThanMs < MIN_WORKFLOW_INSTANCE_RETENTION_MS) {
    throw new ConfigurationError(`Workflow instance prune olderThanMs must be a safe integer of at least ${MIN_WORKFLOW_INSTANCE_RETENTION_MS} ms. Fix: keep finished instances for at least a day.`)
  }
  const limit = request.limit ?? DEFAULT_WORKFLOW_INSTANCE_PRUNE_LIMIT
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_WORKFLOW_INSTANCE_PRUNE_LIMIT) throw new ConfigurationError(`Workflow instance prune limit must be an integer from 1 to ${MAX_WORKFLOW_INSTANCE_PRUNE_LIMIT}. Fix: pass a limit in that range.`)
  return Object.freeze({ olderThanMs, limit })
}
