import type { IoContext } from "../operation/deadline"
import type { PruneCount, PruneCountRequest } from "../operation/pruneCount"
import { ConfigurationError } from "../domain/errors"

export const MIN_TEMPORAL_RETENTION_MS = 24 * 60 * 60 * 1000
export const DEFAULT_TEMPORAL_PRUNE_LIMIT = 1000
export const MAX_TEMPORAL_PRUNE_LIMIT = 10_000

/**
 * Deletes temporal history that a snapshot makes unreachable. For each resource that has a snapshot taken before the cutoff
 * (`olderThanMs` before the database clock), the newest such snapshot becomes the floor: revisions up to and including it, and older
 * snapshots, are deleted. History after the floor is kept whole, so every as-of read at or after the floor's time reconstructs exactly as
 * before; an as-of read before it can no longer be answered, which is the point of the window. A resource without a snapshot older than
 * the cutoff is never touched: without a snapshot the revisions are the only record of the state. Heads are never deleted.
 */
export interface TemporalPruneRequest {
  readonly olderThanMs: number
  /** Revision and snapshot rows deleted at most by this call; defaults to `DEFAULT_TEMPORAL_PRUNE_LIMIT`. */
  readonly limit?: number
}

export interface TemporalPruneResult {
  /** Revision and snapshot rows deleted. Fewer than the limit means nothing more was prunable when the call ran. */
  readonly deleted: number
}

/** A temporal history store that can delete history below a snapshot floor. Calls are safe to repeat and to overlap with appends and reads. */
export interface TemporalRetentionPort {
  prune(request: TemporalPruneRequest, io?: IoContext): Promise<TemporalPruneResult>
  /**
   * Dry run: how many rows `prune` would select now, at most `request.cap`, by the same selection (the same conditions, window and clock)
   * and without locking or changing anything. Optional: a port without it cannot answer a dry run, which then refuses.
   */
  countPrunable?(request: TemporalPruneRequest & PruneCountRequest, io?: IoContext): Promise<PruneCount>
}

export function validateTemporalPrune(request: TemporalPruneRequest): { readonly olderThanMs: number; readonly limit: number } {
  const { olderThanMs } = request
  if (!Number.isSafeInteger(olderThanMs) || olderThanMs < MIN_TEMPORAL_RETENTION_MS) {
    throw new ConfigurationError(`Temporal history prune olderThanMs must be a safe integer of at least ${MIN_TEMPORAL_RETENTION_MS} ms. Fix: keep history for at least a day.`)
  }
  const limit = request.limit ?? DEFAULT_TEMPORAL_PRUNE_LIMIT
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_TEMPORAL_PRUNE_LIMIT) throw new ConfigurationError(`Temporal history prune limit must be an integer from 1 to ${MAX_TEMPORAL_PRUNE_LIMIT}. Fix: pass a limit in that range.`)
  return Object.freeze({ olderThanMs, limit })
}
