import type { IoContext } from "../operation/deadline"
import type { PruneCount, PruneCountRequest } from "../operation/pruneCount"
import { ConfigurationError } from "../domain/errors"
import type { JobStatus } from "./types"

/** Statuses a job never leaves (docs/spec/execution.md); only these are pruned. */
export const TERMINAL_JOB_STATUSES: readonly JobStatus[] = Object.freeze(["succeeded", "failed", "dead_letter", "cancelled"])
/**
 * The shortest job retention. A pruned job no longer deduplicates its idempotency key, and a schedule that crashed after
 * enqueueing an occurrence but before advancing re-reads that occurrence's job, so terminal jobs outlive both windows.
 */
export const MIN_JOB_RETENTION_MS = 24 * 60 * 60 * 1000
export const DEFAULT_JOB_PRUNE_LIMIT = 1000
export const MAX_JOB_PRUNE_LIMIT = 10_000

/**
 * Deletes terminal jobs (succeeded, failed, dead-lettered, cancelled) whose `completedAt` is older than `completedTtlMs`
 * by the database clock, with their execution history. Pending, retrying and running jobs are never deleted. Enqueueing a
 * pruned job's idempotency key again creates a new job.
 */
export interface JobPruneRequest {
  readonly completedTtlMs: number
  /** Jobs deleted at most by this call; defaults to `DEFAULT_JOB_PRUNE_LIMIT`. */
  readonly limit?: number
}

export interface JobPruneResult {
  /** Jobs deleted. Fewer than the limit means no other terminal job was old enough when the call ran. */
  readonly deleted: number
}

/** A job store that can delete old terminal jobs. Calls are safe to repeat and to overlap with dispatch. */
export interface JobRetentionPort {
  prune(request: JobPruneRequest, io?: IoContext): Promise<JobPruneResult>
  /**
   * Dry run: how many rows `prune` would select now, at most `request.cap`, by the same selection (the same conditions, window and clock)
   * and without locking or changing anything. Optional: a port without it cannot answer a dry run, which then refuses.
   */
  countPrunable?(request: JobPruneRequest & PruneCountRequest, io?: IoContext): Promise<PruneCount>
}

/** Deletes progress rows whose job is gone or terminal; progress only matters while a job can still run. */
export interface JobProgressPruneRequest {
  /** Rows deleted at most by this call; defaults to `DEFAULT_JOB_PRUNE_LIMIT`. */
  readonly limit?: number
}

export interface JobProgressRetentionPort {
  prune(request?: JobProgressPruneRequest, io?: IoContext): Promise<JobPruneResult>
  /**
   * Dry run: how many rows `prune` would select now, at most `request.cap`, by the same selection (the same conditions, window and clock)
   * and without locking or changing anything. Optional: a port without it cannot answer a dry run, which then refuses.
   */
  countPrunable?(request: JobProgressPruneRequest & PruneCountRequest, io?: IoContext): Promise<PruneCount>
}

function validateLimit(limit: number | undefined): number {
  const resolved = limit ?? DEFAULT_JOB_PRUNE_LIMIT
  if (!Number.isSafeInteger(resolved) || resolved < 1 || resolved > MAX_JOB_PRUNE_LIMIT) throw new ConfigurationError(`Job prune limit must be an integer from 1 to ${MAX_JOB_PRUNE_LIMIT}`)
  return resolved
}

export function validateJobPrune(request: JobPruneRequest): { readonly completedTtlMs: number; readonly limit: number } {
  const { completedTtlMs } = request
  if (!Number.isSafeInteger(completedTtlMs) || completedTtlMs < MIN_JOB_RETENTION_MS) {
    throw new ConfigurationError(`Job prune completedTtlMs must be a safe integer of at least ${MIN_JOB_RETENTION_MS} ms`)
  }
  return Object.freeze({ completedTtlMs, limit: validateLimit(request.limit) })
}

export function validateJobProgressPrune(request: JobProgressPruneRequest = {}): { readonly limit: number } {
  return Object.freeze({ limit: validateLimit(request.limit) })
}
