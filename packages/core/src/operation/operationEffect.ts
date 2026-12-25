import { ConfigurationError, UntypedEffectError } from "../domain/errors"
import type { RequestContext } from "../domain/requestContext"
import type { ExecutionDeadline } from "./deadline"
import type { OperationServices } from "./operationServices"
import type { PostCommitContext } from "./operationContext"

/**
 * How an effect behaves when the operation's transaction is attempted more than once (see
 * `atomicity.retry`).
 *
 * - `retry-safe`: idempotent by declaration. It runs when it is issued, inside the attempt, so a whole-operation
 *   retry runs it once per attempt that issued it (N attempts, N runs). Its failure fails the attempt.
 * - `commit-only`: must run exactly once, after a successful commit. It is deferred: an attempt that is rolled
 *   back or retried discards the effects it issued, so only the committed attempt's effects run, once each.
 */
export type EffectKind = "retry-safe" | "commit-only"

/** What a retry-safe effect receives. There is no persistence: in-transaction writes belong in `execute`. */
export interface RetrySafeEffectContext {
  readonly operationId: string
  readonly correlationId?: string
  readonly request?: RequestContext
  readonly services: OperationServices
  readonly signal: AbortSignal
  readonly deadline: ExecutionDeadline
}

interface BaseOperationEffect<TKind extends EffectKind, TContext> {
  readonly kind: "framework.operation-effect"
  readonly effectKind: TKind
  /** A non-empty label used in telemetry and failure reports. Never an authority. */
  readonly name: string
  readonly run: (context: TContext) => Promise<void>
}

export type RetrySafeEffect = BaseOperationEffect<"retry-safe", RetrySafeEffectContext>
export type CommitOnlyEffect = BaseOperationEffect<"commit-only", PostCommitContext>
export type OperationEffect = RetrySafeEffect | CommitOnlyEffect

// Only descriptors returned by `retrySafeEffect` / `commitOnlyEffect` are registered, so a structurally identical
// object (literal, spread copy, JSON round trip, cast, or prototype-derived value) is never accepted.
const issuedEffects = new WeakSet<object>()

export const MAX_EFFECT_NAME_LENGTH = 128

function issue<TKind extends EffectKind, TContext>(effectKind: TKind, entry: { name: string; run: (context: TContext) => Promise<void> }): BaseOperationEffect<TKind, TContext> {
  if (typeof entry !== "object" || entry === null) throw new ConfigurationError(`A ${effectKind} effect requires { name, run }.`)
  const { name, run } = entry
  if (typeof name !== "string" || name.length === 0 || name.length > MAX_EFFECT_NAME_LENGTH) {
    throw new ConfigurationError(`A ${effectKind} effect requires a name of 1 to ${MAX_EFFECT_NAME_LENGTH} characters.`)
  }
  if (typeof run !== "function") throw new ConfigurationError(`A ${effectKind} effect requires a run function.`)
  const effect = Object.freeze({ kind: "framework.operation-effect" as const, effectKind, name, run })
  issuedEffects.add(effect)
  return effect
}

/**
 * Issues a frozen `retry-safe` effect: idempotent work that may run again on every transaction attempt
 * (for example cache invalidation keyed by a generation). Register it with `operation.addEffect`.
 */
export function retrySafeEffect(entry: { name: string; run: (context: RetrySafeEffectContext) => Promise<void> }): RetrySafeEffect {
  return issue("retry-safe", entry)
}

/**
 * Issues a frozen `commit-only` effect: work that must run exactly once, after the business commit (for example
 * an external notification). Register it with `operation.addEffect`; it is deferred until commit and discarded when
 * the attempt that issued it is rolled back or retried.
 */
export function commitOnlyEffect(entry: { name: string; run: (context: PostCommitContext) => Promise<void> }): CommitOnlyEffect {
  return issue("commit-only", entry)
}

/** True only for an effect returned by `retrySafeEffect` or `commitOnlyEffect`. */
export function isIssuedOperationEffect(value: unknown): value is OperationEffect {
  return issuedEffects.has(value as object)
}

/** Fails closed with `UntypedEffectError` unless `value` was issued by core. */
export function assertIssuedOperationEffect(value: unknown): asserts value is OperationEffect {
  if (!isIssuedOperationEffect(value)) throw new UntypedEffectError("addEffect requires an effect issued by retrySafeEffect or commitOnlyEffect")
}
