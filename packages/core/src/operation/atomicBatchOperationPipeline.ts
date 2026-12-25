import { registerFrameworkCommandStage } from "./frameworkCommands"
import { runAfterHooks, runBeforeHooks } from "./hooks"
import { runAfterCommitHooks } from "./hooks"
import { assertRequestBoundToOperation, captureOperationExecutionAuthority, createAuthorizationOperationContext, createPreparationOperationContext, createPostCommitOperationContext, createRepresentationContext, type PostCommitContext } from "./operationContext"
import type { InternalOperationRunContext } from "./operationRunContext"
import type { AtomicBatchOperationDefinition, AtomicBatchPreparationContext } from "./operationDefinition"
import { resolveAuditValueLimits, sanitizeAuditValue } from "../events/durability/audit"
import { resolveAuditReason } from "../events/durability/auditReason"
import { requireRuntimeCapability } from "../bootstrap/runtimeCapabilities"
import type { AtomicBatchItem, AtomicBatchItemResult, AtomicBatchPlan, AtomicBatchProvider, TenantScopedAtomicBatchPlan, TenantScopedAtomicBatchProvider } from "../persistence/provider"
import { isTenantScopedPersistenceProvider, supportsAtomicBatch, supportsTenantScopedAtomicBatch } from "../persistence/provider"
import { auditCommand, cacheGenerationCommand, idempotencyCommitCommand, normalizeAtomicBatchCommand, outboxCommand, supportsSemanticAtomicBatch, type AtomicBatchCommand, type AtomicBatchCommandResult, type SemanticAtomicBatchProvider } from "../persistence/atomicBatchCommands"
import { AuditActorMissingError, ConfigurationError } from "../domain/errors"
import { assertExecutionActive } from "./deadline"
import { approvalAuditMetadata, isApprovalServiceDefinition, type ApplyGrant } from "./applyGrant"
import { createApprovalGuardedPersistenceProvider, hasApplicationApprovalEntities, hasApprovalProtectedEntities, isApprovalProtectedEntity, refuseApprovalWrite } from "./approvalEntities"
import { ioBindingOf } from "./ioGuard"
import { applyAuthorizationPlanToResult, assertAtomicBatchPlanSupported, authorizeOperation, constrainSemanticCommands } from "./authorizationPlanEnforcement"
import { reportCommittedEffectFailure } from "./committedEffectFailure"
import { injectTraceContext } from "../telemetry/tracing"

export interface CommittedEffectErrorContext {
  operationId?: string
  correlationId?: string
  result?: unknown
}

export class OperationCommittedEffectError extends Error {
  readonly committed = true
  readonly failures: readonly unknown[]
  readonly operationId?: string
  readonly correlationId?: string
  readonly result?: unknown
  override readonly cause: unknown

  constructor(message: string, cause: unknown, failures: readonly unknown[] = [cause], context: CommittedEffectErrorContext = {}) {
    super(message, { cause })
    this.name = "OperationCommittedEffectError"
    this.cause = cause
    this.failures = failures
    if (context.operationId !== undefined) this.operationId = context.operationId
    if (context.correlationId !== undefined) this.correlationId = context.correlationId
    if (context.result !== undefined) this.result = context.result
  }
}

export async function runAtomicBatchOperation<TInput, TResult, TCommand>(args: {
  operation: InternalOperationRunContext
  definition: AtomicBatchOperationDefinition<TInput, TResult, TCommand>
  input: TInput
  onBusinessResult?: (result: TResult, operation: PostCommitContext) => Promise<void>
  /** Invoked by another operation: the request's route is bound to the root operation. */
  nested?: boolean
  /** The consumed grant of an operation that declares `approval`. */
  grant?: ApplyGrant
}): Promise<TResult> {
  assertExecutionActive(args.operation.signal, args.operation.deadline, args.operation.services.clock)
  if (args.nested !== true) assertRequestBoundToOperation(args.operation, args.definition.key)
  const provider = args.operation.persistence
  const reason = resolveAuditReason(args.definition.audit, args.input, args.operation.auditSanitizer)
  for (const capability of args.definition.requiredRuntimeCapabilities ?? []) requireRuntimeCapability(args.operation.runtimeCapabilities, capability)
  const semantic = args.definition.commands === "semantic"
  if (args.definition.audit?.link === "transaction" && provider.capabilities?.auditInlineLink !== true) throw new ConfigurationError(`Audit "${args.definition.audit.action}" refused: it asks for linking in the batch and the provider does not link. Fix: give the provider an audit sealer and the inline chain tables, or remove audit.link.`)
  // A semantic batch is handed to the provider's semantic port, so the provider need not (and may not) offer the opaque one.
  if (semantic) {
    if (!supportsSemanticAtomicBatch(provider)) throw new ConfigurationError(`Operation ${args.definition.key} declares commands: "semantic" and requires a persistence provider with the semanticAtomicBatch capability.`)
    if (isTenantScopedPersistenceProvider(provider) && operationTenantId(args.operation) !== provider.tenantId) {
      throw new ConfigurationError(`Operation ${args.definition.key} refused: its tenant does not match the persistence provider, so rows of another tenant could be written. Fix: run the operation with persistence scoped to the request tenant.`)
    }
  }
  if (!semantic && !supportsAtomicBatch(provider)) throw new ConfigurationError(`Operation ${args.definition.key} refused: it is an atomic batch and its persistence provider does not support atomic batches. Fix: bind a provider with atomic-batch support (for example the D1 adapter), or declare standard atomicity.`)
  const tenantScoped = !semantic && supportsTenantScopedAtomicBatch(provider)
  if (!semantic && provider.capabilities.atomicBatchScope === "tenant-scoped" && !tenantScoped) {
    throw new ConfigurationError(`Operation ${args.definition.key} requires a complete tenant-scoped persistence capability.`)
  }
  if (tenantScoped) {
    if (operationTenantId(args.operation) !== provider.tenantId) {
      throw new ConfigurationError(`Operation ${args.definition.key} refused: its tenant does not match the persistence provider, so rows of another tenant could be written. Fix: run the operation with persistence scoped to the request tenant.`)
    }
  }
    // Atomic fallback has no transaction around lifecycle hooks. Keep hooks
    // pure with respect to ordinary persistence; commands and outbox records
    // are still collected and committed by executeAtomicBatch below.
    const operation = args.operation
    const grant = args.grant
    const unguarded = grant !== undefined || isApprovalServiceDefinition(args.definition)
    const guarded = (view: InternalOperationRunContext): InternalOperationRunContext => unguarded || !hasApprovalProtectedEntities() ? view : view.withPersistence(createApprovalGuardedPersistenceProvider(view.persistence))
  let postCommitOperation: InternalOperationRunContext | undefined
  try {
    if (args.definition.kind === "mutation" && (!args.definition.authorization || typeof args.definition.authorization.authorize !== "function")) {
      throw new ConfigurationError(`Atomic-batch mutation ${args.definition.key} requires authorization.`)
    }
    // Strict mode (the default): opaque atomic-batch commands cannot be constrained by an authorization plan, so they
    // are refused before the authorizer runs. Semantic commands are the replacement.
    if (!semantic && operation.requireMutationPlan) {
      throw new ConfigurationError(`Atomic-batch mutation ${args.definition.key} cannot run under strict mutation authority (requireMutationPlan, the default) with opaque commands: no authorization plan can constrain them. Fix: declare commands: "semantic" and build the commands with insertCommand, updateCommand and deleteCommand, or create the operation context with requireMutationPlan: false to keep the opaque style.`)
    }
    // A semantic batch is constrained by its plan, so strict authority is enforced here: an allowed mutation must carry a plan.
    const authorizationPlan = await authorizeOperation({ operation: createAuthorizationOperationContext(operation), definition: args.definition, input: args.input, requireMutationPlan: semantic && operation.requireMutationPlan })
    if (!semantic) assertAtomicBatchPlanSupported(authorizationPlan, args.definition.key)
    assertExecutionActive(operation.signal, operation.deadline, operation.services.clock)
    if (grant) await grant.precondition(createPreparationOperationContext(guarded(operation)))
    const input = await runBeforeHooks({ operation: createPreparationOperationContext(guarded(operation)), input: args.input, ...(args.definition.before !== undefined ? { hooks: args.definition.before } : {}) })
    assertExecutionActive(operation.signal, operation.deadline, operation.services.clock)
    if (args.definition.audit && args.definition.audit.required !== false && !operation.request?.identity.actor) throw new AuditActorMissingError(`Audit "${args.definition.audit.action}" refused: the request has no actor to attribute the entry to. Fix: authenticate the request, or set audit.required to false.`)
    const commands: TCommand[] = []
    const preparationOperation: AtomicBatchPreparationContext<TCommand> = {
      operationId: operation.operationId,
      ...(operation.correlationId !== undefined ? { correlationId: operation.correlationId } : {}),
      ...(operation.request !== undefined ? { request: operation.request } : {}),
      services: operation.services,
      signal: operation.signal,
      deadline: operation.deadline,
      addCommand: (command) => { commands.push(command) },
      addOutboxRecord: (record) => operation.addOutboxRecord(record),
      addDurableEffect: (entry) => operation.addDurableEffect(entry),
      addBestEffortEffect: (name, execute) => operation.addBestEffortEffect(name, execute),
      addEffect: (effect) => operation.addEffect(effect),
      captureExecutionAuthority: (captureArgs) => captureOperationExecutionAuthority(operation, authorizationPlan, captureArgs),
    }
    if (semantic) registerFrameworkCommandStage(preparationOperation, (staged) => { operation.effects.registerCommitMarker({ name: "framework-commands", commands: () => staged }) })
    const prepared = await args.definition.prepare({ operation: preparationOperation, input })
    assertExecutionActive(operation.signal, operation.deadline, operation.services.clock)
    assertPreparedBatch(args.definition.key, prepared)
    commands.push(...prepared.commands)
    // Semantic commands are re-validated here (a hand-built or mutated value never reaches the provider) and then
    // constrained by the plan before anything else joins the batch.
    const normalized = semantic ? commands.map((command) => normalizeAtomicBatchCommand(command)) : []
    if (!unguarded) {
      for (const command of normalized) if ((command.kind === "insert" || command.kind === "update" || command.kind === "delete") && isApprovalProtectedEntity(command.entity)) refuseApprovalWrite(command.entity.name)
      // An opaque command cannot be inspected for the entity it writes.
      if (!semantic && commands.length > 0 && hasApplicationApprovalEntities()) refuseApprovalWrite("an opaque batch command")
    }
    const guardCommands = grant?.guard ?? []
    const semanticCommands: AtomicBatchCommand[] = semantic
      ? [...constrainSemanticCommands([...guardCommands, ...normalized], authorizationPlan)]
      : []
    const items: AtomicBatchItem<TCommand>[] = semantic ? [] : commands.map((command) => ({ kind: "command", command }))
    // The atomic audit must be derivable from deterministic pre-commit command
    // state. A post-state row cannot exist until after the batch commits.
    if (args.definition.audit) {
      const audit = args.definition.audit
      const actor = operation.request?.identity.actor
      if (actor) {
        const limits = resolveAuditValueLimits(audit.valueLimits, `Operation ${args.definition.key}`)
        const sanitize = (value: unknown) => sanitizeAuditValue(value, { sanitizer: operation.auditSanitizer, classifications: audit.fieldClassification, limits })
        const resourceId = audit.resolveResourceId({ input, result: prepared.result })
        const record = {
          id: operation.services.idGenerator(),
          occurredAt: operation.services.clock.now(),
          actor,
          action: audit.action,
          resourceType: audit.resourceType,
          resourceId,
          ...approvalAuditMetadata(args.definition, grant, resourceId),
          tenantId: operation.request?.scope.kind === "tenant" ? operation.request.scope.tenantId : null,
          oldValue: audit.extractOldValue ? sanitize(audit.extractOldValue({ input }) ?? {}) as Record<string, unknown> : null,
          newValue: audit.extractNewValue
            ? sanitize(audit.extractNewValue({ input, result: prepared.result }) ?? {}) as Record<string, unknown>
            : null,
          ...(reason !== undefined ? { reason } : {}),
          ...(audit.link === "transaction" ? { link: audit.link } : {}),
        }
        if (semantic) semanticCommands.push(auditCommand(record))
        else items.push({ kind: "audit", record })
      }
    }
    // A batch commits its outbox records in one provider call, so there is no per-record append span: durable records carry the operation span's context.
    const batchTraceContext = operation.outboxRecords.some((record) => record.kind !== "internal" && record.traceContext === undefined) ? injectTraceContext(operation.services.tracing, operation.traceSpan) : undefined
    const outboxRecords = operation.outboxRecords.map((record) => ({ ...record, id: record.id || operation.services.idGenerator(), occurredAt: record.occurredAt ?? operation.services.clock.now(), ...(batchTraceContext !== undefined && record.kind !== "internal" && record.traceContext === undefined ? { traceContext: batchTraceContext } : {}) }))
    if (semantic) semanticCommands.push(...outboxRecords.map((record) => outboxCommand(record)))
    else items.push(...outboxRecords.map((record): AtomicBatchItem<TCommand> => ({ kind: "outbox", record })))
    // Close the pre-commit effect collector before the irreversible commit. Any
    // transactional/outbox registration after this point is a hard error rather
    // than silently discarded work.
    const pendingEffects = operation.takePreCommitEffects()
    // Durable commit obligations assert exclusive ownership immediately before
    // the atomic batch executes. A lost fence aborts before anything commits,
    // and self-contained markers join the batch so they are atomic with it.
    for (const marker of operation.commitMarkers) {
      await marker.fence?.(operation.persistence)
      const batchItem = await marker.batchItem?.(prepared.result)
      if (batchItem) {
        if (semantic) semanticCommands.push(markerCommand(args.definition.key, batchItem))
        else items.push(batchItem as AtomicBatchItem<TCommand>)
      }
      if (semantic && marker.commands) semanticCommands.push(...await marker.commands(prepared.result))
    }
    assertExecutionActive(operation.signal, operation.deadline, operation.services.clock)
    let commandResults: unknown[]
    let itemResults: unknown
    // The batch is the one I/O call that writes, so it carries the run's signal and deadline: an expired or aborted run never sends it.
    const io = ioBindingOf(operation).io
    if (semantic) {
      // Final count: prepared commands, audit, outbox and commit markers. Checked before the provider is called.
      const maximum = provider.capabilities.maxBatchItems
      if (maximum !== undefined && semanticCommands.length > maximum) {
        throw new ConfigurationError(`Atomic batch refused: it holds ${semanticCommands.length} commands and the limit is ${maximum}. Fix: split the work into smaller batches, or raise maxBatchItems.`, { limit: "maxBatchItems", actual: semanticCommands.length, maximum })
      }
      itemResults = await (provider as SemanticAtomicBatchProvider).executeSemanticAtomicBatch(Object.freeze(semanticCommands), io)
    } else {
      const plan: AtomicBatchPlan<TCommand> = { items }
      itemResults = tenantScoped
        ? await (provider as TenantScopedAtomicBatchProvider<TCommand>).executeAtomicBatch({
          ...plan,
        } satisfies TenantScopedAtomicBatchPlan<TCommand>, io)
        : await (provider as AtomicBatchProvider<TCommand>).executeAtomicBatch(plan, io)
    }
    try {
      commandResults = semantic
        ? validateSemanticBatchResults(semanticCommands, itemResults, guardCommands.length, commands.length)
        : validateBatchResults(args.definition.key, items, itemResults)
    } catch (error) {
      throw new OperationCommittedEffectError(`Operation ${args.definition.key} committed, but the persistence provider returned incomplete or malformed batch results.`, error, [error], { operationId: operation.operationId, ...(operation.correlationId !== undefined ? { correlationId: operation.correlationId } : {}) })
    }
    try {
      await prepared.verify?.({ result: prepared.result, commandResults })
    } catch (error) {
      throw new OperationCommittedEffectError(`Operation ${args.definition.key} committed, but result verification failed.`, error, [error], { operationId: operation.operationId, ...(operation.correlationId !== undefined ? { correlationId: operation.correlationId } : {}) })
    }
    // The generic after hooks are representation/enrichment and must only run
    // after the batch has committed so they can observe committed state.
    let finalResult: TResult
    try {
      finalResult = await runAfterHooks({ operation: createRepresentationContext(operation), input, result: prepared.result, ...(args.definition.after !== undefined ? { hooks: args.definition.after } : {}) })
    } catch (error) {
      // The batch has committed but there is no correct representation to
      // return. Callers must treat OperationCommittedEffectError as committed
      // and MUST NOT retry the mutation.
      reportCommittedEffectFailure(operation, "after", "hooks", error)
      throw new OperationCommittedEffectError(`Operation ${args.definition.key} committed, but a post-commit hook failed.`, error, [error], { operationId: operation.operationId, ...(operation.correlationId !== undefined ? { correlationId: operation.correlationId } : {}), result: prepared.result })
    }
    // The atomic provider has committed the command, audit, and outbox items.
    const restrictedOperation = operation.withPersistence(operation.persistence)
    postCommitOperation = restrictedOperation
    const postCommitContext = createPostCommitOperationContext(restrictedOperation)
    // Same post-commit contract as the standard pipeline: best-effort work is
    // reported, never thrown, because the mutation has already committed.
    // The prepared effects were admitted (capability and budget) when they
    // were registered; re-queueing them never re-checks either.
    try {
      restrictedOperation.effects.restoreDeferredEffects(pendingEffects.bestEffortEffects)
    } catch (error) {
      reportCommittedEffectFailure(restrictedOperation, "bestEffort", "restore", error)
    }
    try {
      await args.onBusinessResult?.(finalResult, postCommitContext)
    } catch (error) {
      reportCommittedEffectFailure(operation, "onBusinessResult", "business-result", error)
    }
    for (const hook of asArray(args.definition.afterCommit)) {
      try {
        await runAfterCommitHooks({ operation: postCommitContext, input, result: finalResult, hooks: hook })
      } catch (error) {
        reportCommittedEffectFailure(restrictedOperation, "afterCommit", "hooks", error)
      }
    }
    await runPendingEffects(restrictedOperation, postCommitContext)
    return applyAuthorizationPlanToResult(authorizationPlan, finalResult, operation.maskingKey !== undefined ? { maskingKey: operation.maskingKey } : {})
  } finally {
    postCommitOperation?.dispose()
    operation.dispose()
  }
}

function operationTenantId(operation: InternalOperationRunContext): string | undefined {
  return operation.request?.scope.kind === "tenant" ? operation.request.scope.tenantId : undefined
}

function assertPreparedBatch<TCommand, TResult>(
  key: string,
  prepared: unknown,
): asserts prepared is {
  commands: readonly TCommand[]
  result: TResult
  verify?: (args: { result: TResult; commandResults: readonly unknown[] }) => unknown
} {
  if (typeof prepared !== "object" || prepared === null) {
    throw new ConfigurationError(`Atomic operation ${key} prepare must return a prepared batch.`)
  }
  const candidate = prepared as { commands?: unknown; result?: unknown; verify?: unknown }
  if (!Array.isArray(candidate.commands) || !Object.prototype.hasOwnProperty.call(candidate, "result")) {
    throw new ConfigurationError(`Atomic operation ${key} prepare must return commands and a result.`)
  }
  if (candidate.verify !== undefined && typeof candidate.verify !== "function") {
    throw new ConfigurationError(`Atomic operation ${key} prepare.verify must be a function when provided.`)
  }
}

function validateBatchResults(
  key: string,
  items: readonly AtomicBatchItem[],
  results: unknown,
): unknown[] {
  if (!Array.isArray(results) || results.length !== items.length) {
    throw new Error(`Expected ${items.length} results for ${items.length} atomic batch items.`)
  }
  const commandResults: unknown[] = []
  for (const [index, item] of items.entries()) {
    const result: unknown = results[index]
    if (!isAtomicBatchItemResult(result) || result.kind !== item.kind) {
      throw new Error(`Atomic batch result at index ${index} does not match the submitted ${item.kind} item.`)
    }
    if (item.kind === "command") commandResults.push(result.result)
  }
  return commandResults
}

/** Marker items (idempotency receipt, cache generation) become semantic commands; an opaque adapter item cannot. */
function markerCommand(key: string, item: AtomicBatchItem<unknown>): AtomicBatchCommand {
  if (item.kind === "idempotency") return idempotencyCommitCommand(item.commit)
  if (item.kind === "cache-generation") return cacheGenerationCommand(item.tag)
  throw new ConfigurationError(`Semantic atomic-batch operation ${key} refused: it carries an opaque ${item.kind} commit marker that no authorization plan can constrain. Fix: stage it with the semantic command for ${item.kind}.`)
}

function validateSemanticBatchResults(commands: readonly AtomicBatchCommand[], results: unknown, skipped: number, preparedCount: number): unknown[] {
  if (!Array.isArray(results) || results.length !== commands.length) {
    throw new Error(`Expected ${commands.length} results for ${commands.length} atomic batch commands.`)
  }
  for (const [index, command] of commands.entries()) {
    const result: unknown = results[index]
    if (typeof result !== "object" || result === null || (result as AtomicBatchCommandResult).kind !== command.kind || !Object.prototype.hasOwnProperty.call(result, "result")) {
      throw new Error(`Atomic batch result at index ${index} does not match the submitted ${command.kind} command.`)
    }
  }
  return results.slice(skipped, skipped + preparedCount).map((result: AtomicBatchCommandResult) => result.result)
}

function isAtomicBatchItemResult(value: unknown): value is AtomicBatchItemResult {
  if (typeof value !== "object" || value === null) return false
  const candidate = value as { kind?: unknown }
  return (candidate.kind === "command" || candidate.kind === "audit" || candidate.kind === "outbox" || candidate.kind === "cache-generation" || candidate.kind === "idempotency") &&
    Object.prototype.hasOwnProperty.call(value, "result")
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

function asArray<T>(value: T | T[] | undefined): T[] {
  if (!value) return []
  return Array.isArray(value) ? value : [value]
}
