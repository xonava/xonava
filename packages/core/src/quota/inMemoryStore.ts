import { ConfigurationError } from "../domain/errors"
import { pruneCountOf } from "../operation/pruneCount"
import { validateQuotaRequest, type QuotaPort } from "./quota"
import { validateQuotaPrune, type QuotaRetentionPort } from "./retention"
import { quotaBucketId, quotaReceiptId, quotaRefusal, quotaState, quotaWindowEnd, replayQuotaReceipt, type QuotaReceipt } from "./storage"

/** How long after its window a receipt is kept when nothing else is asked for: one day. */
export const DEFAULT_IN_MEMORY_QUOTA_RECEIPT_TTL_MS = 86_400_000
const SWEEP_INTERVAL_MS = 60_000

export interface InMemoryQuotaStoreOptions {
  /** The clock, in epoch milliseconds (default `Date.now`). */
  readonly now?: () => number
  /** How long after its window an idempotency key is remembered (default one day). */
  readonly receiptTtlMs?: number
}

/**
 * A quota store for tests and for an application that runs as one process. Every process counts for itself and a restart forgets
 * everything, so use a database store when several processes share a limit. Finished windows are removed on the way, at most once a minute.
 */
export function createInMemoryQuotaStore(options: InMemoryQuotaStoreOptions = {}): Required<QuotaPort> & Required<QuotaRetentionPort> {
  const { now = Date.now, receiptTtlMs = DEFAULT_IN_MEMORY_QUOTA_RECEIPT_TTL_MS } = options
  if (typeof now !== "function") throw new ConfigurationError("Quota store now must be a function that returns epoch milliseconds.")
  if (!Number.isSafeInteger(receiptTtlMs) || receiptTtlMs < 0) throw new ConfigurationError("Quota store receiptTtlMs must be a safe integer of at least 0. Fix: pass a number of milliseconds.")
  const windows = new Map<string, { used: number; resetAt: number }>()
  const receipts = new Map<string, QuotaReceipt>()
  let sweepAt = 0

  const finished = (olderThanMs: number): Array<() => void> => {
    const before = now() - olderThanMs
    return [
      ...[...receipts].filter(([, receipt]) => receipt.resetAt <= before).map(([id]) => () => { receipts.delete(id) }),
      ...[...windows].filter(([, window]) => window.resetAt <= before).map(([id]) => () => { windows.delete(id) }),
    ]
  }
  const sweep = (): void => {
    if (now() < sweepAt) return
    sweepAt = now() + SWEEP_INTERVAL_MS
    for (const remove of finished(receiptTtlMs)) remove()
  }

  // No method awaits before it is done, so calls never interleave.
  return Object.freeze<Required<QuotaPort> & Required<QuotaRetentionPort>>({
    async consume(input) {
      const request = validateQuotaRequest(input)
      const { amount, limit, windowMs, idempotencyKey } = request
      const bucket = quotaBucketId(request)
      const receiptId = idempotencyKey === undefined ? undefined : quotaReceiptId({ ...request, idempotencyKey })
      sweep()
      const receipt = receiptId === undefined ? undefined : receipts.get(receiptId)
      if (receipt !== undefined) return replayQuotaReceipt(request, bucket, receipt)
      const stored = windows.get(bucket)
      const end = quotaWindowEnd(now(), windowMs)
      // A clock that stepped back stays in the newer window, as in the database stores.
      const current = stored !== undefined && stored.resetAt >= end ? stored : { used: 0, resetAt: end }
      if (current.used + amount > limit) return quotaRefusal(limit, current.used, current.resetAt)
      const used = current.used + amount
      windows.set(bucket, { used, resetAt: current.resetAt })
      if (receiptId !== undefined) receipts.set(receiptId, { bucket, amount, limit, used, resetAt: current.resetAt, released: false })
      return Object.freeze({ allowed: true, used, remaining: limit - used, resetAt: current.resetAt })
    },
    async inspect(input) {
      const request = validateQuotaRequest({ ...input, amount: 1 })
      return quotaState(request, windows.get(quotaBucketId(request)), now())
    },
    async release(request) {
      const id = quotaReceiptId(request)
      const receipt = receipts.get(id)
      if (receipt === undefined || receipt.released) return { released: false }
      receipts.set(id, { ...receipt, released: true })
      const window = windows.get(receipt.bucket)
      if (window === undefined || window.resetAt !== receipt.resetAt || window.resetAt <= now()) return { released: false }
      window.used -= receipt.amount
      return { released: true }
    },
    async prune(request) {
      const { olderThanMs, limit } = validateQuotaPrune(request)
      const selected = finished(olderThanMs).slice(0, limit)
      for (const remove of selected) remove()
      return { deleted: selected.length }
    },
    async countPrunable(request) {
      return pruneCountOf(finished(validateQuotaPrune(request).olderThanMs).length, request.cap)
    },
  })
}
