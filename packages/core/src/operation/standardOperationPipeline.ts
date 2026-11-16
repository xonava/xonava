import { runAfterHooks, runBeforeHooks } from "./hooks"
import { assertRequestBoundToOperation, createOperationRunContext, createPostCommitOperationContext, createReadExecutionContext, createMutationOperationContext, createRetryableOperationContext, createRepresentationContext, createAuthorizationOperationContext, createPreparationOperationContext, type AuthorizationOperationContext, type PostCommitContext } from "./operationContext"
import type { InternalOperationRunContext } from "./operationRunContext"
import { runAfterCommitHooks } from "./hooks"
import { classifyAuditValue, defaultAuditSanitizer, type AuditRecord } from "../events/durability/audit"
import type { InteractiveTransactionProvider } from "../persistence/provider"
import { supportsInteractiveTransactions } from "../persistence/provider"
import { AuditActorMissingError, AuditSinkMissingError, ConfigurationError, OutboxSinkMissingError, RetryablePersistenceError, TransactionRolledBackError } from "../domain"
import type { StandardOperationDefinition, StandardAtomicityMode, RetryableTransactionExecution, RetryableMutationOperationDefinition } from "./operationDefinition"
import { requireRuntimeCapability } from "../bootstrap/runtimeCapabilities"
import { runAtomicBatchOperation } from "./atomicBatchOperationPipeline"
import { abortSignalError, assertExecutionActive } from "./deadline"
import { applyAuthorizationPlanToResult, authorizeOperation, createPlanConstrainedPersistenceProvider, revalidateAuthorizationFacts } from "./authorizationPlanEnforcement"
import { emitTelemetry, explicitlySafeTelemetryAttributes } from "../telemetry/telemetry"
import { reportCommittedEffectFailure } from "./committedEffectFailure"
import { isRetryableTransactionFailure, resolveTransactionRetry, transactionRetryDelayMs, waitForRetry, type ResolvedTransactionRetry } from "./transactionRetry"
import { guardPersistence, trackNestedInvocations, type NestedInvocationTracker, type NestedInvokeFactory } from "./nestedOperationScope"

type ExecutableStandardOperationDefinition<TInput, TResult> = StandardOperationDefinition<TInput, TResult> | RetryableMutationOperationDefinition<TInput, TResult>

/** Creates the `invoke` exposed to one execution of an operation's `execute`. */
export type { NestedInvokeFactory } from "./nestedOperationScope"

export async function runStandardOperation<TInput, TResult>(args: {
  operation: InternalOperationRunContext
  definition: ExecutableStandardOperationDefinition<TInput, TResult>
  input: TInput
  onBusinessResult?: (result: TResult, operation: PostCommitContext) => Promise<void>
  /** The parent run whose open transaction this nested run joins. */
  joinedParent?: InternalOperationRunContext
  /** Throws once the joined parent's nested scope (or one enclosing it) has closed. */
  joinedScope?: () => void
  createNestedInvoke?: NestedInvokeFactory
  /** Invoked by another operation: the request's route is bound to the root operation, not to this one. */
  nested?: boolean
}): Promise<TResult> {
  assertExecutionActive(args.operation.signal, args.operation.deadline, args.operation.services.clock)
  if (args.nested !== true) assertRequestBoundToOperation(args.operation, args.definition.key)
  const mode = resolveMode(args.definition)
  requireRuntimeCapabilities(args.operation, args.definition.requiredRuntimeCapabilities)
  const joinedParent = args.joinedParent
  if (joinedParent && args.definition.execution !== undefined) throw new ConfigurationError(`Operation ${args.definition.key} manages its own transaction retries and cannot run inside another transaction.`)
  const supportsTransactions = joinedParent !== undefined || supportsInteractiveTransactions(args.operation.persistence)
  if (!supportsTransactions && args.definition.execution !== undefined) throw new ConfigurationError(`Operation ${args.definition.key} requires interactive transaction execution.`)
  // A joined run is inside the parent's transaction whatever its own mode is.
  const inTransaction = joinedParent !== undefined || (mode !== "none" && supportsTransactions)
  if (mode === "required" && !supportsTransactions && args.definition.kind === "mutation" && "atomicBatch" in args.definition && args.definition.atomicBatch) {
    const batchDefinition = {
      ...args.definition,
      atomicity: { kind: "atomic-batch" as const },
      prepare: args.definition.atomicBatch.prepare,
    }
    return runAtomicBatchOperation({
      operation: args.operation,
      definition: batchDefinition,
      input: args.input,
      ...(args.nested === true ? { nested: true } : {}),
      ...(args.onBusinessResult ? { onBusinessResult: args.onBusinessResult } : {}),
    })
  }
  if (mode === "required" && !supportsTransactions) {
    throw new ConfigurationError(`Operation ${args.definition.key} requires interactive transactions.`)
  }

  const auditMode = resolveAuditDelivery(args.definition, supportsTransactions, inTransaction)
  const execute = async (operation: InternalOperationRunContext, nested: NestedInvocationTracker): Promise<{ input: TInput; result: TResult; operation: InternalOperationRunContext }> => {
    assertExecutionActive(operation.signal, operation.deadline, operation.services.clock)
    // A joined child's user code sees the parent's transaction only while the
    // parent's execute is running; afterwards every call fails closed.
    const joinedScope = args.joinedScope
    const userOperation = joinedScope ? operation.withPersistence(guardPersistence(operation.persistence, joinedScope)) : operation
    const plan = await authorizeOperation({ operation: createAuthorizationOperationContext(userOperation), definition: args.definition, input: args.input, ...(operation.requireMutationPlan === true ? { requireMutationPlan: true } : {}) })
    assertExecutionActive(operation.signal, operation.deadline, operation.services.clock)
    // Only lifecycle callbacks receive the plan-constrained persistence view.
    // Infrastructure sinks retain the concrete transaction provider below.
    const executionOperation = plan
      ? userOperation.withPersistence(createPlanConstrainedPersistenceProvider(userOperation.persistence, plan))
      : userOperation
    preflight({ operation, definition: args.definition, mode, auditMode })
    if (plan?.operationKind === "mutation" && plan.dynamicFacts.some(fact => fact.revalidation?.kind !== "mutation-predicate") && !operation.authorizationFactRevalidator) throw new ConfigurationError("Authorization plan requires a dynamic-fact revalidator.")
    const input = await runBeforeHooks({ operation: createPreparationOperationContext(executionOperation), input: args.input, ...(args.definition.before !== undefined ? { hooks: args.definition.before } : {}) })
    assertExecutionActive(operation.signal, operation.deadline, operation.services.clock)
    let result: TResult
    if (isRetryableDefinition(args.definition)) {
      result = await args.definition.execute({ operation: createRetryableOperationContext(executionOperation), input })
    } else if (args.definition.kind === "read") {
      result = await args.definition.execute({ operation: createReadExecutionContext(executionOperation, nested.invoke), input })
    } else {
      result = await args.definition.execute({ operation: createMutationOperationContext(executionOperation, nested.invoke, plan), input })
    }
    nested.assertSettled(args.definition.key)
    assertExecutionActive(operation.signal, operation.deadline, operation.services.clock)
    await revalidateAuthorizationFacts({ plan, operation, ...(operation.authorizationFactRevalidator !== undefined ? { revalidator: operation.authorizationFactRevalidator } : {}) })
    assertExecutionActive(operation.signal, operation.deadline, operation.services.clock)
    const finalResult = await runAfterHooks({ operation: createRepresentationContext(operation), input, result, ...(args.definition.after !== undefined ? { hooks: args.definition.after } : {}) })
    const audit = buildAudit({ operation, definition: args.definition, input, result: finalResult, auditMode })
    // Checked after buildAudit: an outbox-delivered audit adds its own outbox record, and it must be refused here too
    // rather than appended outside a transaction.
    if (!inTransaction && operation.outboxRecords.length > 0) {
      throw new ConfigurationError(`Operation ${args.definition.key} registered durable effects without an active transaction.`)
    }
    if (audit) await writeAudit(operation, audit)
    await persistOutbox(operation)
    // Durable commit obligations run inside the transaction, immediately before
    // it commits, so their marker is atomic with the business mutation.
    for (const marker of operation.commitMarkers) {
      await marker.commit?.(finalResult, operation.persistence)
    }
    assertExecutionActive(operation.signal, operation.deadline, operation.services.clock)
    return { input, result: applyAuthorizationPlanToResult(plan, finalResult, operation.maskingKey !== undefined ? { maskingKey: operation.maskingKey } : {}), operation }
  }

  const run = async (operation: InternalOperationRunContext): Promise<{ input: TInput; result: TResult; operation: InternalOperationRunContext }> => {
    const nested = trackNestedInvocations(operation, args.createNestedInvoke, { joinTransaction: inTransaction, readOnly: args.definition.kind === "read" }, args.joinedScope)
    try {
      return await execute(operation, nested)
    } catch (error) {
      // Joined siblings may still be using the transaction: cancel them and
      // let them settle before the provider rolls it back.
      await nested.abandon()
      operation.dispose()
      throw error
    } finally {
      nested.close()
    }
  }

  const finish = async (transactionOperation: InternalOperationRunContext, input: TInput, result: TResult, pendingEffects: { bestEffortEffects: { name: string; execute: (operation?: PostCommitContext) => Promise<void> }[] }, onBusinessResult?: (result: TResult, operation: PostCommitContext) => Promise<void>): Promise<TResult> => {
    const operation = transactionOperation
    const postCommitContext = createPostCommitOperationContext(operation)
    // The business transaction has committed. Post-commit work is best-effort
    // by contract: its failures never turn a committed operation into an
    // error (a caller would retry and duplicate the mutation). They are
    // reported through telemetry, onCommittedEffectFailure, and
    // runOperationDetailed instead. Correctness-critical work uses the outbox.
    try {
      // Re-queue the run's own effects without re-checking capability or
      // budget: both were enforced when they were registered.
      try {
        operation.effects.restoreDeferredEffects(pendingEffects.bestEffortEffects)
      } catch (error) {
        reportCommittedEffectFailure(operation, "bestEffort", "restore", error)
      }
      try {
        await onBusinessResult?.(result, postCommitContext)
      } catch (error) {
        reportCommittedEffectFailure(operation, "onBusinessResult", "business-result", error)
      }
      for (const hook of asArray(args.definition.afterCommit)) {
        try {
          await runAfterCommitHooks({ operation: postCommitContext, input, result, hooks: hook })
        } catch (error) {
          reportCommittedEffectFailure(operation, "afterCommit", "hooks", error)
        }
      }
      await runPendingEffects(operation, postCommitContext)
      return result
    } finally {
      operation.dispose()
    }
  }

  if (joinedParent) {
    // The parent owns the transaction: run inline on its transaction-scoped
    // persistence, and hand post-commit work to the parent so it runs only if
    // and after the parent commits. A parent rollback disposes it unrun.
    const completed = await run(args.operation)
    const pendingEffects = completed.operation.takePreCommitEffects()
    joinedParent.effects.addBestEffortEffect(`nested:${args.definition.key}`, () => finish(completed.operation, completed.input, completed.result, pendingEffects, args.onBusinessResult).then(() => undefined))
    return completed.result
  }
  if (mode !== "none" && supportsTransactions) {
    const provider = args.operation.persistence as InteractiveTransactionProvider
    const execution = args.definition.execution
    // Retry replays an interactive transaction, so a provider without them (D1 atomic batch) never gets here:
    // it is refused above with a ConfigurationError rather than silently not retrying. A joined child returned
    // earlier: it never retries on its own, its failure reaches the root.
    const transactionRetry = args.definition.atomicity?.kind === "standard" && args.definition.atomicity.retry !== undefined
      ? resolveTransactionRetry(args.definition.atomicity.retry, args.definition.key)
      : undefined
    const completed = await runTransactionWithRetry({
      provider,
      operation: args.operation,
      definition: args.definition,
      input: args.input,
      run,
      ...(execution?.kind === "retryable-transaction" ? { retryPolicy: execution } : {}),
      ...(transactionRetry !== undefined ? { retry: transactionRetry } : {}),
      ...(args.definition.atomicity?.transactionOptions !== undefined ? { transactionOptions: args.definition.atomicity.transactionOptions } : {}),
    })
    const pendingEffects = completed.operation.takePreCommitEffects()
    return finish(completed.operation, completed.result.input, completed.result.result, pendingEffects, args.onBusinessResult)
  }
  if (mode === "preferred" && !supportsTransactions) {
    emitTelemetry(args.operation.services.telemetry, { name: "operation.transaction.unavailable", severity: "warn", timestamp: args.operation.services.clock.now(), attributes: explicitlySafeTelemetryAttributes({ operationKey: args.definition.key }) })
  }
   const operation = args.operation.withPersistence(args.operation.persistence)
  const completed = await run(operation)
  const pendingEffects = completed.operation.takePreCommitEffects()
  return finish(completed.operation, completed.input, completed.result, pendingEffects, args.onBusinessResult)
}

function isRetryableDefinition<TInput, TResult>(
  definition: ExecutableStandardOperationDefinition<TInput, TResult>,
): definition is RetryableMutationOperationDefinition<TInput, TResult> {
  return definition.kind === "mutation" && definition.execution?.kind === "retryable-transaction"
}

function resolveMode<TInput, TResult>(definition: ExecutableStandardOperationDefinition<TInput, TResult>): StandardAtomicityMode {
  if (definition.atomicity?.kind === "standard") return definition.atomicity.mode
  return "none"
}

function requireRuntimeCapabilities(operation: InternalOperationRunContext, capabilities: readonly import("../bootstrap/runtimeCapabilities").RuntimeCapability[] | undefined): void {
  for (const capability of capabilities ?? []) requireRuntimeCapability(operation.runtimeCapabilities, capability)
}

function resolveAuditDelivery<TInput, TResult>(definition: ExecutableStandardOperationDefinition<TInput, TResult>, supportsTransactions: boolean, inTransaction: boolean) {
  const config = definition.audit
  const requested = config?.auditGuarantee ?? "best-effort"
  // The provider has transactions but this run opens none (atomicity "none"): an optional durable audit takes its declared
  // best-effort fallback, exactly as it does on a provider without transactions, instead of writing to the outbox unprotected.
  if (requested === "durable" && supportsTransactions && !inTransaction && config?.fallbackAuditGuarantee === "best-effort" && config.required === false) return "best-effort" as const
  if (requested === "durable" && !supportsTransactions) {
    if (config?.fallbackAuditGuarantee === "best-effort" && config.required === false) return "best-effort" as const
    throw new ConfigurationError("Outbox audit requires interactive transactions.")
  }
  if (requested === "atomic") return "transactional" as const
  if (requested === "durable") return "outbox" as const
  return "best-effort" as const
}

function preflight<TInput, TResult>(args: { operation: InternalOperationRunContext; definition: ExecutableStandardOperationDefinition<TInput, TResult>; mode: StandardAtomicityMode; auditMode: string }) {
  const audit = args.definition.audit
  if (audit && audit.required === true && args.auditMode === "best-effort") throw new ConfigurationError(`Required audit cannot use best-effort delivery: ${audit.action}`)
  if (audit && audit.required !== false && !args.operation.request?.identity.actor) throw new AuditActorMissingError(`Audit actor missing for operation: ${audit.action}`)
  if (audit && audit.required !== false && args.auditMode === "transactional" && args.mode !== "required") throw new ConfigurationError(`Transactional audit requires required standard atomicity: ${audit.action}`)
  if (audit && audit.required !== false && args.auditMode === "transactional" && !args.operation.auditSinkFactory) throw new AuditSinkMissingError(`Transactional audit sink missing for operation: ${audit.action}`)
  if (audit && audit.required !== false && args.auditMode === "outbox" && args.mode !== "required") throw new ConfigurationError(`Outbox audit requires required standard atomicity: ${audit.action}`)
  if (audit && audit.required !== false && args.auditMode === "outbox" && !args.operation.outboxSinkFactory) throw new OutboxSinkMissingError(`Outbox sink missing for operation: ${audit.action}`)
  if (audit && audit.required !== false && args.auditMode === "best-effort" && !args.operation.auditSink) throw new AuditSinkMissingError(`Audit sink missing for operation: ${audit.action}`)
  if (args.definition.outbox?.required && (!args.operation.outboxSinkFactory || args.mode !== "required")) throw new ConfigurationError("Required outbox needs a required standard atomicity and an outbox sink.")
}

function buildAudit<TInput, TResult>(args: { operation: InternalOperationRunContext; definition: ExecutableStandardOperationDefinition<TInput, TResult>; input: TInput; result: TResult; auditMode: string }): AuditRecord | null {
  const config = args.definition.audit
  const actor = args.operation.request?.identity.actor
  if (!config || !actor) return null
  const sanitize = (value: unknown) => (args.operation.auditSanitizer ?? defaultAuditSanitizer)(classifyAuditValue(value, config.fieldClassification))
  const record: AuditRecord = {
    id: args.operation.services.idGenerator(), occurredAt: args.operation.services.clock.now(), actor,
    action: config.action, resourceType: config.resourceType, resourceId: config.resolveResourceId({ input: args.input, result: args.result }),
    tenantId: args.operation.request?.scope.kind === "tenant" ? args.operation.request.scope.tenantId : null,
    oldValue: config.extractOldValue ? sanitize(config.extractOldValue({ input: args.input }) ?? {}) as Record<string, unknown> : null,
    newValue: config.extractNewValue ? sanitize(config.extractNewValue({ input: args.input, result: args.result }) ?? {}) as Record<string, unknown> : null,
  }
  if (args.auditMode === "transactional") return record
  if (args.auditMode === "outbox") {
    args.operation.addOutboxRecord({ kind: "internal", id: args.operation.services.idGenerator(), type: "framework.audit.write", version: 1, tenantId: record.tenantId, scope: args.operation.request!.scope, scopeId: args.operation.request!.scopeId, aggregateType: record.resourceType, aggregateId: record.resourceId, payload: record as unknown as Record<string, unknown>, idempotencyKey: `audit:${args.operation.operationId}:${config.action}`, occurredAt: record.occurredAt })
  } else if (args.operation.auditSink) {
    args.operation.addBestEffortEffect("audit-write", () => args.operation.auditSink!.write(record))
  }
  return null
}

async function writeAudit(operation: InternalOperationRunContext, record: AuditRecord) {
  const factory = operation.auditSinkFactory
  if (!factory) throw new AuditSinkMissingError("Transactional audit sink factory missing.")
  await factory.create(operation.persistence).write(record)
}

async function persistOutbox(operation: InternalOperationRunContext) {
  const records = operation.outboxRecords
  if (!records.length) return
  const factory = operation.outboxSinkFactory
  if (!factory) throw new OutboxSinkMissingError("Outbox sink factory missing.")
  const sink = factory.create(operation.persistence)
  for (const record of records) {
    await sink.append({
      ...record,
      id: record.id || operation.services.idGenerator(),
      occurredAt: record.occurredAt ?? operation.services.clock.now(),
    })
  }
}

async function runPendingEffects(operation: InternalOperationRunContext, postCommitContext: PostCommitContext): Promise<void> {
  while (operation.bestEffortEffects.length) {
    const drained = operation.takeDeferredEffects()
    for (const effect of drained.bestEffortEffects) {
      try { await effect.execute(postCommitContext) } catch (error) {
        reportCommittedEffectFailure(operation, "bestEffort", effect.name, error)
      }
    }
  }
}

async function runTransactionWithRetry<TInput, TResult>(args: {
  provider: InteractiveTransactionProvider
  operation: InternalOperationRunContext
  definition: ExecutableStandardOperationDefinition<TInput, TResult>
  input: TInput
  run: (operation: InternalOperationRunContext) => Promise<{ input: TInput; result: TResult; operation: InternalOperationRunContext }>
  retryPolicy?: RetryableTransactionExecution
  /** Whole-operation retry (the operation's `atomicity.retry`). */
  retry?: ResolvedTransactionRetry
  transactionOptions?: import("../persistence/provider").TransactionOptions
}): Promise<{ operation: InternalOperationRunContext; result: { input: TInput; result: TResult; operation: InternalOperationRunContext } }> {
  // Transaction retry safety (P1-07, revised).
  //
  // A retry re-runs the whole transaction callback with a fresh effect
  // collector. It is safe exactly when the failed attempt is known not to have
  // committed:
  // - the callback itself threw: the provider rolls the transaction back, and
  //   with it every outbox record, audit row, and commit marker it wrote; or
  // - the provider reports TransactionRolledBackError at COMMIT.
  // Any other provider error after the callback returned has an unknown commit
  // outcome and is never retried.
  //
  // No framework-registered effect can escape a rolled-back attempt: the
  // retryable execute context exposes no effect registration, and best-effort
  // effects only run after commit. External calls made directly by user code
  // are the operation author's responsibility, which is why retry is opt-in.
  //
  // `args.retry` (the operation's declared whole-operation retry) decides only
  // from the error's `classification`. Every attempt gets a fresh run context,
  // so the effect collector (outbox records, best-effort effects, commit
  // markers) and the nested-invocation tracker never carry state from a
  // failed attempt into the next one; audit records are rebuilt per attempt.
  const maxAttempts = args.retry?.maxAttempts ?? args.retryPolicy?.maxAttempts ?? 1
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let callbackFailed = false
    const attemptContext = args.retryPolicy || args.retry
      ? createOperationRunContext(args.operation, {
          operationId: args.operation.operationId,
          effectFailures: args.operation.effectFailures,
          ...(args.operation.correlationId !== undefined ? { correlationId: args.operation.correlationId } : {}),
        })
      : args.operation
    try {
      return await args.provider.runInTransaction(async (scoped) => {
        const operation = attemptContext.withPersistence(scoped)
        try {
          return { operation, result: await args.run(operation) }
        } catch (error) {
          callbackFailed = true
          throw error
        }
      }, transactionOptionsFor(args.provider, args.operation, args.definition.kind === "read"
        ? { ...args.transactionOptions, accessMode: "read only" }
        : args.transactionOptions))
    } catch (error) {
      attemptContext.dispose()
      if (args.retry) {
        if (attempt >= maxAttempts || !isRetryableTransactionFailure(args.retry, error, callbackFailed)) throw error
        const delayMs = transactionRetryDelayMs(args.retry, attempt, args.operation.services.clock, args.operation.deadline)
        // Waiting would cross the deadline: surface the last failure now.
        if (delayMs === undefined) throw error
        emitTelemetry(args.operation.services.telemetry, { name: "operation.transaction.retry", severity: "warn", timestamp: args.operation.services.clock.now(), attributes: explicitlySafeTelemetryAttributes({ operationKey: args.definition.key, operationId: args.operation.operationId, attempt, nextAttempt: attempt + 1, maxAttempts, classification: (error as { classification: string }).classification, delayMs }) })
        await waitForRetry(delayMs, args.operation.signal, args.operation.services.clock)
        continue
      }
      const rolledBack = callbackFailed || error instanceof TransactionRolledBackError
      if (!rolledBack || !(error instanceof RetryablePersistenceError) || attempt >= maxAttempts) throw error
      await waitBeforeRetry(args.operation, args.retryPolicy!, attempt, error)
    }
  }
  throw new ConfigurationError(`Transaction retry policy for ${args.definition.key} produced no attempt.`)
}

/**
 * Bounds the database transaction by the operation's remaining deadline when
 * the provider can enforce it, so a hung statement cannot outlive the request.
 */
function transactionOptionsFor(provider: InteractiveTransactionProvider, operation: InternalOperationRunContext, options: import("../persistence/provider").TransactionOptions | undefined): import("../persistence/provider").TransactionOptions | undefined {
  if (provider.capabilities.transactionTimeouts !== true) return options
  const remaining = Math.floor(operation.deadline.expiresAt.getTime() - operation.services.clock.now().getTime())
  const deadlineMs = Math.max(1, Number.isFinite(remaining) ? remaining : 1)
  const timeoutMs = options?.timeoutMs !== undefined ? Math.min(options.timeoutMs, deadlineMs) : deadlineMs
  return { ...options, timeoutMs }
}

/**
 * Jittered exponential backoff that never outlives the operation: it aborts
 * with the operation signal and gives up (rethrowing the last error) when the
 * delay would cross the execution deadline. Timers and listeners are always
 * released.
 */
async function waitBeforeRetry(operation: InternalOperationRunContext, policy: RetryableTransactionExecution, failedAttempt: number, lastError: unknown): Promise<void> {
  const base = Math.min(policy.maxDelay, policy.delay * Math.pow(policy.backoff, Math.min(failedAttempt - 1, 64)))
  const delayMs = Math.max(0, Math.floor(base / 2 + (Math.random() * base) / 2))
  const signal = operation.signal
  if (signal.aborted) throw abortSignalError(signal)
  const remaining = operation.deadline.expiresAt.getTime() - operation.services.clock.now().getTime()
  if (!Number.isFinite(remaining) || remaining <= delayMs) throw lastError
  if (delayMs === 0) return
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => { clearTimeout(timer); reject(abortSignalError(signal)) }
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve() }, delayMs)
    signal.addEventListener("abort", onAbort, { once: true })
  })
}

function asArray<T>(value: T | T[] | undefined): T[] {
  if (!value) return []
  return Array.isArray(value) ? value : [value]
}
