import { ConfigurationError, ConflictError } from "../../domain/errors"
import { FencedOutError, createFencingToken, fencingResource, fencingTokensEqual, isFencingToken, type FencingToken } from "../../domain/fencing"
import { canonicalJsonString } from "../../serialization/canonicalJson"
import type { DurableAuthorityProvenanceV1 } from "../../domain/authority"
import { assertIssuedDurableExecutionAuthority, type DurableExecutionAuthorityV1 } from "../../security/durableExecutionAuthority"
import type { InboxClaim, InboxFailure, InboxRecord, InboxReplayAttribution } from "./inbox"
import type { OutboxDeliveryRecord } from "./outboxStore"

/**
 * Pure, language-neutral delivery state machines for the transactional outbox
 * and the idempotent inbox (docs/spec/events/outbox-inbox.md).
 *
 * Stores persist records and run each transition atomically against the
 * current row (compare-and-set or a row lock); they MUST NOT implement their
 * own transition rules. Every transition takes `now` from the store's
 * authoritative clock so leases are judged against one time source.
 *
 *   outbox:  pending ──claim──▶ claimed ──published──▶ published
 *                 ▲                │
 *                 └─retry_scheduled◀┴─failure──▶ dead_lettered (attempt ≥ max)
 *
 *   A claim of a record whose attempts are exhausted (attempt ≥ maxAttempts,
 *   e.g. the final attempt crashed or hung past its lease) dead-letters it
 *   instead of starting another attempt.
 *
 *   inbox:   pending ──claim──▶ claimed ──acknowledge──▶ processed
 *                 ▲                │
 *                 └─retry_scheduled◀┴─retry/deadLetter──▶ dead_lettered ──replay──▶ pending
 */

type Claimable = { readonly state: string; readonly claim: null | { readonly leaseExpiresAt: string }; readonly nextAttemptAt?: string }
type Claimed = { readonly state: string; readonly claim: null | { readonly token: string; readonly leaseExpiresAt: string } }

export const MAX_DELIVERY_LEASE_MS = 15 * 60 * 1000
export const MAX_DELIVERY_RETRY_DELAY_MS = 7 * 24 * 60 * 60 * 1000
const FAILURE_CODE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/

const iso = (date: Date): string => date.toISOString()

function validTime(now: Date): number {
  const time = now instanceof Date ? now.getTime() : Number.NaN
  if (!Number.isFinite(time)) throw new ConfigurationError("Delivery transition requires a valid time")
  return time
}

function leaseDuration(leaseMs: number): number {
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1 || leaseMs > MAX_DELIVERY_LEASE_MS) throw new ConfigurationError(`Delivery lease must be an integer from 1 to ${MAX_DELIVERY_LEASE_MS} ms`)
  return leaseMs
}

function retryDelay(delayMs: number): number {
  if (!Number.isSafeInteger(delayMs) || delayMs < 0 || delayMs > MAX_DELIVERY_RETRY_DELAY_MS) throw new ConfigurationError(`Delivery retry delay must be an integer from 0 to ${MAX_DELIVERY_RETRY_DELAY_MS} ms`)
  return delayMs
}

function attemptLimit(maxAttempts: number): number {
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) throw new ConfigurationError("Delivery maxAttempts must be a positive integer")
  return maxAttempts
}

/** Failure codes are stable identifiers, never free text, so they cannot carry sensitive data. */
export function normalizeDeliveryFailureCode(code: unknown): string {
  return typeof code === "string" && FAILURE_CODE.test(code) ? code : "DELIVERY_FAILED"
}

function claimToken(token: string): string {
  if (typeof token !== "string" || token.length < 1 || token.length > 256) throw new ConfigurationError("Delivery claim token must be 1 to 256 characters")
  return token
}

function owner(value: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 256) throw new ConfigurationError("Delivery claim owner must be 1 to 256 characters")
  return value
}

/** Whether a record may be claimed at `now` (pending, due retry, or expired claim). */
export function isDeliveryClaimable(record: Claimable, now: Date): boolean {
  const time = validTime(now)
  if (record.state === "pending") return true
  if (record.state === "retry_scheduled") return record.nextAttemptAt === undefined || time >= Date.parse(record.nextAttemptAt)
  return record.state === "claimed" && record.claim !== null && time >= Date.parse(record.claim.leaseExpiresAt)
}

/** The fence of an inbox record's live claim (resource `inbox:<scope>:<consumer>:<message>`), or null while it holds none. */
export function inboxClaimFence(record: Pick<InboxRecord, "scopeId" | "consumerKey" | "messageId" | "claim">): FencingToken | null {
  return record.claim === null ? null : createFencingToken(fencingResource("inbox", record.scopeId, record.consumerKey, record.messageId), record.claim.owner, record.claim.token)
}

/** The fence of an outbox delivery's live claim (resource `outbox:<scope>:<message>`), or null while it holds none. */
export function outboxClaimFence(record: Pick<OutboxDeliveryRecord, "scopeId" | "envelope" | "claim">): FencingToken | null {
  return record.claim === null ? null : createFencingToken(fencingResource("outbox", record.scopeId, record.envelope.messageId), record.claim.owner, record.claim.token)
}

/** Throws FencedOutError unless `fence` is the live, unexpired claim: same resource, owner and token. */
function assertAlive(record: Claimed, live: FencingToken | null, fence: FencingToken, now: Date): void {
  const time = validTime(now)
  if (record.state !== "claimed" || record.claim === null || live === null || !isFencingToken(fence) || !fencingTokensEqual(live, fence) || time >= Date.parse(record.claim.leaseExpiresAt)) throw new FencedOutError(undefined, isFencingToken(fence) ? fence.resource : undefined)
}

/** Throws FencedOutError unless `fence` is the inbox record's live, unexpired claim. */
export function assertInboxClaimAlive(record: InboxRecord, fence: FencingToken, now: Date): void { assertAlive(record, inboxClaimFence(record), fence, now) }

/** Throws FencedOutError unless `fence` is the outbox delivery's live, unexpired claim. */
export function assertOutboxClaimAlive(record: OutboxDeliveryRecord, fence: FencingToken, now: Date): void { assertAlive(record, outboxClaimFence(record), fence, now) }

function newClaim(args: { owner: string; token: string; leaseMs: number; now: Date }): InboxClaim {
  const time = validTime(args.now)
  return Object.freeze({ token: claimToken(args.token), owner: owner(args.owner), claimedAt: iso(args.now), leaseExpiresAt: iso(new Date(time + leaseDuration(args.leaseMs))) })
}

function withoutRetryTime<T extends { readonly nextAttemptAt?: string }>(record: T): Omit<T, "nextAttemptAt"> {
  const { nextAttemptAt: _nextAttemptAt, ...rest } = record
  return rest
}

/** Claim arguments. `maxAttempts` (the delivery policy's limit) bounds attempts counted at claim time. */
export interface DeliveryClaimArgs { readonly owner: string; readonly token: string; readonly leaseMs: number; readonly now: Date; readonly maxAttempts?: number }

/**
 * Whether a claimable record has used up its attempt budget. When it has, the
 * claim dead-letters it: LEASE_EXPIRED when the last attempt's claim lapsed
 * (crashed or hung worker), ATTEMPTS_EXHAUSTED otherwise. Without
 * `maxAttempts` (callers that omit it) the budget is not enforced at claim time.
 */
function exhaustedClaimCode(record: Claimable & { readonly attempt: number }, maxAttempts: number | undefined): string | null {
  if (maxAttempts === undefined || record.attempt < attemptLimit(maxAttempts)) return null
  return record.state === "claimed" ? "LEASE_EXPIRED" : "ATTEMPTS_EXHAUSTED"
}

// ---------------------------------------------------------------- outbox

/**
 * Deterministic, key-sorted form of a JSON-normalised value. Used when
 * canonical JSON refuses a value (e.g. an unsafe integer) so equal payloads
 * still compare equal regardless of object key order.
 */
function stableJsonForm(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJsonForm).join(",")}]`
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJsonForm(record[key])}`).join(",")}}`
  }
  if (typeof value === "number") return String(value)
  return JSON.stringify(value) ?? "null"
}

function payloadForm(record: OutboxDeliveryRecord): string {
  const value = { scopeId: record.scopeId, eventType: record.envelope?.eventType, payloadVersion: record.envelope?.payloadVersion, payload: record.envelope?.payload }
  // Normalise through JSON first so stores that drop undefined members or
  // rebuild objects compare equal; fall back if canonicalisation is refused.
  const plain: unknown = JSON.parse(JSON.stringify(value) ?? "null")
  try { return canonicalJsonString(plain) } catch { return stableJsonForm(plain) }
}

/**
 * Idempotent append: an existing record with the same key and payload wins; a
 * different idempotency key or a different payload under the same message id
 * is a conflict.
 */
export function appendOutboxDelivery(current: OutboxDeliveryRecord | null, record: OutboxDeliveryRecord): OutboxDeliveryRecord {
  if (record.state !== "pending" || record.attempt !== 0 || record.claim !== null) throw new ConfigurationError("New outbox deliveries must be pending, unclaimed, and unattempted")
  if (current === null) return record
  if (current.idempotencyKey !== record.idempotencyKey) throw new ConflictError("Outbox message id reused with a different idempotency key")
  if (payloadForm(current) !== payloadForm(record)) throw new ConflictError("Outbox message id reused with a different payload")
  return current
}

export function claimOutboxDelivery(record: OutboxDeliveryRecord, args: DeliveryClaimArgs): OutboxDeliveryRecord | null {
  if (!isDeliveryClaimable(record, args.now)) return null
  const exhausted = exhaustedClaimCode(record, args.maxAttempts)
  if (exhausted !== null) return { ...withoutRetryTime(record), state: "dead_lettered", claim: null, lastFailure: { code: exhausted, occurredAt: iso(args.now) } }
  return { ...withoutRetryTime(record), state: "claimed", attempt: record.attempt + 1, claim: newClaim(args) }
}

export function markOutboxDeliveryPublished(record: OutboxDeliveryRecord, fence: FencingToken, now: Date): OutboxDeliveryRecord {
  assertOutboxClaimAlive(record, fence, now)
  return { ...withoutRetryTime(record), state: "published", claim: null, publishedAt: iso(now) }
}

/** Schedules a retry after `delayMs`, or dead-letters once `attempt` has reached `maxAttempts`. */
export function recordOutboxDeliveryFailure(record: OutboxDeliveryRecord, args: { fence: FencingToken; code: string; delayMs: number; maxAttempts: number; now: Date }): OutboxDeliveryRecord {
  assertOutboxClaimAlive(record, args.fence, args.now)
  const lastFailure = { code: normalizeDeliveryFailureCode(args.code), occurredAt: iso(args.now) }
  if (record.attempt >= attemptLimit(args.maxAttempts)) return { ...withoutRetryTime(record), state: "dead_lettered", claim: null, lastFailure }
  return { ...record, state: "retry_scheduled", claim: null, nextAttemptAt: iso(new Date(validTime(args.now) + retryDelay(args.delayMs))), lastFailure }
}

/**
 * Hands a live claim back without spending the attempt it counted, for a process that is shutting down. A first attempt
 * returns to `pending`, a later one to `retry_scheduled` and due now. Fenced like every other transition.
 */
export function releaseOutboxClaim(record: OutboxDeliveryRecord, fence: FencingToken, now: Date): OutboxDeliveryRecord {
  assertOutboxClaimAlive(record, fence, now)
  return released(record, now)
}

function released<T extends { readonly attempt: number; readonly nextAttemptAt?: string; readonly claim: unknown; readonly state: string }>(record: T, now: Date): T {
  const attempt = Math.max(0, record.attempt - 1)
  const next = { ...withoutRetryTime(record), attempt, claim: null }
  return (attempt === 0 ? { ...next, state: "pending" } : { ...next, state: "retry_scheduled", nextAttemptAt: iso(now) }) as unknown as T
}

/**
 * Operator retry of a dead-lettered delivery: it becomes `pending` again with a fresh attempt budget (attempt 0), no claim and no
 * retry time. The last failure stays, so the history of why it was dead-lettered survives until the next attempt settles it. Only a
 * dead-lettered record is eligible; a published, pending, claimed or retry-scheduled one is refused (a live claim's owner holds
 * the fence, and a published delivery must never be sent again).
 */
export function requeueOutboxDelivery(record: OutboxDeliveryRecord): OutboxDeliveryRecord {
  if (record.state !== "dead_lettered") throw new ConflictError("Only a dead-lettered outbox delivery may be requeued")
  return { ...withoutRetryTime(record), state: "pending", attempt: 0, claim: null }
}

// ----------------------------------------------------------------- inbox

/** First observation creates the record; later observations only refresh lastObservedAt. */
export function observeInboxRecord(current: InboxRecord | null, record: InboxRecord, now: Date): InboxRecord {
  if (current === null) {
    if (record.state !== "pending" || record.attempt !== 0 || record.claim !== null) throw new ConfigurationError("New inbox records must be pending, unclaimed, and unattempted")
    return { ...record, lastObservedAt: iso(now) }
  }
  return current
}

export function claimInboxRecord(record: InboxRecord, args: DeliveryClaimArgs): InboxRecord | null {
  if (!isDeliveryClaimable(record, args.now)) return null
  const exhausted = exhaustedClaimCode(record, args.maxAttempts)
  if (exhausted !== null) return deadLettered(record, exhausted, args.now)
  return { ...withoutRetryTime(record), state: "claimed", attempt: record.attempt + 1, claim: newClaim(args), lastObservedAt: iso(args.now) }
}

export function renewInboxClaim(record: InboxRecord, args: { fence: FencingToken; leaseMs: number; now: Date }): InboxRecord {
  assertInboxClaimAlive(record, args.fence, args.now)
  return { ...record, claim: { ...record.claim!, leaseExpiresAt: iso(new Date(validTime(args.now) + leaseDuration(args.leaseMs))) }, lastObservedAt: iso(args.now) }
}

/**
 * The history entry of a replayed generation records who requested the replay and why. `record.replay` holds only the
 * latest request and is overwritten by the next replay; the history is what keeps every operator's attribution.
 */
function replayAttribution(record: InboxRecord): { replay?: InboxReplayAttribution } {
  if (record.replay.kind !== "replayed") return {}
  return { replay: { requestedAt: record.replay.requestedAt, requestedBy: record.replay.requestedBy, reason: record.replay.reason } }
}

/** The local mutation committed in the same transaction: mark processed and record history. */
export function acknowledgeInboxRecord(record: InboxRecord, fence: FencingToken, now: Date): InboxRecord {
  assertInboxClaimAlive(record, fence, now)
  return { ...withoutRetryTime(record), state: "processed", claim: null, processedAt: iso(now), lastObservedAt: iso(now), history: [...record.history, { generation: record.replayGeneration, terminalState: "processed", at: iso(now), ...replayAttribution(record) }] }
}

function deadLettered(record: InboxRecord, code: string, now: Date): InboxRecord {
  const failure: InboxFailure = { code: normalizeDeliveryFailureCode(code), retryable: false, occurredAt: iso(now) }
  return { ...withoutRetryTime(record), state: "dead_lettered", claim: null, deadLetteredAt: iso(now), lastFailure: failure, lastObservedAt: iso(now), history: [...record.history, { generation: record.replayGeneration, terminalState: "dead_lettered", at: iso(now), failure, ...replayAttribution(record) }] }
}

export function scheduleInboxRetry(record: InboxRecord, args: { fence: FencingToken; code: string; delayMs: number; maxAttempts: number; now: Date }): InboxRecord {
  assertInboxClaimAlive(record, args.fence, args.now)
  if (record.attempt >= attemptLimit(args.maxAttempts)) return deadLettered(record, args.code, args.now)
  const failure: InboxFailure = { code: normalizeDeliveryFailureCode(args.code), retryable: true, occurredAt: iso(args.now) }
  return { ...record, state: "retry_scheduled", claim: null, nextAttemptAt: iso(new Date(validTime(args.now) + retryDelay(args.delayMs))), lastFailure: failure, lastObservedAt: iso(args.now) }
}

/** The inbox form of `releaseOutboxClaim`: no attempt spent, no history entry, since nothing reached a terminal state. */
export function releaseInboxClaim(record: InboxRecord, fence: FencingToken, now: Date): InboxRecord {
  assertInboxClaimAlive(record, fence, now)
  return { ...released(record, now), lastObservedAt: iso(now) }
}

export function deadLetterInboxRecord(record: InboxRecord, args: { fence: FencingToken; code: string; now: Date }): InboxRecord {
  assertInboxClaimAlive(record, args.fence, args.now)
  return deadLettered(record, args.code, args.now)
}

/** The replay authority gate: issued by core, for the record's scope, caused by this replay, and for the requester's provenance. */
function assertReplayAuthority(record: InboxRecord, authority: DurableExecutionAuthorityV1, requestedBy: DurableAuthorityProvenanceV1): void {
  assertIssuedDurableExecutionAuthority(authority, "Replay authority")
  if (authority.scopeId !== record.scopeId) throw new ConfigurationError("Replay refused: its authority was issued for a different scope than the inbox record, so it could redeliver another scope's event. Fix: issue the replay grant for the record's own scope with issueReplayGrant.")
  const cause = authority.causation
  if (cause.kind !== "replay" || cause.consumerKey !== record.consumerKey || cause.messageId !== record.messageId) throw new ConfigurationError("Replay authority must be caused by this replay of this inbox record")
  if (canonicalJsonString(authority.provenance) !== canonicalJsonString(requestedBy)) throw new ConfigurationError("Replay authority provenance must be the replay requester's provenance")
}

/**
 * Operator replay of a dead-lettered delivery under a new generation. History is preserved: each terminal entry of a
 * replayed generation carries that replay's requester and reason, so a second replay does not lose the first.
 */
export function replayInboxRecord(record: InboxRecord, request: { requestedBy: DurableAuthorityProvenanceV1; reason: string; now: Date; authority?: DurableExecutionAuthorityV1 }): InboxRecord {
  if (record.state !== "dead_lettered") throw new ConflictError("Only dead-lettered delivery may be replayed")
  if (typeof request.reason !== "string" || !request.reason.trim() || request.reason.length > 1024) throw new ConfigurationError("Replay requires a reason of 1 to 1024 characters")
  const generation = record.replayGeneration + 1
  if (request.authority !== undefined) assertReplayAuthority(record, request.authority, request.requestedBy)
  return { ...withoutRetryTime(record), state: "pending", attempt: 0, replayGeneration: generation, claim: null, replay: { kind: "replayed", replayGeneration: generation, requestedAt: iso(request.now), requestedBy: request.requestedBy, reason: request.reason, ...(request.authority !== undefined ? { authority: request.authority } : {}) }, lastObservedAt: iso(request.now) }
}

/** Most records one due-discovery call returns. */
export const MAX_DUE_DELIVERY_LIMIT = 1000

/**
 * Arguments of `listDue` on `OutboxStore` and `InboxPort`: the records a relay can claim now, oldest due first.
 * Discovery is read-only; the relay then claims each record with `claim`, which stays the one atomic, fenced transition.
 */
export interface ListDueDeliveriesArgs {
  /** How many records to return, 1 to `MAX_DUE_DELIVERY_LIMIT`. */
  readonly limit: number
  /** The instant "due" is judged at; defaults to the caller's clock. A record with no `nextAttemptAt` is due at any instant. */
  readonly now?: Date
}

/** Validates `ListDueDeliveriesArgs` and returns the limit and the instant as the ISO string the records store `nextAttemptAt` in. */
export function validateListDueDeliveries(args: ListDueDeliveriesArgs): { readonly limit: number; readonly nowIso: string } {
  if (!Number.isSafeInteger(args.limit) || args.limit < 1 || args.limit > MAX_DUE_DELIVERY_LIMIT) throw new ConfigurationError(`Due-delivery discovery limit must be an integer from 1 to ${MAX_DUE_DELIVERY_LIMIT}. Fix: pass a limit in range.`)
  const now = args.now ?? new Date()
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new ConfigurationError("Due-delivery discovery `now` must be a valid Date. Fix: pass a valid Date or omit it.")
  return { limit: args.limit, nowIso: now.toISOString() }
}
