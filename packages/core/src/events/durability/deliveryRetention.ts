import type { IoContext } from "../../operation/deadline"
import type { PruneCount, PruneCountRequest } from "../../operation/pruneCount"
import { ConfigurationError } from "../../domain/errors"
import { MAX_DELIVERY_RETRY_DELAY_MS } from "./delivery"

export const DEFAULT_DELIVERY_PRUNE_LIMIT = 1000
export const MAX_DELIVERY_PRUNE_LIMIT = 10_000
/**
 * The shortest retention for processed inbox records: the longest retry delay the delivery runners schedule. A processed
 * record is what makes a redelivered message a no-op, so it must outlive every redelivery the framework itself causes.
 */
export const MIN_INBOX_PROCESSED_TTL_MS = MAX_DELIVERY_RETRY_DELAY_MS

export interface DeliveryPruneResult {
  /** Records deleted. Fewer than the limit means nothing else was prunable when the call ran. */
  readonly deleted: number
}

/**
 * Deletes published outbox delivery records whose `publishedAt` is older than `publishedTtlMs` by the store's database
 * clock. Pending, claimed, retry-scheduled and dead-lettered records are never deleted. Appending a pruned message id
 * again starts a new delivery.
 */
export interface OutboxPruneRequest {
  readonly publishedTtlMs: number
  /** Records deleted at most by this call; defaults to `DEFAULT_DELIVERY_PRUNE_LIMIT`. */
  readonly limit?: number
}

/**
 * Deletes processed inbox records whose `processedAt` is older than `processedTtlMs` (at least
 * `MIN_INBOX_PROCESSED_TTL_MS`) by the store's database clock. Records in every other state, including dead-lettered
 * ones awaiting replay, are never deleted. A message redelivered after its record is pruned is processed again.
 */
export interface InboxPruneRequest {
  readonly processedTtlMs: number
  /** Records deleted at most by this call; defaults to `DEFAULT_DELIVERY_PRUNE_LIMIT`. */
  readonly limit?: number
}

/** An outbox store that can delete published delivery records. Calls are safe to repeat and to overlap. */
export interface OutboxRetentionPort {
  prune(request: OutboxPruneRequest, io?: IoContext): Promise<DeliveryPruneResult>
  /**
   * Dry run: how many rows `prune` would select now, at most `request.cap`, by the same selection (the same conditions, window and clock)
   * and without locking or changing anything. Optional: a port without it cannot answer a dry run, which then refuses.
   */
  countPrunable?(request: OutboxPruneRequest & PruneCountRequest, io?: IoContext): Promise<PruneCount>
}

/** An inbox store that can delete processed records. Calls are safe to repeat and to overlap. */
export interface InboxRetentionPort {
  prune(request: InboxPruneRequest, io?: IoContext): Promise<DeliveryPruneResult>
}

export interface ValidatedDeliveryPrune {
  readonly ttlMs: number
  readonly limit: number
}

function validateLimit(limit: number | undefined): number {
  const resolved = limit ?? DEFAULT_DELIVERY_PRUNE_LIMIT
  if (!Number.isSafeInteger(resolved) || resolved < 1 || resolved > MAX_DELIVERY_PRUNE_LIMIT) throw new ConfigurationError(`Delivery prune limit must be an integer from 1 to ${MAX_DELIVERY_PRUNE_LIMIT}`)
  return resolved
}

export function validateOutboxPrune(request: OutboxPruneRequest): ValidatedDeliveryPrune {
  const ttlMs = request.publishedTtlMs
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1) throw new ConfigurationError("Outbox prune publishedTtlMs must be a positive safe integer")
  return Object.freeze({ ttlMs, limit: validateLimit(request.limit) })
}

export function validateInboxPrune(request: InboxPruneRequest): ValidatedDeliveryPrune {
  const ttlMs = request.processedTtlMs
  if (!Number.isSafeInteger(ttlMs) || ttlMs < MIN_INBOX_PROCESSED_TTL_MS) {
    throw new ConfigurationError(`Inbox prune processedTtlMs must be a safe integer of at least ${MIN_INBOX_PROCESSED_TTL_MS} ms, the longest retry delay`)
  }
  return Object.freeze({ ttlMs, limit: validateLimit(request.limit) })
}

/**
 * Deletes rows of the transactional outbox table that an outbox sink writes, once their event is delivered: a row older
 * than `olderThanMs` (by the database clock) is deleted only when the outbox delivery store reports its message as
 * `published`. A row whose delivery record is missing, pending, retrying or dead-lettered is kept, so no undelivered event
 * is lost. Keep this retention shorter than the delivery-record retention: once a published delivery record is pruned,
 * its outbox row can no longer be proven delivered and is kept.
 */
export interface OutboxTablePruneRequest {
  readonly olderThanMs: number
  /** Old rows examined at most by this call, oldest first; defaults to `DEFAULT_DELIVERY_PRUNE_LIMIT`. */
  readonly limit?: number
}

export interface OutboxTablePruneResult {
  /** Rows deleted. */
  readonly deleted: number
  /** Old rows kept because their event is not proven delivered. A growing number means the relay is behind or stuck. */
  readonly undelivered: number
}

/** A store that can delete delivered rows of the transactional outbox table. Calls are safe to repeat and to overlap. */
export interface OutboxTableRetentionPort {
  prune(request: OutboxTablePruneRequest, io?: IoContext): Promise<OutboxTablePruneResult>
  /**
   * Dry run: how many rows `prune` would select now, at most `request.cap`, by the same selection (the same conditions, window and clock)
   * and without locking or changing anything. Optional: a port without it cannot answer a dry run, which then refuses.
   */
  countPrunable?(request: OutboxTablePruneRequest & PruneCountRequest, io?: IoContext): Promise<PruneCount>
}

export function validateOutboxTablePrune(request: OutboxTablePruneRequest): { readonly olderThanMs: number; readonly limit: number } {
  const { olderThanMs } = request
  if (!Number.isSafeInteger(olderThanMs) || olderThanMs < 1) throw new ConfigurationError("Outbox table prune olderThanMs must be a positive safe integer")
  return Object.freeze({ olderThanMs, limit: validateLimit(request.limit) })
}
