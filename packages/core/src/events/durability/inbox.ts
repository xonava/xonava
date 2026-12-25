import type { IoContext } from "../../operation/deadline"
import type { DurableAuthorityProvenanceV1 } from "../../domain/authority"
import type { ExecutionScopeId } from "../../domain/executionScope"
import type { DurableExecutionAuthorityV1 } from "../../security/durableExecutionAuthority"
import type { FencingToken } from "../../domain/fencing"
import type { ReplayGrant } from "./replayGrant"
import type { ListDueDeliveriesArgs } from "./delivery"

export type InboxState = "pending" | "claimed" | "retry_scheduled" | "processed" | "dead_lettered"
export interface InboxClaim { readonly token: string; readonly owner: string; readonly claimedAt: string; readonly leaseExpiresAt: string }
export interface InboxFailure { readonly code: string; readonly retryable: boolean; readonly occurredAt: string }
/** Who asked for the replay that produced a generation, and why. Kept in history so a later replay does not erase it. */
export interface InboxReplayAttribution { readonly requestedAt: string; readonly requestedBy: DurableAuthorityProvenanceV1; readonly reason: string }
export interface InboxHistoryEntry {
  readonly generation: number
  readonly terminalState: "processed" | "dead_lettered"
  readonly at: string
  readonly failure?: InboxFailure
  /** Present when this generation was an operator replay. */
  readonly replay?: InboxReplayAttribution
}
export interface InboxRecord {
  readonly messageId: string
  readonly consumerKey: string
  readonly consumerDefinitionVersion: number
  readonly scopeId: ExecutionScopeId
  readonly state: InboxState
  readonly attempt: number
  readonly replayGeneration: number
  readonly claim: InboxClaim | null
  readonly nextAttemptAt?: string
  readonly firstObservedAt: string
  readonly lastObservedAt: string
  readonly processedAt?: string
  readonly deadLetteredAt?: string
  readonly lastFailure?: InboxFailure
  readonly eventFormatVersion: number
  readonly eventPayloadVersion: number
  readonly originalProvenance: DurableAuthorityProvenanceV1
  readonly replay: { readonly kind: "original-delivery" } | { readonly kind: "replayed"; readonly replayGeneration: number; readonly requestedAt: string; readonly requestedBy: DurableAuthorityProvenanceV1; readonly reason: string; readonly authority?: DurableExecutionAuthorityV1 }
  readonly history: readonly InboxHistoryEntry[]
}
export interface InboxKey { readonly consumerKey: string; readonly messageId: string; readonly scopeId: ExecutionScopeId }
export interface InboxReplayRequest {
  readonly requestedBy: DurableAuthorityProvenanceV1
  readonly reason: string
  /**
   * The authority the replay runs under, captured from the replaying operation (`MutationOperationContext.captureExecutionAuthority`)
   * with causation `{ kind: "replay", consumerKey, messageId }`. Only an authority issued by core is accepted; it must be for the
   * record's scope and its provenance must be `requestedBy`. It is recorded on the replayed record.
   */
  readonly authority?: DurableExecutionAuthorityV1
  /**
   * Core-issued grant from `issueReplayGrant(plan, key)`, verified by the store. Required: a replay without a grant
   * issued for its inbox record is refused.
   */
  readonly grant: ReplayGrant
  readonly validateReplayEligibility: () => void
}
export interface InboxPort {
  observe(record: InboxRecord, io?: IoContext): Promise<InboxRecord>
  get(key: InboxKey, io?: IoContext): Promise<InboxRecord | null>
  /**
   * Runs claimInboxRecord atomically. Stores MUST forward `maxAttempts`; the
   * claim then dead-letters (and returns) a record whose attempts are
   * exhausted instead of claiming it.
   */
  claim(key: InboxKey, owner: string, leaseMs: number, maxAttempts?: number, io?: IoContext): Promise<InboxRecord | null>
  /** Optional. The `pending` and `retry_scheduled` records due at `now`, oldest due first, at most `limit`; claims nothing (see `OutboxStore.listDue`). */
  listDue?(args: ListDueDeliveriesArgs, io?: IoContext): Promise<readonly InboxRecord[]>
  /** Every method below that takes `fence` throws `FencedOutError` unless it is the live, unexpired claim of exactly this record (`inboxClaimFence`). */
  renew(key: InboxKey, fence: FencingToken, leaseMs: number, io?: IoContext): Promise<InboxRecord>
  acknowledge<T>(key: InboxKey, fence: FencingToken, localMutation: (transaction?: unknown) => Promise<T>, io?: IoContext): Promise<{ record: InboxRecord; result: T }>
  scheduleRetry(key: InboxKey, fence: FencingToken, failureCode: string, delayMs: number, maxAttempts: number, io?: IoContext): Promise<InboxRecord>
  deadLetter(key: InboxKey, fence: FencingToken, failureCode: string, io?: IoContext): Promise<InboxRecord>
  /**
   * Optional. Runs releaseInboxClaim atomically: the claim is handed back with its attempt, at shutdown. Without it a
   * consumer's claim lapses with its lease and the attempt stays counted.
   */
  release?(key: InboxKey, fence: FencingToken, io?: IoContext): Promise<InboxRecord>
  replay(key: InboxKey, request: InboxReplayRequest, io?: IoContext): Promise<InboxRecord>
}
