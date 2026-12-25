import { ConfigurationError } from "../domain/errors"
import type { RetentionPrune } from "../execution/retentionRunner"
import { ioArgs, type IoContext } from "../operation/deadline"
import type { PruneCount, PruneCountRequest } from "../operation/pruneCount"

export const DEFAULT_QUOTA_PRUNE_LIMIT = 1000
export const MAX_QUOTA_PRUNE_LIMIT = 10_000

/**
 * Deletes counters and receipts whose window ended at least `olderThanMs` ago, by the store's clock. A deleted counter was finished, so
 * nothing changes for it. A deleted receipt is forgotten: its idempotency key counts again. Keep receipts longer than any retry can take.
 */
export interface QuotaPruneRequest {
  readonly olderThanMs: number
  /** Rows deleted at most by this call; defaults to `DEFAULT_QUOTA_PRUNE_LIMIT`. */
  readonly limit?: number
}

export interface QuotaPruneResult { readonly deleted: number }

/** A quota store that can delete finished windows. Calls are safe to repeat and to overlap with consumption. */
export interface QuotaRetentionPort {
  prune(request: QuotaPruneRequest, io?: IoContext): Promise<QuotaPruneResult>
  /** Dry run: how many rows `prune` would select now, at most `request.cap`; reads only. */
  countPrunable?(request: QuotaPruneRequest & PruneCountRequest, io?: IoContext): Promise<PruneCount>
}

export function validateQuotaPrune(request: QuotaPruneRequest): { readonly olderThanMs: number; readonly limit: number } {
  const olderThanMs = request?.olderThanMs
  if (!Number.isSafeInteger(olderThanMs) || olderThanMs < 0) throw new ConfigurationError("Quota prune olderThanMs must be a safe integer of at least 0. Fix: pass how long after its window a receipt is kept, in milliseconds.")
  const limit = request.limit ?? DEFAULT_QUOTA_PRUNE_LIMIT
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_QUOTA_PRUNE_LIMIT) throw new ConfigurationError(`Quota prune limit must be an integer from 1 to ${MAX_QUOTA_PRUNE_LIMIT}. Fix: pass a limit in that range.`)
  return Object.freeze({ olderThanMs, limit })
}

/** The prune of a quota store for the retention runner (`createRetentionRunner` of `@xonava/core/execution`). */
export function quotaRetentionPrune(store: QuotaRetentionPort, options: QuotaPruneRequest & { readonly name?: string }): RetentionPrune {
  const { olderThanMs, limit } = validateQuotaPrune(options)
  return {
    name: options.name ?? "quota",
    limit,
    run: (batch, io) => store.prune({ olderThanMs, limit: batch }, ...ioArgs(io)),
    ...(store.countPrunable === undefined ? {} : { count: (cap, io) => store.countPrunable!({ olderThanMs, limit, cap }, ...ioArgs(io)) }),
  }
}
