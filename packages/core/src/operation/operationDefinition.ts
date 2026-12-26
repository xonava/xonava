import type { AuthorizationOperationContext, PreparationOperationContext, ReadOperationContext, ReadExecutionContext, MutationOperationContext, PostCommitContext } from "./operationContext"
import type { AfterCommitHook, OperationHooks } from "./hooks"
import type { RuntimeCapability } from "../bootstrap/runtimeCapabilities"
import type { TransactionOptions } from "../persistence/provider"
import type { TransactionRetryConfig } from "./transactionRetry"
import type { AuditFieldClassifications, AuditValueLimits } from "../events/durability/audit"
import type { AuditReasonConfig } from "../events/durability/auditReason"
import type { OperationDataAccessDeclaration } from "./operationResources"
import type { AuthorizedExecutionPlan } from "../security/authorizedExecutionPlan"
import type { OperationApprovalConfig } from "./approvalDefinition"

export type MaybePromise<T> = T | Promise<T>

export type StandardAtomicityMode = "none" | "preferred" | "required"

export type OperationKind = "read" | "mutation"

/**
 * How far a read operation may be reached. Every read declares one (0.5.0); a mutation never does, because a mutation
 * always requires authorization.
 *
 * - `"protected"`: the normal case. An authorizer is required, and the operation may be bound to an authenticated route.
 * - `"public"`: the read is deliberately open. An authorizer is optional (when present it still runs, for example to
 *   produce masking plans); without one the read runs unauthorized. Only a `public` read may be bound to a public route.
 * - `"internal"`: server code and nested operations only. It may never be bound to an HTTP route. An authorizer is optional.
 */
export type ReadOperationExposure = "internal" | "protected" | "public"

/**
 * How a transport obtains the idempotency key of a mutation. Every mutation declares one (0.6.0); a read never does.
 *
 * - `"required"`: the transport must supply a client key (HTTP: the `Idempotency-Key` header). A write without one is refused.
 * - `"derived"`: the key is `key(input)`, a deterministic function of the validated operation input. A transport refuses a
 *   client-supplied key, because the client does not control it. The derived key then follows the same scope, fingerprint and
 *   store path as a client key. `key` must return a non-empty string within the key length limit (255).
 * - `"forbidden"`: the operation is not idempotent by key. A transport refuses a supplied key and acquires no receipt.
 *
 * The policy governs how a TRANSPORT obtains the key. An operation invoked outside a transport (nested, or from a job) is not
 * subject to it.
 */
export type OperationIdempotencyPolicy<TInput = unknown> =
  | { readonly mode: "required" }
  | { readonly mode: "derived"; readonly key: (input: TInput) => string }
  | { readonly mode: "forbidden" }

/**
 * Runs the operation in an interactive transaction without retrying it. To replay the whole attempt on a classified
 * pre-commit failure, declare `atomicity.retry` (`TransactionRetryConfig`) instead.
 */
export interface TransactionExecution {
  kind: "transaction"
}

export type OperationExecution = TransactionExecution

export interface StandardAtomicity {
  kind: "standard"
  mode: StandardAtomicityMode
  transactionOptions?: TransactionOptions
  /**
   * Whole-operation retry on classified pre-commit failures (deadlock,
   * serialization failure, lock timeout). Requires `mode: "required"` and a
   * provider with interactive transactions; the whole attempt is replayed.
   */
  retry?: TransactionRetryConfig
  /**
   * Opt in to savepoints: the mutation may call `operation.savepoint(...)` to run a step whose failure drops only that step.
   * Requires `mode: "required"` and a persistence provider that declares `execution["transaction.savepoint"]` as proven (PostgreSQL
   * and MySQL; D1 refuses it before any I/O). Mutations only. Cannot be combined with an atomic-batch fallback.
   */
  savepoints?: boolean
}

export interface AtomicBatchAtomicity {
  kind: "atomic-batch"
}

export type OperationAtomicity = StandardAtomicity | AtomicBatchAtomicity

export interface AuthorizationDecision {
  allowed: boolean
  reason?: string
  /** A framework-created plan activates mandatory predicate, field, obligation and fact enforcement. */
  plan?: AuthorizedExecutionPlan
}

export interface OperationAuthorizationPort<TInput = unknown> {
  authorize(args: { operation: AuthorizationOperationContext; input: TInput }): Promise<AuthorizationDecision>
}

/** The delivery guarantee requested for an operation audit record. */
export type AuditGuarantee = "atomic" | "durable" | "best-effort"
export type AuditLinkMode = "deferred" | "transaction"

export interface OperationAuditConfig<TInput, TResult> extends AuditReasonConfig<TInput> {
  action: string
  resourceType: string
  required?: boolean
  auditGuarantee?: AuditGuarantee
  fallbackAuditGuarantee?: "best-effort"
  /**
   * When the sealed record joins the tamper-evident chain. `"deferred"` (default): the chainer links it later. `"transaction"`: it is
   * linked in the same transaction or batch as the write, which needs `auditGuarantee: "atomic"` and a sink that seals and links.
   * One chain then serialises its writers (docs/spec/audit-chain.md).
   */
  link?: AuditLinkMode
  resolveResourceId: (args: { input: TInput; result: TResult }) => string
  extractOldValue?: (args: { input: TInput }) => Record<string, unknown> | null
  extractNewValue?: (args: { input: TInput; result: TResult }) => Record<string, unknown> | null
  fieldClassification?: AuditFieldClassifications
  /** How much of a before/after value one record keeps (default 10 000 nodes, depth 64); the rest is `"[truncated]"`. */
  valueLimits?: AuditValueLimits
}

export interface BaseOperationDefinition<TInput, TResult, TBeforeOperation = PreparationOperationContext> extends OperationHooks<TInput, TResult, TBeforeOperation> {
  key: string
  kind: OperationKind
  atomicity?: OperationAtomicity
  execution?: OperationExecution
  authorization?: OperationAuthorizationPort<TInput>
  securitySensitive?: boolean
  requiredRuntimeCapabilities?: readonly RuntimeCapability[]
  audit?: OperationAuditConfig<TInput, TResult>
  outbox?: { required: boolean }
  /** Explicit logical datasource and resource authority requested by this operation. */
  dataAccess?: OperationDataAccessDeclaration
  /**
   * The operation runs only by applying an approved proposal (`@xonava/core/approval`); running it directly is refused.
   * Mutations only.
   */
  approval?: OperationApprovalConfig<TInput>
}

export interface StandardReadOperationDefinition<TInput, TResult> extends BaseOperationDefinition<TInput, TResult, PreparationOperationContext> {
  kind: "read"
  /** Required: the declared reach of this read. See `ReadOperationExposure`. */
  exposure: ReadOperationExposure
  /** A read is not idempotent by key and never declares an idempotency policy. */
  idempotency?: never
  atomicity?: StandardAtomicity
  execute: (args: { operation: ReadExecutionContext; input: TInput }) => MaybePromise<TResult>
}

export interface StandardMutationOperationDefinition<TInput, TResult> extends Omit<BaseOperationDefinition<TInput, TResult, PreparationOperationContext>, "execution"> {
  kind: "mutation"
  /** Mutations never declare an exposure: they always require authorization. */
  exposure?: never
  /** Required: how a transport obtains the idempotency key. See `OperationIdempotencyPolicy`. */
  idempotency: OperationIdempotencyPolicy<TInput>
  atomicity: StandardAtomicity & { mode: "required" }
  execution?: TransactionExecution
  authorization: OperationAuthorizationPort<TInput>
  execute: (args: { operation: MutationOperationContext; input: TInput }) => MaybePromise<TResult>
  /** Optional adapter-native fallback when interactive transactions are unavailable. */
  atomicBatch?: {
    /**
     * `"semantic"`: the fallback's `prepare()` returns `AtomicBatchCommand` values, exactly as for
     * `AtomicBatchOperationDefinition.commands`. The authorization plan constrains them, so the fallback runs
     * under strict mutation authority on any provider with `capabilities.semanticAtomicBatch`. Without it the
     * fallback is opaque and strict mode refuses it.
     */
    commands?: "semantic"
    prepare: (args: {
      operation: AtomicBatchPreparationContext<unknown>
      input: TInput
    }) => MaybePromise<PreparedAtomicBatch<unknown, TResult>>
  }
}

export type StandardOperationDefinition<TInput, TResult> =
  | StandardReadOperationDefinition<TInput, TResult>
  | StandardMutationOperationDefinition<TInput, TResult>

export interface PreparedAtomicBatch<TCommand, TResult> {
  commands: readonly TCommand[]
  /** The domain result represented by the prepared commands. */
  result: TResult
  /** Verifies raw command results after the provider has committed the batch. */
  verify?: (args: { result: TResult; commandResults: readonly unknown[] }) => MaybePromise<void>
}

export type AtomicBatchPreparation<TCommand, TResult> = PreparedAtomicBatch<TCommand, TResult>

export interface AtomicBatchPreparationContext<TCommand = unknown> {
  readonly operationId: string
  readonly correlationId?: string
  readonly request?: ReadOperationContext["request"]
  readonly services: ReadOperationContext["services"]
  readonly signal: AbortSignal
  readonly deadline: ReadOperationContext["deadline"]
  addCommand(command: TCommand): void
  addOutboxRecord: (record: import("../events/durability/outbox").ClassifiedNewOutboxRecord) => void
  addDurableEffect: MutationOperationContext["addDurableEffect"]
  addBestEffortEffect: (name: string, execute: (operation?: PostCommitContext) => Promise<void>) => void
  addEffect: MutationOperationContext["addEffect"]
  /** Captures deferred-work authority from this operation's request (see `MutationOperationContext.captureExecutionAuthority`). */
  captureExecutionAuthority: MutationOperationContext["captureExecutionAuthority"]
}

export interface AtomicBatchOperationDefinition<TInput, TResult, TCommand = unknown>
  extends Omit<BaseOperationDefinition<TInput, TResult, PreparationOperationContext>, "afterCommit" | "kind" | "authorization"> {
  kind: "mutation"
  /** Mutations never declare an exposure: they always require authorization. */
  exposure?: never
  /** Required: how a transport obtains the idempotency key. See `OperationIdempotencyPolicy`. */
  idempotency: OperationIdempotencyPolicy<TInput>
  authorization: OperationAuthorizationPort<TInput>
  atomicity: AtomicBatchAtomicity
  /**
   * `"semantic"`: `prepare()` returns `AtomicBatchCommand` values (build them with `insertCommand`, `updateCommand`,
   * `deleteCommand` and the other constructors from `@xonava/core/persistence`). Core validates them and constrains
   * them with the authorization plan (writable fields, required row predicate added to every update and delete
   * condition) before the provider's `executeSemanticAtomicBatch` sees them, so a restricted or unrestricted
   * mutation plan is accepted. Requires a provider with
   * `capabilities.semanticAtomicBatch`. Omit it for the opaque, adapter-bound command style, which strict
   * mutation authority (the default) refuses; it runs only with `requireMutationPlan: false`.
   */
  commands?: "semantic"
  afterCommit?: AfterCommitHook<TInput, TResult> | AfterCommitHook<TInput, TResult>[]
  prepare: (args: { operation: AtomicBatchPreparationContext<TCommand>; input: TInput }) => MaybePromise<PreparedAtomicBatch<TCommand, TResult>>
}

/** An atomic-batch mutation whose commands are the closed semantic union that an authorization plan can constrain. */
export type SemanticAtomicBatchOperationDefinition<TInput, TResult> =
  Omit<AtomicBatchOperationDefinition<TInput, TResult, import("../persistence/atomicBatchCommands").AtomicBatchCommand>, "commands"> & {
    commands: "semantic"
  }

export type OperationDefinition<TInput, TResult, TCommand = unknown> =
  | StandardOperationDefinition<TInput, TResult>
  | AtomicBatchOperationDefinition<TInput, TResult, TCommand>
