import type { ClassifiedNewOutboxRecord, OutboxRecord } from "../events/durability/outbox"
import type { PersistenceProvider } from "../persistence/provider"
import type { RuntimeCapability } from "../bootstrap/runtimeCapabilities"
import type { RequestContext } from "../domain/requestContext"
import type { OperationServices } from "./operationServices"
import type { PostCommitContext } from "./operationContext"
import type { OperationEffectCollector } from "./operationEffectCollector"
import type { ExecutionBudget } from "./executionBudget"
import type { ExecutionDeadline } from "./deadline"
import type { CommitOnlyEffect, OperationEffect } from "./operationEffect"
import type { SpanHandle } from "../telemetry/tracing"

export interface OperationEnvironment<TPersistence extends PersistenceProvider = PersistenceProvider> {
  readonly persistence: TPersistence
  readonly runtimeCapabilities: import("../bootstrap/runtimeCapabilities").RuntimeCapabilities
  readonly request?: RequestContext
  readonly services: OperationServices
  /** The span or context every operation run of this environment is a child of (see `CreateOperationContextArgs.traceParent`). */
  readonly traceParent?: import("../telemetry/tracing").SpanHandle | import("../telemetry/tracing").TraceContext
  readonly signal?: AbortSignal
  readonly deadline?: ExecutionDeadline
  readonly executionBudget?: ExecutionBudget
  readonly nestingDepth?: number
  /** Internal: the approval service's permission to run one operation that declares `approval`; not issuable by applications. */
  readonly applyGrant?: import("./applyGrant").ApplyGrant
  readonly auditSink?: import("../events/durability/audit").AuditSink
  readonly auditSanitizer?: (value: unknown) => unknown
  readonly enforceAbac?: import("../security/abac").AbacWriteEnforcer
  readonly authorizationFactRevalidator?: import("../security/authorizationFacts").AuthorizationFactRevalidator
  readonly auditSinkFactory?: import("../events/durability/audit").AuditSinkFactory
  readonly outboxSinkFactory?: import("../events/durability/outbox").OutboxSinkFactory
  /**
   * Called for every best-effort post-commit failure (afterCommit hooks,
   * onBusinessResult, best-effort effects). Use it for alerting: the operation
   * has committed and returns normally. Errors thrown here are ignored.
   */
  /** Secret for keyed `hash` masking of authorized results (>= 16 bytes). */
  readonly maskingKey?: Uint8Array
  /**
   * Strict mutation authority, resolved to a concrete boolean when the run context is built: an allowed
   * mutation without an authorization plan fails closed. Only an explicit `false` on the environment opts out.
   */
  readonly requireMutationPlan: boolean
  /**
   * Strict effect typing, resolved to a concrete boolean when the run context is built: an untyped
   * `addBestEffortEffect` fails closed with `UntypedEffectError`; only effects issued by `retrySafeEffect` and
   * `commitOnlyEffect` (registered with `addEffect`) are accepted. On by default since 0.7.0: only an explicit
   * `false` on the environment opts out.
   */
  readonly strictEffectTyping: boolean
  /** Internal: this run's `xonava.operation` span (absent when untraced); parent of its transaction, authorization and outbox spans. */
  readonly traceSpan?: SpanHandle
  /** Runs the operation inside a labelled scope, for an observer such as the query monitor. */
  readonly runWithin?: import("../execution/runWithin").RunWithin
  readonly onCommittedEffectFailure?: import("./committedEffectFailure").CommittedEffectFailureHandler
}

export interface OperationRunContext<TPersistence extends PersistenceProvider = PersistenceProvider> extends OperationEnvironment<TPersistence> {
  readonly operationId: string
  readonly correlationId?: string
  requireRuntimeCapability(capability: RuntimeCapability): void
  addOutboxRecord(record: ClassifiedNewOutboxRecord): void
  /**
   * Registers a DURABLE post-commit obligation: the outbox record is committed
   * atomically with the mutation, so a correctness-critical effect survives a
   * crash and is processed by a durable consumer with its own idempotency.
   * Unlike best-effort effects, this work is never lost.
   */
  addDurableEffect(entry: { name: string; outbox: ClassifiedNewOutboxRecord }): void
  /**
   * Untyped post-commit effect: behaves as a `commit-only` effect. Refused with `UntypedEffectError` under
   * `strictEffectTyping`; prefer `addEffect(commitOnlyEffect(...))`.
   */
  addBestEffortEffect(name: string, execute: (operation?: PostCommitContext) => Promise<void>): void
  /**
   * Registers an effect issued by `retrySafeEffect` (runs now, inside this attempt) or `commitOnlyEffect` (deferred to
   * commit, discarded if the attempt is rolled back or retried). Rejects with `UntypedEffectError` for anything else and
   * with `EffectNotDeferrableError` for a commit-only effect that cannot be deferred. Await it.
   */
  addEffect(effect: OperationEffect): Promise<void>
  withPersistence(persistence: TPersistence): OperationRunContext<TPersistence>
}

export interface InternalOperationRunContext<TPersistence extends PersistenceProvider = PersistenceProvider> extends OperationRunContext<TPersistence> {
  readonly signal: AbortSignal
  readonly deadline: ExecutionDeadline
  readonly executionBudget: ExecutionBudget
  readonly nestingDepth: number
  readonly effects: OperationEffectCollector
  readonly isDisposed: boolean
  readonly outboxRecords: OutboxRecord[]
  readonly bestEffortEffects: import("./operationEffectCollector").BestEffortEffectEntry[]
  readonly commitMarkers: import("./operationEffectCollector").CommitMarkerEntry[]
  readonly effectFailures: Array<{ phase: string; effectName: string; error: unknown }>
  /** Core-internal commit-only registration (audit): bypasses `strictEffectTyping` because core issued the effect. */
  addCoreEffect(effect: CommitOnlyEffect): void
  takePreCommitEffects(): ReturnType<OperationEffectCollector["takePreCommitEffects"]>
  takeDeferredEffects(): ReturnType<OperationEffectCollector["takeDeferredEffects"]>
  dispose(): void
  withPersistence(persistence: TPersistence): InternalOperationRunContext<TPersistence>
  /**
   * The run as seen from inside a savepoint: the same effect collector, identity, signal and deadline, on the savepoint's
   * persistence, one level deeper in `nestingDepth` so that savepoints and nested operations share the `maxNestingDepth`
   * budget. Refused with a `ConfigurationError` when that budget is spent.
   */
  withSavepoint(persistence: TPersistence): InternalOperationRunContext<TPersistence>
}

export type SideEffectEntry = {
  name: string
  execute: (operation?: OperationRunContext) => Promise<void>
}
