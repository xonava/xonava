import { encodeExecutionScopeId } from "@xonava/core/domain"
import { quotaBucketId, quotaReceiptId, validateQuotaRequest, type QuotaDecision, type QuotaInspectRequest, type QuotaReceipt, type QuotaRequest } from "@xonava/core/quota"

/** How often a consumption that lost a race (a deadlock, a duplicate key, a window that ended meanwhile) runs again before it fails. */
export const QUOTA_ATTEMPTS = 10

/** A short random wait before the next attempt, longer after each lost race, so callers of one counter stop colliding. */
export function quotaPause(attempt: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, Math.random() * Math.min(2 ** attempt, 64)) })
}

/** A validated consumption with the values the three SQL stores bind. */
export interface QuotaWork {
  readonly request: QuotaRequest
  readonly bucket: string
  readonly scopeId: string
  readonly receiptId: string | null
}

export function quotaWork(input: QuotaRequest): QuotaWork {
  const request = validateQuotaRequest(input)
  const { idempotencyKey } = request
  return {
    request,
    bucket: quotaBucketId(request),
    scopeId: encodeExecutionScopeId(request.subject.scope),
    receiptId: idempotencyKey === undefined ? null : quotaReceiptId({ ...request, idempotencyKey }),
  }
}

export function quotaInspection(input: QuotaInspectRequest): QuotaWork {
  const { quotaKey, subject, limit, windowMs } = input
  return quotaWork({ quotaKey, subject, limit, windowMs, amount: 1 })
}

export type QuotaRow = Readonly<Record<string, unknown>>

/** The stored window of a row that carries `used` and `reset_at_ms`, both null when the counter does not exist. */
export function storedWindow(row: QuotaRow | undefined): { readonly used: number; readonly resetAt: number } | undefined {
  return row === undefined || row.reset_at_ms == null ? undefined : { used: Number(row.used), resetAt: Number(row.reset_at_ms) }
}

/** The receipt of a row that carries the `r_` columns, or undefined when the key has none. */
export function storedReceipt(row: QuotaRow | undefined): QuotaReceipt | undefined {
  if (row === undefined || row.r_bucket == null) return undefined
  return {
    bucket: String(row.r_bucket), amount: Number(row.r_amount), limit: Number(row.r_limit), used: Number(row.r_used), resetAt: Number(row.r_reset_at_ms), released: Number(row.r_released) !== 0,
  }
}

/** The receipt columns under the names `storedReceipt` reads. */
export const RECEIPT_COLUMNS = "bucket AS r_bucket, amount AS r_amount, quota_limit AS r_limit, used AS r_used, reset_at_ms AS r_reset_at_ms, released AS r_released"

export function quotaAllowed(limit: number, used: number, resetAt: number): QuotaDecision {
  return { allowed: true, used, remaining: limit - used, resetAt }
}
