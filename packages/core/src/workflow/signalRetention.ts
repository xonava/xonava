import type { IoContext } from "../operation/deadline"
import type { PruneCount, PruneCountRequest } from "../operation/pruneCount"
import { ConfigurationError } from "../domain/errors"
import type { WorkflowStatus } from "./types"

/**
 * Why a pending signal receipt was closed: the instance it was addressed to ended without consuming it. `terminal` is a
 * finished instance (`succeeded`, `failed`, `compensation_failed`); `cancelled` is a cancelled one.
 */
export type WorkflowSignalClosedReason = "terminal" | "cancelled"

export const WORKFLOW_SIGNAL_CLOSED_REASONS: readonly WorkflowSignalClosedReason[] = Object.freeze(["terminal", "cancelled"])

/**
 * The reason a store records on the pending receipts of an instance that moves to `status`, or null while the instance is
 * still live (pending, running, waiting, compensating). A store closes the receipts in the same atomic step as the transition.
 */
export function workflowSignalClosedReason(status: WorkflowStatus): WorkflowSignalClosedReason | null {
  if (status === "cancelled") return "cancelled"
  return status === "succeeded" || status === "failed" || status === "compensation_failed" ? "terminal" : null
}

/**
 * The shortest signal receipt retention. A receipt id deduplicates a delivery, so a consumed receipt that is pruned lets a
 * redelivery of the same id be stored again; the window keeps that far beyond any producer retry.
 */
export const MIN_WORKFLOW_SIGNAL_RETENTION_MS = 24 * 60 * 60 * 1000
export const DEFAULT_WORKFLOW_SIGNAL_PRUNE_LIMIT = 1000
export const MAX_WORKFLOW_SIGNAL_PRUNE_LIMIT = 10_000

/**
 * Deletes settled signal receipts older than `olderThanMs` by the database clock: receipts closed because their instance
 * ended (`closed_at`), and receipts consumed by a wait (`consumed_at`) unless the instance still names the receipt as the one
 * that resumed its current step (`resumeSignalId`, which the step reads on every attempt). Pending receipts of live instances
 * are never deleted. Deleting a receipt frees its id: delivering the same id again is stored as a new receipt.
 */
export interface WorkflowSignalPruneRequest {
  readonly olderThanMs: number
  /** Receipts deleted at most by this call; defaults to `DEFAULT_WORKFLOW_SIGNAL_PRUNE_LIMIT`. */
  readonly limit?: number
}

export interface WorkflowSignalPruneResult {
  /** Receipts deleted. Fewer than the limit means no other settled receipt was old enough when the call ran. */
  readonly deleted: number
}

/** A workflow store that can delete settled signal receipts. Calls are safe to repeat and to overlap with delivery and dispatch. */
export interface WorkflowSignalRetentionPort {
  prune(request: WorkflowSignalPruneRequest, io?: IoContext): Promise<WorkflowSignalPruneResult>
  /**
   * Dry run: how many rows `prune` would select now, at most `request.cap`, by the same selection (the same conditions, window and clock)
   * and without locking or changing anything. Optional: a port without it cannot answer a dry run, which then refuses.
   */
  countPrunable?(request: WorkflowSignalPruneRequest & PruneCountRequest, io?: IoContext): Promise<PruneCount>
}

export function validateWorkflowSignalPrune(request: WorkflowSignalPruneRequest): { readonly olderThanMs: number; readonly limit: number } {
  const { olderThanMs } = request
  if (!Number.isSafeInteger(olderThanMs) || olderThanMs < MIN_WORKFLOW_SIGNAL_RETENTION_MS) {
    throw new ConfigurationError(`Workflow signal prune olderThanMs must be a safe integer of at least ${MIN_WORKFLOW_SIGNAL_RETENTION_MS} ms`)
  }
  const limit = request.limit ?? DEFAULT_WORKFLOW_SIGNAL_PRUNE_LIMIT
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_WORKFLOW_SIGNAL_PRUNE_LIMIT) throw new ConfigurationError(`Workflow signal prune limit must be an integer from 1 to ${MAX_WORKFLOW_SIGNAL_PRUNE_LIMIT}`)
  return Object.freeze({ olderThanMs, limit })
}
