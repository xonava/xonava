import { ConflictError, ValidationError } from "../domain/errors"
import { canonicalSha256Hex } from "../serialization/canonicalJson"
import { encodeQuotaSubject, type QuotaDecision, type QuotaInspectRequest, type QuotaReleaseRequest, type QuotaRequest } from "./quota"

/** Format limit: the width of the quota key column in the shipped tables. */
export const MAX_QUOTA_KEY_LENGTH = 200

/** Lone surrogates and NUL have no exact stored form in every database, so two keys could become one. */
const UNSTORABLE = /[\p{Cs}\0]/u

/** True for a quota key every shipped store can keep exactly. */
export function isStorableQuotaKey(key: unknown): key is string {
  return typeof key === "string" && key.trim() !== "" && key.length <= MAX_QUOTA_KEY_LENGTH && !UNSTORABLE.test(key)
}

function storableKey(key: string): string {
  if (!isStorableQuotaKey(key)) throw new ValidationError(`Quota key cannot be stored: it must be 1 to ${MAX_QUOTA_KEY_LENGTH} characters of well-formed text without NUL. Fix: use a short name such as "exports".`)
  return key
}

/** The counter a request belongs to, as 64 hexadecimal characters. It holds the subject only as a hash, never the principal id itself. */
export function quotaBucketId(request: QuotaInspectRequest): string {
  return canonicalSha256Hex(["quota-window-v1", storableKey(request.quotaKey), encodeQuotaSubject(request.subject), request.windowMs])
}

/** The receipt of an idempotency key, as 64 hexadecimal characters. A key belongs to one quota and one subject. */
export function quotaReceiptId(request: QuotaReleaseRequest): string {
  const { idempotencyKey } = request
  if (typeof idempotencyKey !== "string" || !idempotencyKey.trim() || UNSTORABLE.test(idempotencyKey)) {
    throw new ValidationError("Quota idempotency key must be non-empty, well-formed text without NUL.")
  }
  return canonicalSha256Hex(["quota-receipt-v1", storableKey(request.quotaKey), encodeQuotaSubject(request.subject), idempotencyKey])
}

/** The end of the fixed window that holds `nowMs`. */
export function quotaWindowEnd(nowMs: number, windowMs: number): number {
  return Math.floor(nowMs / windowMs) * windowMs + windowMs
}

/** What a store keeps about an allowed consumption that carried an idempotency key. */
export interface QuotaReceipt {
  readonly bucket: string
  readonly amount: number
  readonly limit: number
  readonly used: number
  readonly resetAt: number
  readonly released: boolean
}

/** Answers a repeated idempotency key with its first decision, and refuses a key that was reused for something else or given back. */
export function replayQuotaReceipt(request: QuotaRequest, bucket: string, receipt: QuotaReceipt): QuotaDecision {
  if (receipt.bucket !== bucket || receipt.amount !== request.amount || receipt.limit !== request.limit) {
    throw new ConflictError("Quota idempotency key was already used with another amount, limit or window, so nothing was counted. Fix: use a new key for a new request.")
  }
  if (receipt.released) throw new ConflictError("Quota idempotency key was already given back, so it cannot count again. Fix: use a new key for a new request.")
  return Object.freeze({ allowed: true, used: receipt.used, remaining: receipt.limit - receipt.used, resetAt: receipt.resetAt })
}

/** The answer to a request that does not fit. */
export function quotaRefusal(limit: number, used: number, resetAt: number): QuotaDecision {
  return Object.freeze({ allowed: false, used, remaining: Math.max(limit - used, 0), resetAt })
}

/** The state of a counter at `nowMs`; a missing or finished window counts as empty. */
export function quotaState(request: QuotaInspectRequest, stored: { readonly used: number; readonly resetAt: number } | undefined, nowMs: number): QuotaDecision {
  const open = stored !== undefined && stored.resetAt > nowMs
  const used = open ? stored.used : 0
  return Object.freeze({ allowed: used < request.limit, used, remaining: Math.max(request.limit - used, 0), resetAt: open ? stored.resetAt : quotaWindowEnd(nowMs, request.windowMs) })
}
