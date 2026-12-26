import { runAfterHooks, runBeforeHooks } from "./hooks"
import { assertRequestBoundToOperation, createOperationRunContext, createPostCommitOperationContext, createReadExecutionContext, createMutationOperationContext, createRepresentationContext, createAuthorizationOperationContext, createPreparationOperationContext, type AuthorizationOperationContext, type PostCommitContext } from "./operationContext"
import type { InternalOperationRunContext } from "./operationRunContext"
import { runAfterCommitHooks } from "./hooks"
import { resolveAuditValueLimits, sanitizeAuditValue, type AuditRecord } from "../events/durability/audit"
import { resolveAuditReason } from "../events/durability/auditReason"
import type { InteractiveTransactionProvider } from "../persistence/provider"
import { supportsInteractiveTransactions } from "../persistence/provider"
import { declaresSavepoints } from "../persistence/savepoint"
import { createSavepointScope } from "./operationSavepoint"
import { AuditActorMissingError, AuditSinkMissingError, ConfigurationError, OutboxSinkMissingError, TransactionRolledBackError, UnsupportedCapabilityError } from "../domain/errors"
import type { StandardOperationDefinition, StandardAtomicityMode } from "./operationDefinition"
import { requireRuntimeCapability } from "../bootstrap/runtimeCapabilities"
import { runAtomicBatchOperation } from "./atomicBatchOperationPipeline"
import { abortSignalError, assertExecutionActive } from "./deadline"
import { approvalAuditMetadata, isApprovalServiceDefinition, markApprovalServiceDefinition, type ApplyGrant } from "./applyGrant"
import { createApprovalGuardedPersistenceProvider, hasApprovalProtectedEntities } from "./approvalEntities"
import { waitForBestEffort } from "../resilience/bestEffort"
import { applyAuthorizationPlanToResult, authorizeOperation, createPlanConstrainedPersistenceProvider, revalidateAuthorizationFacts } from "./authorizationPlanEnforcement"
import { emitTelemetry, explicitlySafeTelemetryAttributes } from "../telemetry/telemetry"
import { commitOnlyEffect } from "./operationEffect"
import { reportCommittedEffectFailure } from "./committedEffectFailure"
import { isRetryableTransactionFailure, resolveTransactionRetry, transactionRetryDelayMs, waitForRetry, type ResolvedTransactionRetry } from "./transactionRetry"
import { guardIo, ioBindingOf, mergeIoContext } from "./ioGuard"
import { AUDIT_SINK_IO, OUTBOX_SINK_IO } from "./ioPorts"
import { guardPersistenceIo } from "./persistenceIoGuard"
import { SPAN_ATTRIBUTES, SPAN_NAMES, endSpanError, endSpanOk, injectTraceContext, startSpan, type SpanHandle } from "../telemetry/tracing"
import { guardPersistence, trackNestedInvocations, type NestedInvocationTracker, type NestedInvokeFactory } from "./nestedOperationScope"

/** Creates the `invoke` exposed to one execution of an operation's `execute`. */
export type { NestedInvokeFactory } from "./nestedOperationScope"

export async function runStandardOperation<TInput, TResult>(args: {
  operation: InternalOperationRunContext
  definition: StandardOperationDefinition<TInput, TResult>
  input: TInput
  onBusinessResult?: (result: TResult, operation: PostCommitContext) => Promise<void>
  /** The parent run whose open transaction this nested run joins. */
  joinedParent?: InternalOperationRunContext
  /** Throws once the joined parent's nested scope (or one enclosing it) has closed. */
  joinedScope?: () => void
  createNestedInvoke?: NestedInvokeFactory
  /** Invoked by another operation: the request's route is bound to the root operation, not to this one. */
  nested?: boolean
  /** The consumed grant of an operation that declares `approval`. */
  grant?: ApplyGrant
}): Promise<TResult> {
  assertExecutionActive(args.operation.signal, args.operation.deadline, args.operation.services.clock)
  if (args.nested !== true) assertRequestBoundToOperation(args.operation, args.definition.key)
  const mode = resolveMode(args.definition)
  // An operation that opts in to savepoints on a provider that cannot prove them is refused here, before authorization or any I/O.
  const usesSavepoints = args.definition.kind === "mutation" && args.definition.atomicity?.kind === "standard" && args.definition.atomicity.savepoints === true
  if (usesSavepoints && !declaresSavepoints(args.operation.persistence)) {
    throw new UnsupportedCapabilityError(`Operation ${args.definition.key} declares atomicity.savepoints, but its persistence provider does not declare transaction.savepoint as proven (D1 cannot). Fix: bind a provider that proves savepoints (PostgreSQL or MySQL), or remove atomicity.savepoints.`)
  }
  requireRuntimeCapabilities(args.operation, args.definition.requiredRuntimeCapabilities)
  const joinedParent = args.joinedParent
  if (joinedParent && args.definition.execution !== undefined) throw new ConfigurationError(`Operation ${args.definition.key} refused: it manages its own transaction retries and cannot run inside another transaction, because a retry would replay the parent. Fix: invoke it outside a transaction, or remove its execution/retry settings.`)
  const supportsTransactions = joinedParent !== undefined || supportsInteractiveTransactions(args.operation.persistence)
  if (!supportsTransactions && args.definition.execution !== undefined) throw new ConfigurationError(`Operation ${args.definition.key} refused: it declares an execution mode that needs interactive transactions, which its persistence provider lacks. Fix: bind a transactional provider, or remove the execution settings.`)
  // A joined run is inside the parent's transaction whatever its own mode is.
  const inTransaction = joinedParent !== undefined || (mode !== "none" && supportsTransactions)
  if (mode === "required" && !supportsTransactions && args.definition.kind === "mutation" && "atomicBatch" in args.definition && args.definition.atomicBatch) {
    const batchDefinition = {
      ...args.definition,
      atomicity: { kind: "atomic-batch" as const },
      prepare: args.definition.atomicBatch.prepare,
      ...(args.definition.atomicBatch.commands === "semantic" ? { commands: "semantic" as const } : {}),
    }
    // The fallback is the same operation in another shape.
    if (isApprovalServiceDefinition(args.definition)) markApprovalServiceDefinition(batchDefinition)
    return runAtomicBatchOperation({
      operation: args.operation,
      definition: batchDefinition,
      input: args.input,
      ...(args.nested === true ? { nested: true } : {}),
      ...(args.grant ? { grant: args.grant } : {}),
      ...(args.onBusinessResult ? { onBusinessResult: args.onBusinessResult } : {}),
    })
  }
  if (mode === "required" && !supportsTransactions) {
    throw new ConfigurationError(`Operation ${args.definition.key} requires interactive transactions.`)
  }

  const grant = args.grant
  const unguarded = grant !== undefined || isApprovalServiceDefinition(args.definition)
  // Refused here, before any transaction or business write.
  const reason = resolveAuditReason(args.definition.audit, args.input, args.operation.auditSanitizer)
  const auditMode = resolveAuditDelivery(args.definition, supportsTransactions, inTransaction)
  const execute = async (operation: InternalOperationRunContext, nested: NestedInvocationTracker, span: SpanHandle | undefined): Promise<{ input: TInput; result: TResult; operation: InternalOperationRunContext }> => {
    assertExecutionActive(operation.signal, operation.deadline, operation.services.clock)
    // A joined child's user code sees the parent's transaction only while the
    // parent's execute is running; afterwards every call fails closed.
    const joinedScope = args.joinedScope
    // User code reaches the database only through this view, whose every repository call fails before its I/O once the run is
    // cancelled or past its deadline and carries the run's `io`. Infrastructure keeps the raw transaction provider below:
    // adapters resolve their session from that exact object. A savepoint's raw provider gets the same chain (`userView`).
    const userBase = (raw: InternalOperationRunContext): InternalOperationRunContext => {
      const joined = joinedScope ? raw.withPersistence(guardPersistence(raw.persistence, joinedScope)) : raw
      const io = joined.withPersistence(guardPersistenceIo(joined.persistence, ioBindingOf(raw)))
      return unguarded || !hasApprovalProtectedEntities() ? io : io.withPersistence(createApprovalGuardedPersistenceProvider(io.persistence))
    }
    const userOperation = userBase(operation)
    const plan = await authorizeOperation({ operation: createAuthorizationOperationContext(userOperation), definition: args.definition, input: args.input, requireMutationPlan: operation.requireMutationPlan, ...(span !== undefined ? { traceParent: span } : {}) })
    assertExecutionActive(operation.signal, operation.deadline, operation.services.clock)
    // Only lifecycle callbacks receive the plan-constrained persistence view.
    // Infrastructure sinks retain the concrete transaction provider below.
    const constrain = (view: InternalOperationRunContext): InternalOperationRunContext => plan ? view.withPersistence(createPlanConstrainedPersistenceProvider(view.persistence, plan)) : view
    const executionOperation = constrain(userOperation)
    preflight({ operation, definition: args.definition, mode, auditMode })
    if (plan?.operationKind === "mutation" && plan.dynamicFacts.some(fact => fact.revalidation?.kind !== "mutation-predicate") && !operation.authorizationFactRevalidator) throw new ConfigurationError("Authorization plan requires a dynamic-fact revalidator.")
    if (grant) await grant.precondition(createPreparationOperationContext(executionOperation))
    const input = await runBeforeHooks({ operation: createPreparationOperationContext(executionOperation), input: args.input, ...(args.definition.before !== undefined ? { hooks: args.definition.before } : {}) })
    assertExecutionActive(operation.signal, operation.deadline, operation.services.clock)
    let result: TResult
    if (args.definition.kind === "read") {
      result = await args.definition.execute({ operation: createReadExecutionContext(executionOperation, nested.invoke), input })
    } else {
      const savepointScope = usesSavepoints
        ? createSavepointScope({ operationKey: args.definition.key, root: operation, userView: (raw) => constrain(userBase(raw)), plan, createNestedInvoke: args.createNestedInvoke, enclosingOpen: joinedScope })
        : undefined
      try {
        const mutationContext = savepointScope !== undefined ? savepointScope.rootContext(executionOperation, nested.invoke) : createMutationOperationContext(executionOperation, nested.invoke, plan)
        result = await args.definition.execute({ operation: mutationContext, input })
        // A rollback failure the step's caller swallowed still ends the operation: its transaction is in an unknown state.
        savepointScope?.assertHealthy()
      } finally {
        savepointScope?.close()
      }
    }
    nested.assertSettled(args.definition.key)
    assertExecutionActive(operation.signal, operation.deadline, operation.services.clock)
    await revalidateAuthorizationFacts({ plan, operation, ...(operation.authorizationFactRevalidator !== undefined ? { revalidator: operation.authorizationFactRevalidator } : {}) })
    assertExecutionActive(operation.signal, operation.deadline, operation.services.clock)
    const finalResult = await runAfterHooks({ operation: createRepresentationContext(operation), input, result, ...(args.definition.after !== undefined ? { hooks: args.definition.after } : {}) })
    const audit = buildAudit({ operation, definition: args.definition, input, result: finalResult, auditMode, reason, grant })
    // Checked after buildAudit: an outbox-delivered audit adds its own outbox record, and it must be refused here too
    // rather than appended outside a transaction.
    if (!inTransaction && operation.outboxRecords.length > 0) {
      throw new ConfigurationError(`Operation ${args.definition.key} refused: it registered durable effects without an active transaction, so they could be lost. Fix: declare required atomicity, or register best-effort effects only.`)
    }
    if (audit) await writeAudit(operation, audit)
    await persistOutbox(operation, span)
    // Durable commit obligations run inside the transaction, immediately before
    // it commits, so their marker is atomic with the business mutation.
    for (const marker of operation.commitMarkers) {
      await marker.commit?.(finalResult, operation.persistence)
    }
    assertExecutionActive(operation.signal, operation.deadline, operation.services.clock)
    return { input, result: applyAuthorizationPlanToResult(plan, finalResult, operation.maskingKey !== undefined ? { maskingKey: operation.maskingKey } : {}), operation }
  }

  // `span` is the parent of the spans inside the run: the transaction span, or the operation span when there is no transaction.
  const run = async (operation: InternalOperationRunContext, span: SpanHandle | undefined = operation.traceSpan): Promise<{ input: TInput; result: TResult; operation: InternalOperationRunContext }> => {
    const nested = trackNestedInvocations(operation, args.createNestedInvoke, { joinTransaction: inTransaction, readOnly: args.definition.kind === "read" }, args.joinedScope)
    try {
      return await execute(operation, nested, span)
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
      grant,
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

function resolveMode<TInput, TResult>(definition: StandardOperationDefinition<TInput, TResult>): StandardAtomicityMode {
  if (definition.atomicity?.kind === "standard") return definition.atomicity.mode
  return "none"
}

function requireRuntimeCapabilities(operation: InternalOperationRunContext, capabilities: readonly import("../bootstrap/runtimeCapabilities").RuntimeCapability[] | undefined): void {
  for (const capability of capabilities ?? []) requireRuntimeCapability(operation.runtimeCapabilities, capability)
}

function resolveAuditDelivery<TInput, TResult>(definition: StandardOperationDefinition<TInput, TResult>, supportsTransactions: boolean, inTransaction: boolean) {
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

function preflight<TInput, TResult>(args: { operation: InternalOperationRunContext; definition: StandardOperationDefinition<TInput, TResult>; mode: StandardAtomicityMode; auditMode: string }) {
  const audit = args.definition.audit
  if (audit && audit.required === true && args.auditMode === "best-effort") throw new ConfigurationError(`Audit "${audit.action}" refused: required audit cannot use best-effort delivery, which can drop entries. Fix: use a transactional or outbox audit guarantee, or set audit.required to false.`)
  if (audit && audit.required !== false && !args.operation.request?.identity.actor) throw new AuditActorMissingError(`Audit "${audit.action}" refused: the request has no actor to attribute the entry to. Fix: authenticate the request, or set audit.required to false.`)
  if (audit && audit.required !== false && args.auditMode === "transactional" && args.mode !== "required") throw new ConfigurationError(`Audit "${audit.action}" refused: transactional audit requires required standard atomicity, which this operation lacks. Fix: declare atomicity { kind: "standard", mode: "required" }, or choose another audit guarantee.`)
  if (audit && audit.required !== false && args.auditMode === "transactional" && !args.operation.auditSinkFactory) throw new AuditSinkMissingError(`Audit "${audit.action}" refused: no transactional audit sink is bound, so the entry could not commit with the change. Fix: bind a transactional audit sink factory when composing the runtime.`)
  if (audit && audit.link === "transaction" && args.operation.auditSinkFactory?.create(args.operation.persistence).linksInTransaction !== true) throw new AuditSinkMissingError(`Audit "${audit.action}" refused: it asks for linking in the transaction and the bound audit sink does not link. Fix: give the audit sink factory a sealer and the inline chain tables, or remove audit.link.`)
  if (audit && audit.required !== false && args.auditMode === "outbox" && args.mode !== "required") throw new ConfigurationError(`Audit "${audit.action}" refused: outbox audit requires required standard atomicity, which this operation lacks. Fix: declare atomicity { kind: "standard", mode: "required" }, or choose another audit guarantee.`)
  if (audit && audit.required !== false && args.auditMode === "outbox" && !args.operation.outboxSinkFactory) throw new OutboxSinkMissingError(`Audit "${audit.action}" refused: no outbox sink is bound, so the audit message could not be staged. Fix: bind an outbox sink factory when composing the runtime.`)
  if (audit && audit.required !== false && args.auditMode === "best-effort" && !args.operation.auditSink) throw new AuditSinkMissingError(`Audit "${audit.action}" refused: no audit sink is bound. Fix: bind an audit sink when composing the runtime, or set audit.required to false.`)
  if (args.definition.outbox?.required && (!args.operation.outboxSinkFactory || args.mode !== "required")) throw new ConfigurationError("Required outbox refused: it needs required standard atomicity and an outbox sink, and one is missing. Fix: declare atomicity { kind: \"standard\", mode: \"required\" } and bind an outbox sink factory.")
}

function buildAudit<TInput, TResult>(args: { operation: InternalOperationRunContext; definition: StandardOperationDefinition<TInput, TResult>; input: TInput; result: TResult; auditMode: string; reason: string | undefined; grant: ApplyGrant | undefined }): AuditRecord | null {
  const config = args.definition.audit
  const actor = args.operation.request?.identity.actor
  if (!config || !actor) return null
  const limits = resolveAuditValueLimits(config.valueLimits, `Operation ${args.definition.key}`)
  const sanitize = (value: unknown) => sanitizeAuditValue(value, { sanitizer: args.operation.auditSanitizer, classifications: config.fieldClassification, limits })
  const resourceId = config.resolveResourceId({ input: args.input, result: args.result })
  const record: AuditRecord = {
    id: args.operation.services.idGenerator(), occurredAt: args.operation.services.clock.now(), actor,
    action: config.action, resourceType: config.resourceType, resourceId, ...approvalAuditMetadata(args.definition, args.grant, resourceId),
    tenantId: args.operation.request?.scope.kind === "tenant" ? args.operation.request.scope.tenantId : null,
    oldValue: config.extractOldValue ? sanitize(config.extractOldValue({ input: args.input }) ?? {}) as Record<string, unknown> : null,
    newValue: config.extractNewValue ? sanitize(config.extractNewValue({ input: args.input, result: args.result }) ?? {}) as Record<string, unknown> : null,
    ...(args.reason !== undefined ? { reason: args.reason } : {}),
    ...(config.link === "transaction" ? { link: config.link } : {}),
  }
  if (args.auditMode === "transactional") return record
  if (args.auditMode === "outbox") {
    // An outbox payload is JSON, and the stores refuse anything else: the record has a Date, and its values may have more.
    const payload = JSON.parse(JSON.stringify(record)) as Record<string, unknown>
    args.operation.addOutboxRecord({ kind: "internal", id: args.operation.services.idGenerator(), type: "framework.audit.write", version: 1, tenantId: record.tenantId, scope: args.operation.request!.scope, scopeId: args.operation.request!.scopeId, aggregateType: record.resourceType, aggregateId: record.resourceId, payload, idempotencyKey: `audit:${args.operation.operationId}:${config.action}`, occurredAt: record.occurredAt })
  } else if (args.operation.auditSink) {
    args.operation.addCoreEffect(commitOnlyEffect({ name: "audit-write", run: () => waitForBestEffort(args.operation.auditSink!.write(record)) }))
  }
  return null
}

async function writeAudit(operation: InternalOperationRunContext, record: AuditRecord) {
  const factory = operation.auditSinkFactory
  if (!factory) throw new AuditSinkMissingError("Transactional audit refused: no audit sink factory is bound, so the entry could not commit with the change. Fix: bind a transactional audit sink factory when composing the runtime.")
  await guardIo(factory.create(operation.persistence), AUDIT_SINK_IO, ioBindingOf(operation)).write(record)
}

async function persistOutbox(operation: InternalOperationRunContext, parent: SpanHandle | undefined) {
  const records = operation.outboxRecords
  if (!records.length) return
  const factory = operation.outboxSinkFactory
  if (!factory) throw new OutboxSinkMissingError("Outbox write refused: no outbox sink factory is bound, so the message could not be staged. Fix: bind an outbox sink factory when composing the runtime.")
  const sink = guardIo(factory.create(operation.persistence), OUTBOX_SINK_IO, ioBindingOf(operation))
  const tracing = operation.services.tracing
  const stage = (record: (typeof records)[number]) => {
    // One producer span per appended record. A durable record carries the span's W3C context so the delivery runner and the
    // consumer continue this trace; an internal record is never published and carries none. Only the event type is an attribute.
    const span = startSpan(tracing, SPAN_NAMES.outboxAppend, {
      kind: "producer",
      ...(parent !== undefined ? { parent } : {}),
      attributes: { [SPAN_ATTRIBUTES.outboxEventType]: String(record.type) },
    })
    const traceContext = record.kind === "internal" || record.traceContext !== undefined ? undefined : injectTraceContext(tracing, span)
    const prepared = {
      ...record,
      id: record.id || operation.services.idGenerator(),
      occurredAt: record.occurredAt ?? operation.services.clock.now(),
      ...(traceContext !== undefined ? { traceContext } : {}),
    }
    return { span, prepared }
  }
  if (sink.appendMany !== undefined) {
    // A sink with a batch form stages every record in one call; each record still gets its own span, ended with the batch.
    const staged = records.map(stage)
    try {
      await sink.appendMany(staged.map((entry) => entry.prepared))
    } catch (error) {
      for (const entry of staged) endSpanError(entry.span, error)
      throw error
    }
    for (const entry of staged) endSpanOk(entry.span)
    return
  }
  for (const record of records) {
    const { span, prepared } = stage(record)
    try {
      await sink.append(prepared)
      endSpanOk(span)
    } catch (error) {
      endSpanError(span, error)
      throw error
    }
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
  definition: StandardOperationDefinition<TInput, TResult>
  input: TInput
  run: (operation: InternalOperationRunContext, span?: SpanHandle) => Promise<{ input: TInput; result: TResult; operation: InternalOperationRunContext }>
  /** Whole-operation retry (the operation's `atomicity.retry`). */
  retry?: ResolvedTransactionRetry
  transactionOptions?: import("../persistence/provider").TransactionOptions
  grant?: ApplyGrant | undefined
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
  // No framework-registered effect can escape a rolled-back attempt: best-effort
  // effects only run after commit. External calls made directly by user code
  // are the operation author's responsibility, which is why retry is opt-in.
  //
  // `args.retry` (the operation's declared whole-operation retry) decides only
  // from the error's `classification`. Every attempt gets a fresh run context,
  // so the effect collector (outbox records, best-effort effects, commit
  // markers) and the nested-invocation tracker never carry state from a
  // failed attempt into the next one; audit records are rebuilt per attempt.
  const maxAttempts = args.retry?.maxAttempts ?? 1
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let callbackFailed = false
    const attemptContext = args.retry
      ? createOperationRunContext(args.operation, {
          operationId: args.operation.operationId,
          effectFailures: args.operation.effectFailures,
          ...(args.operation.correlationId !== undefined ? { correlationId: args.operation.correlationId } : {}),
        })
      : args.operation
    // One span per attempt, a child of the operation span.
    const transactionSpan = startSpan(args.operation.services.tracing, SPAN_NAMES.transaction, {
      kind: "internal",
      ...(args.operation.traceSpan !== undefined ? { parent: args.operation.traceSpan } : {}),
      attributes: {
        [SPAN_ATTRIBUTES.operationKey]: String(args.definition.key),
        [SPAN_ATTRIBUTES.operationKind]: args.definition.kind,
        ...(typeof args.provider.dialect === "string" ? { [SPAN_ATTRIBUTES.dialect]: args.provider.dialect } : {}),
      },
    })
    try {
      const committed = await args.provider.runInTransaction(async (scoped) => {
        const operation = attemptContext.withPersistence(scoped)
        try {
          return { operation, result: await args.run(operation, transactionSpan) }
        } catch (error) {
          callbackFailed = true
          throw error
        }
      }, transactionOptionsFor(args.provider, args.operation, args.definition.kind === "read"
        ? { ...args.transactionOptions, accessMode: "read only" }
        : args.grant ? { ...args.transactionOptions, isolationLevel: "serializable" } : args.transactionOptions))
      endSpanOk(transactionSpan)
      return committed
    } catch (error) {
      endSpanError(transactionSpan, error)
      attemptContext.dispose()
      if (args.retry === undefined || attempt >= maxAttempts || !isRetryableTransactionFailure(args.retry, error, callbackFailed)) throw error
      const delayMs = transactionRetryDelayMs(args.retry, attempt, args.operation.services.clock, args.operation.deadline)
      // Waiting would cross the deadline: surface the last failure now.
      if (delayMs === undefined) throw error
      emitTelemetry(args.operation.services.telemetry, { name: "operation.transaction.retry", severity: "warn", timestamp: args.operation.services.clock.now(), attributes: explicitlySafeTelemetryAttributes({ operationKey: args.definition.key, operationId: args.operation.operationId, attempt, nextAttempt: attempt + 1, maxAttempts, classification: (error as { classification: string }).classification, delayMs }) })
      await waitForRetry(delayMs, args.operation.signal, args.operation.services.clock)
    }
  }
  throw new ConfigurationError(`Transaction retry for ${args.definition.key} ran no attempt, so nothing executed. Fix: set transaction retry maxAttempts to at least 1.`)
}

/**
 * Bounds the database transaction by the operation's remaining deadline when
 * the provider can enforce it, so a hung statement cannot outlive the request.
 */
function transactionOptionsFor(provider: InteractiveTransactionProvider, operation: InternalOperationRunContext, options: import("../persistence/provider").TransactionOptions | undefined): import("../persistence/provider").TransactionOptions {
  // The run's signal and deadline always travel with the transaction, so an adapter that can cancel in flight can.
  const withIo = { ...options, io: mergeIoContext(options?.io, { signal: operation.signal, deadline: operation.deadline }) }
  if (provider.capabilities.transactionTimeouts !== true) return withIo
  const remaining = Math.floor(operation.deadline.expiresAt.getTime() - operation.services.clock.now().getTime())
  // Within what a database takes as a timeout: a deadline weeks ahead must not make the transaction fail.
  const deadlineMs = Math.min(2_147_483_647, Math.max(1, Number.isFinite(remaining) ? remaining : 1))
  const timeoutMs = options?.timeoutMs !== undefined ? Math.min(options.timeoutMs, deadlineMs) : deadlineMs
  return { ...withIo, timeoutMs }
}

function asArray<T>(value: T | T[] | undefined): T[] {
  if (!value) return []
  return Array.isArray(value) ? value : [value]
}
