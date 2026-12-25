import type { IoContext } from "../../operation/deadline"
import type { EventEnvelope } from "../eventEnvelope"
import type { ExecutionScopeId } from "../../domain/executionScope"
import type { FencingToken } from "../../domain/fencing"
import type { ListDueDeliveriesArgs } from "./delivery"

export type OutboxDeliveryState = "pending" | "claimed" | "published" | "retry_scheduled" | "dead_lettered"
export interface OutboxDeliveryRecord {
  readonly envelope: EventEnvelope
  readonly scopeId: ExecutionScopeId
  readonly idempotencyKey: string
  readonly state: OutboxDeliveryState
  readonly attempt: number
  readonly claim: null | { readonly token: string; readonly owner: string; readonly claimedAt: string; readonly leaseExpiresAt: string }
  readonly nextAttemptAt?: string
  readonly publishedAt?: string
  readonly lastFailure?: { readonly code: string; readonly occurredAt: string }
}
export interface OutboxDeliveryKey { readonly messageId: string; readonly scopeId: ExecutionScopeId }
export interface OutboxStore {
  append(record: OutboxDeliveryRecord, io?: IoContext): Promise<OutboxDeliveryRecord>
  get(key: OutboxDeliveryKey, io?: IoContext): Promise<OutboxDeliveryRecord | null>
  /**
   * Optional batch form of `get`: the record for each key, in key order (`null` where there is none), in one read. It must
   * agree with `get` for every key. Outbox table retention uses it to check a page of old rows in one round trip.
   */
  getMany?(keys: readonly OutboxDeliveryKey[], io?: IoContext): Promise<readonly (OutboxDeliveryRecord | null)[]>
  /**
   * Runs claimOutboxDelivery atomically. Stores MUST forward `maxAttempts`;
   * the claim then dead-letters (and returns) a record whose attempts are
   * exhausted instead of claiming it.
   */
  claim(key: OutboxDeliveryKey, owner: string, leaseMs: number, maxAttempts?: number, io?: IoContext): Promise<OutboxDeliveryRecord | null>
  /**
   * Optional. The `pending` and `retry_scheduled` deliveries due at `now`, oldest due first, at most `limit`: a relay's
   * discovery read, served by the due index (docs/spec/events/outbox-inbox.md). It claims nothing; claim each with `claim`.
   * A store without it keeps compiling; a relay then enumerates through the admin `list`.
   */
  listDue?(args: ListDueDeliveriesArgs, io?: IoContext): Promise<readonly OutboxDeliveryRecord[]>
  /** Throws `FencedOutError` unless `fence` is the live, unexpired claim of exactly this delivery (`outboxClaimFence`). */
  markPublished(key: OutboxDeliveryKey, fence: FencingToken, io?: IoContext): Promise<OutboxDeliveryRecord>
  recordFailure(key: OutboxDeliveryKey, fence: FencingToken, code: string, delayMs: number, maxAttempts: number, io?: IoContext): Promise<OutboxDeliveryRecord>
  /**
   * Optional. Runs releaseOutboxClaim atomically: the claim is handed back with its attempt, at shutdown. Throws
   * `FencedOutError` like `markPublished`. Without it a relay's claim lapses with its lease and the attempt stays counted.
   */
  release?(key: OutboxDeliveryKey, fence: FencingToken, io?: IoContext): Promise<OutboxDeliveryRecord>
}
/**
 * `signal` is the delivery runner's own work signal (its publish timeout and shutdown); `io` is the caller's signal and
 * deadline. A publisher honours both: the I/O must stop when either aborts.
 */
export interface EventPublisher { publish(envelope: EventEnvelope, signal?: AbortSignal, io?: IoContext): Promise<void> }
