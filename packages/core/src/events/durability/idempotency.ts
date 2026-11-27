import type { IoContext } from "../../operation/deadline"
import { encodeExecutionScopeId, type ExecutionScope } from "../../domain/executionScope"
import { ConfigurationError } from "../../domain/errors"

export interface IdempotencyRetentionPolicy { readonly completedTtlMs: number; readonly abandonedTtlMs: number }
export interface IdempotencyNamespace { readonly value: string; readonly scopeId: string; readonly operationKey: string; readonly retention: IdempotencyRetentionPolicy }
export function createIdempotencyNamespace(scope: ExecutionScope, operationKey: string, retention: IdempotencyRetentionPolicy): IdempotencyNamespace {
  if (!operationKey.trim()) throw new TypeError("idempotency operationKey must be non-empty")
  for (const [key, value] of Object.entries(retention)) if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`idempotency ${key} must be a positive safe integer`)
  const scopeId = encodeExecutionScopeId(scope)
  return Object.freeze({ value: `${scopeId}:${operationKey}`, scopeId, operationKey, retention: Object.freeze({ ...retention }) })
}

/** The identity of one mutation within an idempotency scope. */
export interface IdempotencyRequest {
  scope: string
  key: string
  fingerprint: string
  /** Reservation lifetime before a failed worker may be safely replaced. */
  leaseDurationMs?: number
}

/** A reservation that may complete the mutation it acquired. */
export interface IdempotencyAcquired {
  outcome: "acquired"
  token: string
}

/** The result of an earlier completed mutation with the same identity. */
export interface IdempotencyReplay<TResult> {
  outcome: "replay"
  result: TResult
}

/** Another mutation with the same identity is still being completed. */
export interface IdempotencyInProgress {
  outcome: "in-progress"
}

export interface IdempotencyLease extends IdempotencyRequest {
  token: string
}

/**
 * The mutation committed, but a safe replayable response has not been finalized
 * yet. Callers must never invent a response; they should either reconstruct via a
 * route-provided committed-response resolver or retry until the row completes.
 */
export interface IdempotencyBusinessCommitted {
  outcome: "business-committed"
  token: string
  resource?: IdempotencyResourceIdentity
  invalidations?: readonly string[]
}

/** The key was already used for a different mutation fingerprint. */
export interface IdempotencyConflict {
  outcome: "conflict"
}

/** Stable mutation identity used by the durable commit receipt. */
export interface IdempotencyResourceIdentity {
  entity: string
  id: string
  /** Committed resource generation/version, when the resource exposes one. */
  version?: EntityVersion
}

/**
 * Durable commit receipt persisted atomically with the business mutation. It
 * proves the mutation committed and carries only stable identity + durable
 * obligations. It NEVER carries a replayable business/HTTP response, because a
 * response must be produced by the authorized committed reread/projection path.
 */
export interface IdempotencyCommitItem {
  scope: string
  key: string
  fingerprint: string
  token: string
  /** Stable resource identity used to rebuild a safe response after a crash. */
  resource?: IdempotencyResourceIdentity
  /** Durable cache-invalidation obligations committed with the mutation. */
  invalidations?: readonly string[]
}

export type IdempotencyAcquireResult<TResult> =
  | IdempotencyAcquired
  | IdempotencyReplay<TResult>
  | IdempotencyInProgress
  | IdempotencyBusinessCommitted
  | IdempotencyConflict

export interface IdempotencyCompletion<TResult> extends IdempotencyRequest {
  token: string
  /** The final replayable result, written only by complete(). */
  result: TResult
  resource?: IdempotencyResourceIdentity
  invalidations?: readonly string[]
}

/** A committed reservation whose durable invalidation obligation is still pending. */
export interface PendingInvalidation {
  scope: string
  key: string
  fingerprint: string
  token: string
  invalidations: string[]
  /** The durable committed result descriptor, enough to reconstruct completion. */
  result: unknown
}

/** A claimed pending invalidation leased to a finalizer worker. */
export interface ClaimedPendingInvalidation extends PendingInvalidation {
  claimToken: string
  claimOwner: string
}

/**
 * Base idempotency boundary. `acquire` must atomically reserve a new request
 * identity; implementations must never replay a result for a different
 * fingerprint. The base port can only finalize AFTER a commit and must never be
 * used to authorize a mutation unless it is a durable port below.
 * Per P3 audit: keep this focused on acquire/renew/complete only.
 * Scanning/claiming belongs exclusively to IdempotencyFinalizationPort.
 */
export interface IdempotencyPort<TResult = unknown> {
  acquire(request: IdempotencyRequest, io?: IoContext): Promise<IdempotencyAcquireResult<TResult>>
  /** Extends the reservation only when the caller still owns it. */
  renew(lease: IdempotencyLease, io?: IoContext): Promise<void>
  /** Records the final replayable result after commit. */
  complete(completion: IdempotencyCompletion<TResult>, io?: IoContext): Promise<void>
  /**
   * Releases a reservation whose mutation failed before committing, so a
   * retry can run immediately instead of waiting for the lease to lapse.
   * Implementations MUST delete only a reservation that is still in progress,
   * owned by `lease.token`, and has no business-commit receipt; anything else
   * (including an unknown commit outcome that did commit) is left untouched.
   * Optional: without it, the reservation simply expires with its lease.
   */
  abandon?(lease: IdempotencyLease, io?: IoContext): Promise<void>
}

/**
 * Dedicated finalization boundary for durable invalidation obligations.
 * Exclusively owns scanning and claiming; the base IdempotencyPort must not
 * duplicate these operations. Implementations that need finalizer behavior
 * should implement both ports (FinalizerPort = IdempotencyPort & IdempotencyFinalizationPort).
 */
export interface IdempotencyFinalizationPort<TResult = unknown> {
  /** Lease a batch of pending invalidations to a specific finalizer worker. */
  claimPendingInvalidations(args: {
    limit?: number
    claimOwner: string
    leaseMs: number
    claimToken?: string
  }, io?: IoContext): Promise<ClaimedPendingInvalidation[]>
  /** Acknowledges a claimed invalidation obligation (lease-guarded). */
  ackClaimedInvalidation(request: {
    scope: string
    key: string
    fingerprint: string
    token: string
    claimToken: string
  }, io?: IoContext): Promise<void>
  /** Completes a claimed invalidation obligation with a replayable result (lease-guarded). */
  completeClaimedInvalidation(completion: IdempotencyCompletion<TResult> & { claimToken: string }, io?: IoContext): Promise<void>
}

/** The longest reservation lease a store accepts; an abandoned reservation is only prunable after it. */
export const MAX_IDEMPOTENCY_LEASE_MS = 24 * 60 * 60 * 1000
export const DEFAULT_IDEMPOTENCY_PRUNE_LIMIT = 1000
export const MAX_IDEMPOTENCY_PRUNE_LIMIT = 10_000

/**
 * What one prune call may delete. Times are measured by the store's database clock.
 * - `completedTtlMs`: completed reservations whose completion is older than this. A key is deduplicated only while
 *   its reservation exists: a request repeated after its row is pruned runs again instead of replaying.
 * - `abandonedTtlMs`: in-progress reservations whose last acquire or renew is older than this. It must be at least
 *   `MAX_IDEMPOTENCY_LEASE_MS`, so no live reservation can be pruned.
 * Business-committed reservations (their finalization may still be pending) and poisoned ones are never pruned.
 */
export interface IdempotencyPruneRequest {
  readonly retention: IdempotencyRetentionPolicy
  /** Rows deleted at most by this call; defaults to `DEFAULT_IDEMPOTENCY_PRUNE_LIMIT`. */
  readonly limit?: number
}

export interface IdempotencyPruneResult {
  /** Rows deleted. Fewer than the limit means nothing else was prunable when the call ran. */
  readonly deleted: number
}

/** A store that can delete expired reservations. Run it on a schedule; calls are safe to repeat and to overlap. */
export interface IdempotencyRetentionPort {
  prune(request: IdempotencyPruneRequest, io?: IoContext): Promise<IdempotencyPruneResult>
}

export interface ValidatedIdempotencyPrune {
  readonly completedTtlMs: number
  readonly abandonedTtlMs: number
  readonly limit: number
}

/** Validates a prune request for a store; throws `ConfigurationError` when it could delete live or invalid data. */
export function validateIdempotencyPrune(request: IdempotencyPruneRequest): ValidatedIdempotencyPrune {
  const { completedTtlMs, abandonedTtlMs } = request.retention ?? ({} as Partial<IdempotencyRetentionPolicy>)
  if (!Number.isSafeInteger(completedTtlMs) || completedTtlMs < 1) throw new ConfigurationError("Idempotency prune completedTtlMs must be a positive safe integer")
  if (!Number.isSafeInteger(abandonedTtlMs) || abandonedTtlMs < MAX_IDEMPOTENCY_LEASE_MS) {
    throw new ConfigurationError(`Idempotency prune abandonedTtlMs must be a safe integer of at least ${MAX_IDEMPOTENCY_LEASE_MS} ms, the longest lease`)
  }
  const limit = request.limit ?? DEFAULT_IDEMPOTENCY_PRUNE_LIMIT
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_IDEMPOTENCY_PRUNE_LIMIT) throw new ConfigurationError(`Idempotency prune limit must be an integer from 1 to ${MAX_IDEMPOTENCY_PRUNE_LIMIT}`)
  return Object.freeze({ completedTtlMs, abandonedTtlMs, limit })
}

export function isIdempotencyRetentionPort(port: unknown): port is IdempotencyRetentionPort {
  return typeof port === "object" && port !== null && typeof (port as Partial<IdempotencyRetentionPort>).prune === "function"
}

/** Intersection helper for stores that serve both mutation and finalization. */
export type FinalizerPort<TResult = unknown> = IdempotencyPort<TResult> & IdempotencyFinalizationPort<TResult>

/**
 * A port whose committed receipt joins the interactive business transaction.
 * The token-fenced marker aborts the transaction when ownership is lost, so a
 * mutation can never commit and then re-execute.
 */
export interface TransactionalIdempotencyPort<TResult = unknown> extends IdempotencyPort<TResult> {
  markCommittedInTransaction(
    completion: IdempotencyCommitItem,
    persistence: import("../../persistence/provider").PersistenceProvider,
    io?: IoContext,
  ): Promise<void>
}

/**
 * A port whose committed receipt joins a non-transactional adapter's atomic
 * batch as an adapter-owned item. The item must include a database-enforced
 * ownership assertion that aborts the whole batch when the reservation token is
 * stale, and must never carry a replayable response.
 */
export interface AtomicBatchIdempotencyPort<TResult = unknown> extends IdempotencyPort<TResult> {
  createCommitBatchItem(completion: IdempotencyCommitItem): import("../../persistence/provider").AtomicBatchItem<unknown>
}

export type DurableIdempotencyPort<TResult = unknown> =
  | TransactionalIdempotencyPort<TResult>
  | AtomicBatchIdempotencyPort<TResult>

export function isTransactionalIdempotencyPort<TResult>(
  port: IdempotencyPort<TResult>,
): port is TransactionalIdempotencyPort<TResult> {
  return typeof (port as Partial<TransactionalIdempotencyPort<TResult>>).markCommittedInTransaction === "function"
}

export function isAtomicBatchIdempotencyPort<TResult>(
  port: IdempotencyPort<TResult>,
): port is AtomicBatchIdempotencyPort<TResult> {
  return typeof (port as Partial<AtomicBatchIdempotencyPort<TResult>>).createCommitBatchItem === "function"
}

export function isDurableIdempotencyPort<TResult>(port: IdempotencyPort<TResult>): port is DurableIdempotencyPort<TResult> {
  return isTransactionalIdempotencyPort(port) || isAtomicBatchIdempotencyPort(port)
}

export function isIdempotencyFinalizationPort<TResult>(
  port: IdempotencyPort<TResult>,
): port is FinalizerPort<TResult> {
  const p = port as Partial<IdempotencyFinalizationPort<TResult>>
  return (
    typeof p.claimPendingInvalidations === "function" &&
    typeof p.ackClaimedInvalidation === "function" &&
    typeof p.completeClaimedInvalidation === "function"
  )
}
import type { EntityVersion } from "../../serialization/version"
