import { METRIC_LABELS, METRIC_NAMES, recordMetric, startTimer } from "../telemetry/metrics"
import { createOperationRunContext, type OperationEnvironment, type PostCommitContext } from "./operationContext"
import { OperationCommittedEffectError, runAtomicBatchOperation } from "./atomicBatchOperationPipeline"
import { runStandardOperation } from "./standardOperationPipeline"
import type { NestedInvokeFactory, NestedOperationScope } from "./nestedOperationScope"
import type { AtomicBatchOperationDefinition, OperationDefinition } from "./operationDefinition"
import type { InternalOperationRunContext } from "./operationRunContext"
import { validateOperationDefinition } from "./validateOperationDefinition"
import { emitTelemetry, explicitlySafeTelemetryAttributes } from "../telemetry/telemetry"
import { SPAN_ATTRIBUTES, SPAN_NAMES, endSpanError, endSpanOk, startSpan } from "../telemetry/tracing"
import { ConfigurationError, FrameworkCoreError } from "../domain/errors"
import { assertExecutionActive } from "./deadline"
import { consumeApplyGrant, type ApplyGrant } from "./applyGrant"
import { canonicalJsonString } from "../serialization/canonicalJson"
import { sha256Hex } from "../serialization/sha256"

export type { OperationDefinition, StandardAtomicity, StandardAtomicityMode, AtomicBatchAtomicity, OperationAtomicity, OperationKind, StandardOperationDefinition, StandardReadOperationDefinition, StandardMutationOperationDefinition, AtomicBatchOperationDefinition, OperationAuditConfig, OperationAuthorizationPort } from "./operationDefinition"
export type { AuditGuarantee } from "./operationDefinition"

export interface OperationWarning {
  readonly message: string
  readonly phase?: string
  readonly effectName?: string
}

export interface OperationOutcome<TResult> {
  readonly result: TResult
  readonly operationId: string
  readonly correlationId?: string
  readonly committed: boolean
  readonly warnings: readonly OperationWarning[]
  readonly postCommitEffectFailures?: readonly OperationWarning[]
}

export async function runOperation<TInput, TResult, TCommand = unknown>(args: {
  operation: OperationEnvironment
  definition: OperationDefinition<TInput, TResult, TCommand>
  input: TInput
  onBusinessResult?: (result: TResult, operation: PostCommitContext) => Promise<void>
}): Promise<TResult> {
  const execution = await executeValidatedOperation<TInput, TResult, TCommand>({ ...args, definition: validateOperationDefinition(args.definition) })
  return execution.result
}

export async function runOperationDetailed<TInput, TResult, TCommand = unknown>(args: {
  operation: OperationEnvironment
  definition: OperationDefinition<TInput, TResult, TCommand>
  input: TInput
  onBusinessResult?: (result: TResult, operation: PostCommitContext) => Promise<void>
}): Promise<OperationOutcome<TResult>> {
  try {
    const result = await executeValidatedOperation<TInput, TResult, TCommand>({ ...args, definition: validateOperationDefinition(args.definition) })
    const operationId = result.operation.operationId
    const failures = result.operation.request?.metadata?._effectFailures
    const metadataFailures = Array.isArray(failures) ? failures : []
    const postCommitEffectFailures = [...metadataFailures, ...result.operation.effectFailures]
      .map((failure) => {
        const entry = failure as Record<string, unknown>
        return {
          // eslint-disable-next-line @typescript-eslint/no-base-to-string -- intentional fallback to string coercion
          message: String(entry.error ?? "Post-commit effect failed"),
          ...(typeof entry.phase === "string" ? { phase: entry.phase } : {}),
          ...(typeof entry.effectName === "string" ? { effectName: entry.effectName } : {}),
        }
      })
    const outcome = result.operation.correlationId === undefined
      ? { result: result.result, operationId, committed: result.committed, warnings: [] as OperationWarning[] }
      : { result: result.result, operationId, correlationId: result.operation.correlationId, committed: result.committed, warnings: [] as OperationWarning[] }
    return postCommitEffectFailures.length ? { ...outcome, postCommitEffectFailures } : outcome
  } catch (error) {
    if (error instanceof OperationCommittedEffectError) {
      const postCommitEffectFailures: OperationWarning[] = error.failures.map((failure) => ({
         
        message: String(failure instanceof Error ? failure.message : failure),
      }))
      const outcome = error.correlationId === undefined
        ? { result: error.result as TResult, operationId: error.operationId ?? "", committed: true, warnings: [] as OperationWarning[] }
        : { result: error.result as TResult, operationId: error.operationId ?? "", correlationId: error.correlationId, committed: true, warnings: [] as OperationWarning[] }
      return { ...outcome, postCommitEffectFailures }
    }
    throw error
  }
}

/**
 * Runs an operation composed explicitly through `createOperationInvoker`. Like
 * a nested invocation it is not the operation a request's route is bound to,
 * so the route binding is not checked; the operation still authorizes itself.
 * Internal: deliberately not exported from the package entry point.
 */
export async function runComposedOperation<TInput, TResult, TCommand = unknown>(args: {
  operation: OperationEnvironment
  definition: OperationDefinition<TInput, TResult, TCommand>
  input: TInput
}): Promise<TResult> {
  const execution = await executeValidatedOperation<TInput, TResult, TCommand>({ ...args, definition: validateOperationDefinition(args.definition), composed: true })
  return execution.result
}

interface ValidatedOperationArgs<TInput, TResult, TCommand> {
  operation: OperationEnvironment
  definition: OperationDefinition<TInput, TResult, TCommand>
  input: TInput
  onBusinessResult?: (result: TResult, operation: PostCommitContext) => Promise<void>
  nested?: { readonly parent: InternalOperationRunContext; readonly joinTransaction: boolean; readonly scope: NestedOperationScope }
  /** Explicit composition (createOperationInvoker): not bound to the request's route. */
  composed?: boolean
}

function executeValidatedOperation<TInput, TResult, TCommand>(args: ValidatedOperationArgs<TInput, TResult, TCommand>): Promise<{ result: TResult; operation: InternalOperationRunContext; committed: boolean }> {
  const within = args.operation.runWithin
  return within === undefined ? executeInScope(args) : within({ kind: "operation", key: String(args.definition.key) }, () => executeInScope(args))
}

async function executeInScope<TInput, TResult, TCommand>(args: ValidatedOperationArgs<TInput, TResult, TCommand>): Promise<{ result: TResult; operation: InternalOperationRunContext; committed: boolean }> {
  const committed = true
  const parent = args.nested?.parent
  // One span per run; a nested run is a child of its parent's span. Tracing is observational: startSpan never throws.
  const span = startSpan(args.operation.services.tracing, SPAN_NAMES.operation, {
    kind: "internal",
    ...(parent?.traceSpan !== undefined ? { parent: parent.traceSpan } : args.operation.traceParent !== undefined ? { parent: args.operation.traceParent } : {}),
    attributes: {
      [SPAN_ATTRIBUTES.operationKey]: String(args.definition.key),
      [SPAN_ATTRIBUTES.operationKind]: args.definition.kind ?? "read",
      ...(typeof args.operation.persistence.dialect === "string" ? { [SPAN_ATTRIBUTES.dialect]: args.operation.persistence.dialect } : {}),
    },
  })
  const operation = createOperationRunContext(args.operation, {
    traceSpan: span,
    ...(parent?.correlationId !== undefined ? { correlationId: parent.correlationId } : {}),
    // Post-commit failures of a child are failures of the whole operation.
    ...(parent !== undefined ? { effectFailures: parent.effectFailures } : {}),
  })
  const joinedParent = args.nested?.joinTransaction === true ? parent : undefined
  const notRouteBound = parent !== undefined || args.composed === true
  const startedAt = safeNow(operation)
  let joinedPendingParent = false
  const metrics = args.operation.services.metrics
  const elapsed = metrics === undefined ? undefined : startTimer()
  const measure = (outcome: "ok" | "error") => {
    if (elapsed !== undefined) recordMetric(metrics, METRIC_NAMES.operationDuration, elapsed(), { [METRIC_LABELS.operationKey]: String(args.definition.key), [METRIC_LABELS.outcome]: outcome })
  }
  try {
    const grant = admitApproval(args.definition, args.operation, args.input)
    if (joinedParent && isAtomicBatchDefinition(args.definition)) throw new ConfigurationError(`Atomic-batch operation ${args.definition.key} refused: it cannot join another operation's transaction, because a batch commits on its own. Fix: invoke it from outside a transaction, or declare standard atomicity.`)
    const result = isAtomicBatchDefinition(args.definition)
      ? await runAtomicBatchOperation({ operation, definition: args.definition, input: args.input, ...(grant ? { grant } : {}), ...(notRouteBound ? { nested: true } : {}), ...(args.onBusinessResult ? { onBusinessResult: args.onBusinessResult } : {}) })
      : await runStandardOperation({ operation, definition: args.definition, input: args.input, createNestedInvoke, ...(grant ? { grant } : {}), ...(notRouteBound ? { nested: true } : {}), ...(joinedParent && args.nested ? { joinedParent, joinedScope: args.nested.scope.assertOpen } : {}), ...(args.onBusinessResult ? { onBusinessResult: args.onBusinessResult } : {}) })
    joinedPendingParent = joinedParent !== undefined
    emitCompleted(operation, args.definition, startedAt, operation.effectFailures.length > 0 ? "committed_with_effect_failures" : "success")
    endSpanOk(span)
    measure("ok")
    return { result, operation, committed }
  } catch (error) {
    emitCompleted(operation, args.definition, startedAt, error instanceof OperationCommittedEffectError ? "committed_with_effect_failures" : "error", error)
    // A committed operation whose post-commit effects failed committed: its span is not an error.
    if (error instanceof OperationCommittedEffectError) endSpanOk(span)
    else endSpanError(span, error)
    measure(error instanceof OperationCommittedEffectError ? "ok" : "error")
    throw error
  } finally {
    // Every run is disposed on every path. A joined child's post-commit work
    // waits for the parent's commit, so its run ends with the parent's run,
    // whether the parent commits or rolls back.
    if (joinedPendingParent && joinedParent) joinedParent.effects.onDispose(() => operation.dispose())
    else operation.dispose()
  }
}

/** An operation that declares `approval` needs a genuine grant for exactly this run; a nested run never carries one. */
function admitApproval<TInput>(definition: { readonly key: string; readonly approval?: unknown }, environment: OperationEnvironment, input: TInput): ApplyGrant | undefined {
  if (definition.approval === undefined) return undefined
  const scope = environment.request?.scope
  return consumeApplyGrant(environment.applyGrant, { operationKey: definition.key, tenantId: scope?.kind === "tenant" ? scope.tenantId : undefined, inputDigest: () => sha256Hex(new TextEncoder().encode(canonicalJsonString(input))) })
}

/**
 * The child runs on the parent's unconstrained (transaction-scoped)
 * persistence and authorizes itself: it acts with the request's identity, not
 * with the parent's authorization plan. Commit markers stay with the parent.
 */
const createNestedInvoke: NestedInvokeFactory = (parent, options) => async (definition, input) => {
  if (parent.isDisposed) throw new ConfigurationError("Nested operation refused: the parent operation has already finished. Fix: await nested invocations before the parent returns.")
  options.scope.assertOpen()
  const nestingDepth = parent.nestingDepth + 1
  if (nestingDepth > parent.executionBudget.maxNestingDepth) throw new ConfigurationError(`Nested operation refused: nesting depth exceeds the execution budget of ${parent.executionBudget.maxNestingDepth}. Fix: flatten the call chain, or raise executionBudget.maxNestingDepth.`)
  assertExecutionActive(parent.signal, parent.deadline, parent.services.clock)
  const validated = validateOperationDefinition(definition)
  if (options.readOnly && validated.kind !== "read") throw new ConfigurationError(`Read operation refused: it cannot invoke ${validated.kind ?? "unknown"} operation ${validated.key}, because reads never write. Fix: invoke only read operations from a read, or run the mutation from a mutation operation.`)
  const execution = await executeValidatedOperation({
    operation: childEnvironment(parent, nestingDepth, options.scope),
    definition: validated,
    input,
    nested: { parent, joinTransaction: options.joinTransaction, scope: options.scope },
  })
  return execution.result
}

function childEnvironment(parent: InternalOperationRunContext, nestingDepth: number, scope: NestedOperationScope): OperationEnvironment {
  return {
    // The raw (transaction-scoped) provider: infrastructure sinks resolve
    // their session from it. The joined child guards what user code sees.
    persistence: parent.persistence,
    runtimeCapabilities: parent.runtimeCapabilities,
    ...(parent.request !== undefined ? { request: parent.request } : {}),
    services: parent.services,
    signal: scope.signal,
    deadline: parent.deadline,
    executionBudget: parent.executionBudget,
    nestingDepth,
    ...(parent.auditSink !== undefined ? { auditSink: parent.auditSink } : {}),
    ...(parent.auditSanitizer !== undefined ? { auditSanitizer: parent.auditSanitizer } : {}),
    ...(parent.enforceAbac !== undefined ? { enforceAbac: parent.enforceAbac } : {}),
    ...(parent.authorizationFactRevalidator !== undefined ? { authorizationFactRevalidator: parent.authorizationFactRevalidator } : {}),
    ...(parent.auditSinkFactory !== undefined ? { auditSinkFactory: parent.auditSinkFactory } : {}),
    ...(parent.outboxSinkFactory !== undefined ? { outboxSinkFactory: parent.outboxSinkFactory } : {}),
    ...(parent.maskingKey !== undefined ? { maskingKey: parent.maskingKey } : {}),
    requireMutationPlan: parent.requireMutationPlan,
    strictEffectTyping: parent.strictEffectTyping,
    ...(parent.onCommittedEffectFailure !== undefined ? { onCommittedEffectFailure: parent.onCommittedEffectFailure } : {}),
    ...(parent.runWithin !== undefined ? { runWithin: parent.runWithin } : {}),
  }
}

function safeNow(operation: InternalOperationRunContext): number {
  try { return operation.services.clock.now().getTime() } catch { return Number.NaN }
}

/** One `operation.completed` event per run: the core latency/outcome signal. Never throws. */
function emitCompleted(operation: InternalOperationRunContext, definition: { readonly key: string; readonly kind?: string }, startedAt: number, outcome: "success" | "committed_with_effect_failures" | "error", error?: unknown): void {
  try {
    const durationMs = Math.max(0, safeNow(operation) - startedAt)
    const errorCode = error instanceof FrameworkCoreError ? error.code : error instanceof Error ? error.name : error === undefined ? undefined : "unknown"
    emitTelemetry(operation.services.telemetry, {
      name: "operation.completed",
      severity: outcome === "error" ? "warn" : "info",
      timestamp: operation.services.clock.now(),
      attributes: explicitlySafeTelemetryAttributes({
        operationKey: definition.key.slice(0, 256),
        operationKind: definition.kind ?? "read",
        operationId: operation.operationId,
        outcome,
        ...(Number.isFinite(durationMs) ? { durationMs } : {}),
        ...(errorCode !== undefined ? { errorCode: errorCode.slice(0, 128) } : {}),
        ...(operation.correlationId !== undefined ? { correlationId: operation.correlationId.slice(0, 256) } : {}),
      }),
    })
  } catch {
    // Telemetry is observational and must never alter operation semantics.
  }
}

function isAtomicBatchDefinition<TInput, TResult, TCommand>(
  definition: OperationDefinition<TInput, TResult, TCommand>,
): definition is AtomicBatchOperationDefinition<TInput, TResult, TCommand> {
  return definition.atomicity?.kind === "atomic-batch"
}
