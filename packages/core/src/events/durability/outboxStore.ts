import type { IoContext } from "../../operation/deadline"
import type { EventEnvelope } from "../eventEnvelope"
import type { ExecutionScopeId } from "../../domain"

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
   * Runs claimOutboxDelivery atomically. Stores MUST forward `maxAttempts`;
   * the claim then dead-letters (and returns) a record whose attempts are
   * exhausted instead of claiming it.
   */
  claim(key: OutboxDeliveryKey, owner: string, leaseMs: number, maxAttempts?: number, io?: IoContext): Promise<OutboxDeliveryRecord | null>
  markPublished(key: OutboxDeliveryKey, token: string, io?: IoContext): Promise<OutboxDeliveryRecord>
  recordFailure(key: OutboxDeliveryKey, token: string, code: string, delayMs: number, maxAttempts: number, io?: IoContext): Promise<OutboxDeliveryRecord>
}
/**
 * `signal` is the delivery runner's own work signal (its publish timeout and shutdown); `io` is the caller's signal and
 * deadline. A publisher honours both: the I/O must stop when either aborts.
 */
export interface EventPublisher { publish(envelope: EventEnvelope, signal?: AbortSignal, io?: IoContext): Promise<void> }
