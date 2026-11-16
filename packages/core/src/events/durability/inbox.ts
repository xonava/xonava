import type { DurableAuthorityProvenanceV1, ExecutionScopeId } from "../../domain"
import type { DurableExecutionAuthorityV1 } from "../../security/durableExecutionAuthority"
import type { ReplayGrant } from "./replayGrant"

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
  /** Core-issued grant from `issueReplayGrant(plan, key)`; verified by the store. Preferred. */
  readonly grant?: ReplayGrant
  /**
   * @deprecated Any caller can pass this boolean. Use `grant` instead. Still
   * accepted when no grant is given; removed in 0.5.0. With neither, replay fails closed.
   */
  readonly authorized?: true
  readonly validateReplayEligibility: () => void
}
export interface InboxPort {
  observe(record: InboxRecord): Promise<InboxRecord>
  get(key: InboxKey): Promise<InboxRecord | null>
  /**
   * Runs claimInboxRecord atomically. Stores MUST forward `maxAttempts`; the
   * claim then dead-letters (and returns) a record whose attempts are
   * exhausted instead of claiming it.
   */
  claim(key: InboxKey, owner: string, leaseMs: number, maxAttempts?: number): Promise<InboxRecord | null>
  renew(key: InboxKey, token: string, leaseMs: number): Promise<InboxRecord>
  acknowledge<T>(key: InboxKey, token: string, localMutation: (transaction?: unknown) => Promise<T>): Promise<{ record: InboxRecord; result: T }>
  scheduleRetry(key: InboxKey, token: string, failureCode: string, delayMs: number, maxAttempts: number): Promise<InboxRecord>
  deadLetter(key: InboxKey, token: string, failureCode: string): Promise<InboxRecord>
  replay(key: InboxKey, request: InboxReplayRequest): Promise<InboxRecord>
}
