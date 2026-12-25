import { ConfigurationError, ValidationError } from "../domain/errors"
import { assertAuditReasonConfig } from "../events/durability/auditReason"
import type { AtomicBatchOperationDefinition, OperationDefinition, StandardOperationDefinition } from "./operationDefinition"
import type { RuntimeCapability } from "../bootstrap/runtimeCapabilities"
import { cloneAndFreezeDefinition } from "../kernel/definitionIntegrity"
import { defineOperationDataAccess } from "./operationResources"
import { assertRevealableAuditFields, resolveAuditValueLimits } from "../events/durability/audit"
import { resolveOperationIdempotencyPolicy } from "./idempotencyPolicy"
import { resolveTransactionRetry } from "./transactionRetry"
import { validateApprovalConfig } from "./approvalDefinition"

const AUDIT_GUARANTEES = new Set(["atomic", "durable", "best-effort"])
const READ_EXPOSURES = ["internal", "protected", "public"] as const
const RUNTIME_CAPABILITIES = new Set<RuntimeCapability>(["deferredExecution", "objectStore", "cache"])

/**
 * Definitions this module already validated, cloned and deep-froze. A frozen definition cannot change, so validating it
 * again would reach the same verdict; `createOperation` validates once and every run reuses the result. A copy or a
 * spread of a validated definition is a different object, is not in the set and is validated in full.
 */
const validatedDefinitions = new WeakSet<object>()

export function validateOperationDefinition<TInput, TResult, TCommand>(
  definition: OperationDefinition<TInput, TResult, TCommand>,
): OperationDefinition<TInput, TResult, TCommand> {
  if (validatedDefinitions.has(definition)) return definition
  const validated = validateAndFreezeDefinition(definition)
  validatedDefinitions.add(validated)
  return validated
}

function validateAndFreezeDefinition<TInput, TResult, TCommand>(
  definition: OperationDefinition<TInput, TResult, TCommand>,
): OperationDefinition<TInput, TResult, TCommand> {
  if (!definition || typeof definition !== "object") {
    throw new ValidationError("Operation definition must be an object.")
  }
  if (typeof definition.key !== "string" || definition.key.trim().length === 0) {
    throw new ValidationError("Operation definition key must be non-empty.")
  }

  assertExecutionModeNotRemoved(definition)
  assertUnconstrainedCommandsRemoved(definition)
  assertCommandsStyle(definition)
  const kind = (definition as unknown as { kind?: unknown }).kind
  if (kind !== "read" && kind !== "mutation") {
    throw new ValidationError(`Invalid operation kind for operation ${definition.key}.`)
  }
  if (definition.securitySensitive !== undefined && typeof definition.securitySensitive !== "boolean") {
    throw new ValidationError(`Security-sensitive operation flag must be boolean for operation ${definition.key}.`)
  }
  if (definition.kind === "mutation") {
    if (!definition.authorization || typeof definition.authorization.authorize !== "function") {
      throw new ConfigurationError(`Mutation operation ${definition.key} requires authorization.`)
    }
    if (!hasRequiredAtomicity(definition.atomicity)) {
      throw new ConfigurationError(`Mutation operation ${definition.key} requires required atomicity.`)
    }
  }
  validateReadExposure(definition)
  resolveOperationIdempotencyPolicy(definition)
  if (definition.securitySensitive && (definition.kind !== "mutation" || !definition.authorization || !hasRequiredAtomicity(definition.atomicity))) {
    throw new ConfigurationError(`Security-sensitive operation ${definition.key} requires mutation authorization and required atomicity.`)
  }

  if (definition.audit !== undefined && (!definition.audit || typeof definition.audit !== "object" || Array.isArray(definition.audit))) throw new ValidationError("Audit configuration must be an object.")
  if (definition.audit?.required !== undefined && typeof definition.audit.required !== "boolean") throw new ValidationError("Audit required flag must be boolean.")
  if (definition.outbox !== undefined && (!definition.outbox || typeof definition.outbox !== "object" || typeof definition.outbox.required !== "boolean")) throw new ValidationError("Outbox configuration must declare a boolean required flag.")
  if ("atomicBatch" in definition && definition.atomicBatch !== undefined) {
    if (definition.kind !== "mutation" || definition.atomicity?.kind !== "standard" || definition.execution !== undefined) throw new ConfigurationError("Atomic-batch fallback refused: it cannot replace an explicit execution mode, because the two commit differently. Fix: remove the execution setting, or remove the atomicBatch fallback.")
    if (!definition.atomicBatch || typeof definition.atomicBatch.prepare !== "function") throw new ValidationError("Atomic-batch fallback requires prepare.")
    if ("unconstrainedCommands" in definition.atomicBatch) throw removedUnconstrainedCommands(definition.key)
    if ("commands" in definition.atomicBatch && (definition.atomicBatch as { commands?: unknown }).commands !== "semantic") throw new ConfigurationError(`Operation ${definition.key} atomic-batch fallback must declare commands: "semantic"`)
    if (definition.atomicity.transactionOptions !== undefined) throw new ConfigurationError("Atomic-batch fallback refused: it cannot enforce interactive transaction options, because a batch has no interactive transaction. Fix: remove atomicity.transactionOptions, or remove the atomicBatch fallback.")
    if (definition.audit?.auditGuarantee === "durable") throw new ConfigurationError("Atomic-batch fallback refused: it cannot enforce durable standard audit delivery. Fix: use the atomic audit guarantee, or remove the atomicBatch fallback.")
  }
  validateRuntimeCapabilities(definition)
  validateApprovalConfig(definition)
  // A hook that is not a function used to surface only at run time: a bad afterCommit as a post-commit failure on an
  // operation that had already committed.
  for (const name of ["before", "after", "afterCommit"] as const) {
    const hooks: unknown = (definition as unknown as Record<string, unknown>)[name]
    if (hooks === undefined) continue
    for (const hook of Array.isArray(hooks) ? hooks : [hooks]) assertFunction(`${name} hook`, hook)
  }
  if (definition.dataAccess !== undefined) {
    const access = defineOperationDataAccess(definition.dataAccess)
    if (definition.kind === "mutation") {
      const mutableSources = new Set(access.resources.filter(resource => resource.access === "write").map(resource => resource.source ?? access.datasourceKey))
      if (mutableSources.size > 1) throw new ConfigurationError(`Mutation operation ${definition.key} refused: it mutates more than one datasource; a local transaction cannot span datasources. Fix: split the work with a workflow or an event boundary.`)
    }
  }

  const atomicity = definition.atomicity
  if (atomicity === undefined) {
    validateExecution(definition.execution, definition.key, "none")
    assertFunction("execute", (definition as Partial<StandardOperationDefinition<TInput, TResult>>).execute)
    validateAuditAndOutbox(definition, "none")
    return cloneAndFreezeDefinition(definition)
  }

  if (typeof atomicity !== "object" || atomicity === null) {
    throw new ValidationError(`Invalid atomicity configuration for operation ${definition.key}.`)
  }

  if (atomicity.kind === "standard") {
    assertExactKeys(atomicity, ["kind", "mode", "transactionOptions", "retry", "savepoints"], `standard atomicity for operation ${definition.key}`)
    assertFunction("execute", (definition as Partial<StandardOperationDefinition<TInput, TResult>>).execute)
    if (!["none", "preferred", "required"].includes(atomicity.mode)) {
      throw new ValidationError(`Invalid standard atomicity mode for operation ${definition.key}.`)
    }
    validateTransactionOptions(atomicity.transactionOptions, definition.key)
    if (atomicity.retry !== undefined) {
      resolveTransactionRetry(atomicity.retry, definition.key)
      if (atomicity.mode !== "required") throw new ConfigurationError(`Transaction retry requires required atomicity for operation ${definition.key}.`)
      if ("atomicBatch" in definition && definition.atomicBatch !== undefined) throw new ConfigurationError(`Operation ${definition.key} refused: transaction retry is combined with an atomic-batch fallback, which has no interactive transaction to replay. Fix: remove atomicBatch, or remove the retry setting.`)
    }
    if (atomicity.savepoints !== undefined) {
      if (typeof atomicity.savepoints !== "boolean") throw new ValidationError(`atomicity.savepoints must be a boolean for operation ${definition.key}.`)
      if (atomicity.savepoints) {
        if (definition.kind !== "mutation") throw new ConfigurationError(`Operation ${definition.key} refused: it declares atomicity.savepoints but is not a mutation, and only mutations have writes to roll back. Fix: remove atomicity.savepoints.`)
        if (atomicity.mode !== "required") throw new ConfigurationError(`Operation ${definition.key} refused: atomicity.savepoints needs required atomicity, because a savepoint lives inside a transaction. Fix: declare atomicity mode "required", or remove atomicity.savepoints.`)
        if ("atomicBatch" in definition && definition.atomicBatch !== undefined) throw new ConfigurationError(`Operation ${definition.key} refused: atomicity.savepoints is combined with an atomic-batch fallback, which has no transaction to hold a savepoint. Fix: remove atomicBatch, or remove atomicity.savepoints.`)
      }
    }
    validateExecution(definition.execution, definition.key, atomicity.mode)
    validateAuditAndOutbox(definition, atomicity.mode)
    return cloneAndFreezeDefinition(definition)
  }

  if (atomicity.kind !== "atomic-batch") {
    throw new ValidationError(`Invalid atomicity kind for operation ${definition.key}.`)
  }
  if (definition.execution !== undefined) {
    throw new ConfigurationError(`Operation ${definition.key} refused: an execution mode is combined with atomic-batch atomicity, and a batch has no interactive transaction. Fix: remove the execution setting, or use standard atomicity.`)
  }
  if ("retry" in atomicity) throw new ConfigurationError(`Operation ${definition.key} refused: transaction retry needs an interactive transaction, which an atomic batch lacks. Fix: remove the retry setting, or use standard atomicity.`)
  assertExactKeys(atomicity, ["kind"], `atomic-batch atomicity for operation ${definition.key}`)
  const batch = definition as AtomicBatchOperationDefinition<TInput, TResult, TCommand>
  if (batch.kind !== "mutation") {
    throw new ConfigurationError(`Atomic-batch operation ${definition.key} must be a mutation.`)
  }
  if (!batch.authorization || typeof batch.authorization.authorize !== "function") {
    throw new ConfigurationError(`Atomic-batch mutation ${definition.key} requires authorization.`)
  }
  assertFunction("prepare", batch.prepare)
  if ("execute" in batch) {
    throw new ConfigurationError(`Atomic-batch operation ${definition.key} refused: it defines execute, but a batch is driven by prepare. Fix: replace execute with atomicBatch.prepare.`)
  }
  if (batch.outbox?.required !== undefined && batch.outbox.required !== true) {
    throw new ValidationError(`Atomic-batch outbox configuration is invalid for operation ${definition.key}.`)
  }
  validateAuditAndOutbox(definition, "atomic-batch")
  return cloneAndFreezeDefinition(definition)
}

/**
 * `execution: { kind: "retryable-transaction" }` was removed in 0.5.0. A definition that still declares it is refused (a runtime
 * check for JavaScript callers; the type is gone for TypeScript ones) with the replacement named, before any other validation.
 */
function assertExecutionModeNotRemoved(definition: { readonly key: string }): void {
  const execution = (definition as { execution?: unknown }).execution
  if (typeof execution !== "object" || execution === null || (execution as { kind?: unknown }).kind !== "retryable-transaction") return
  throw new ConfigurationError(`Operation ${definition.key} uses execution { kind: "retryable-transaction" }, which was removed in 0.5.0. Fix: declare atomicity: { kind: "standard", mode: "required", retry: { maxAttempts, on } } instead.`)
}

/**
 * 0.5.0: a read declares how far it may be reached, so a missing authorizer can no longer silently mean "public".
 * A mutation never declares an exposure (it always requires authorization).
 */
function validateReadExposure(definition: { readonly key: string; readonly kind: "read" | "mutation"; readonly authorization?: { readonly authorize?: unknown } }): void {
  const exposure = (definition as { exposure?: unknown }).exposure
  if (definition.kind === "mutation") {
    if ("exposure" in definition) throw new ConfigurationError(`Mutation operation ${definition.key} must not declare exposure: a mutation always requires authorization.`)
    return
  }
  if (typeof exposure !== "string" || !(READ_EXPOSURES as readonly string[]).includes(exposure)) {
    throw new ConfigurationError(`Read operation ${definition.key} must declare exposure as one of ${READ_EXPOSURES.map(value => JSON.stringify(value)).join(", ")}.`)
  }
  if (exposure === "protected" && (!definition.authorization || typeof definition.authorization.authorize !== "function")) {
    throw new ConfigurationError(`Read operation ${definition.key} declares exposure "protected" and requires authorization.`)
  }
}

function validateExecution(execution: unknown, operationKey: string, mode: string): void {
  if (execution === undefined) return
  if (typeof execution !== "object" || execution === null) throw new ValidationError(`Invalid execution configuration for operation ${operationKey}.`)
  const candidate = execution as Record<string, unknown>
  if (candidate.kind === "transaction") {
    assertExactKeys(candidate, ["kind"], `execution for operation ${operationKey}`)
    if (mode === "none") throw new ConfigurationError(`Transaction execution requires transactional atomicity for operation ${operationKey}.`)
    return
  }
  throw new ValidationError(`Invalid execution kind for operation ${operationKey}.`)
}

function validateAuditAndOutbox<TInput, TResult, TCommand>(
  definition: OperationDefinition<TInput, TResult, TCommand>,
  atomicity: "none" | "preferred" | "required" | "atomic-batch",
): void {
  const audit = definition.audit
  if (audit) {
    if (!nonEmpty(audit.action) || !nonEmpty(audit.resourceType) || typeof audit.resolveResourceId !== "function") {
      throw new ValidationError(`Audit configuration is incomplete for operation ${definition.key}.`)
    }
    resolveAuditValueLimits(audit.valueLimits, `Operation ${definition.key}`)
    assertAuditReasonConfig(audit, `Operation ${definition.key}`)
    assertRevealableAuditFields(audit.fieldClassification, `Operation ${definition.key}`)
    if (audit.auditGuarantee !== undefined && !AUDIT_GUARANTEES.has(audit.auditGuarantee)) {
      throw new ValidationError(`Invalid audit guarantee for operation ${definition.key}.`)
    }
    if (audit.fallbackAuditGuarantee !== undefined && audit.fallbackAuditGuarantee !== "best-effort") {
      throw new ValidationError(`Invalid fallback audit guarantee for operation ${definition.key}.`)
    }
    if (audit.link !== undefined && audit.link !== "deferred" && audit.link !== "transaction") {
      throw new ValidationError(`Invalid audit link mode for operation ${definition.key}.`)
    }
    if (audit.link === "transaction" && (audit.auditGuarantee !== "atomic" || audit.fallbackAuditGuarantee !== undefined)) {
      throw new ConfigurationError(`Operation ${definition.key} refused: audit.link "transaction" links the record with the business write, which only an atomic audit without a fallback does. Fix: declare auditGuarantee "atomic" and no fallbackAuditGuarantee, or remove audit.link.`)
    }
    if (audit.required === true && (audit.auditGuarantee === undefined || audit.auditGuarantee === "best-effort" || audit.fallbackAuditGuarantee === "best-effort")) {
      throw new ConfigurationError(`Operation ${definition.key} refused: required audit cannot use best-effort delivery, which can drop entries. Fix: use an atomic or durable audit guarantee, or set audit.required to false.`)
    }
    if (audit.auditGuarantee === "atomic" && atomicity !== "required" && atomicity !== "atomic-batch") {
      throw new ConfigurationError(`Operation ${definition.key} refused: an atomic audit guarantee requires required atomicity, which the operation lacks. Fix: declare atomicity mode "required", or choose another audit guarantee.`)
    }
    if (audit.auditGuarantee === "durable" && atomicity !== "required" && audit.fallbackAuditGuarantee !== "best-effort") {
      throw new ConfigurationError(`Durable audit requires required standard atomicity for operation ${definition.key}.`)
    }
  }
  if (definition.outbox?.required && atomicity !== "required" && atomicity !== "atomic-batch") {
    throw new ConfigurationError(`Required outbox requires required atomicity for operation ${definition.key}.`)
  }
}

function hasRequiredAtomicity(atomicity: OperationDefinition<unknown, unknown, unknown>["atomicity"]): boolean {
  return atomicity?.kind === "atomic-batch" || (atomicity?.kind === "standard" && atomicity.mode === "required")
}

function validateTransactionOptions(options: unknown, operationKey: string): void {
  if (options === undefined) return
  if (typeof options !== "object" || options === null) {
    throw new ValidationError(`Invalid transaction options for operation ${operationKey}.`)
  }
  assertExactKeys(options, ["isolationLevel", "accessMode", "timeoutMs"], `transaction options for operation ${operationKey}`)
  const candidate = options as { isolationLevel?: unknown; accessMode?: unknown; timeoutMs?: unknown }
  if (candidate.timeoutMs !== undefined && (!Number.isSafeInteger(candidate.timeoutMs) || (candidate.timeoutMs as number) < 1 || (candidate.timeoutMs as number) > 3_600_000)) {
    throw new ValidationError(`Transaction timeoutMs must be an integer from 1 to 3600000 for operation ${operationKey}.`)
  }
  if (candidate.isolationLevel !== undefined && !["read committed", "repeatable read", "serializable"].includes(candidate.isolationLevel as string)) {
    throw new ValidationError(`Invalid transaction isolation level for operation ${operationKey}.`)
  }
  if (candidate.accessMode !== undefined && !["read only", "read write"].includes(candidate.accessMode as string)) {
    throw new ValidationError(`Invalid transaction access mode for operation ${operationKey}.`)
  }
}

function validateRuntimeCapabilities<TInput, TResult, TCommand>(
  definition: OperationDefinition<TInput, TResult, TCommand>,
): void {
  const capabilities = definition.requiredRuntimeCapabilities
  if (capabilities === undefined) return
  if (!Array.isArray(capabilities)) {
    throw new ValidationError(`Runtime capabilities must be an array for operation ${definition.key}.`)
  }
  const seen = new Set<string>()
  for (const capability of capabilities) {
    if (typeof capability !== "string" || !RUNTIME_CAPABILITIES.has(capability as RuntimeCapability)) {
      throw new ValidationError(`Invalid runtime capability for operation ${definition.key}.`)
    }
    if (seen.has(capability)) {
      throw new ValidationError(`Duplicate runtime capability for operation ${definition.key}.`)
    }
    seen.add(capability)
  }
}

function assertExactKeys(value: object, allowed: string[], description: string): void {
  const allowedKeys = new Set(allowed)
  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) throw new ValidationError(`Unknown property "${key}" in ${description}.`)
  }
}

function assertFunction(name: string, value: unknown): asserts value is (...args: never[]) => unknown {
  if (typeof value !== "function") throw new ValidationError(`Operation ${name} must be a function.`)
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

/** `unconstrainedCommands` (0.5.0) acknowledged opaque commands under strict authority. It is gone; semantic commands replace it. */
function removedUnconstrainedCommands(key: string): ConfigurationError {
  return new ConfigurationError(`Operation ${key} declares unconstrainedCommands, which was removed in 0.6.0. Fix: remove it and declare commands: "semantic" so an authorization plan constrains the commands (build them with insertCommand, updateCommand and deleteCommand), or create the operation context with requireMutationPlan: false to keep an opaque batch.`)
}

function assertUnconstrainedCommandsRemoved(definition: { readonly key: string }): void {
  if ("unconstrainedCommands" in definition) throw removedUnconstrainedCommands(definition.key)
}

/**
 * `commands: "semantic"` selects the closed command union that an authorization plan can constrain. It is accepted
 * only on atomic-batch mutations.
 */
function assertCommandsStyle(definition: { readonly key: string; readonly kind?: unknown; readonly atomicity?: unknown }): void {
  if (!("commands" in definition)) return
  const value = (definition as { commands?: unknown }).commands
  if (value !== "semantic") throw new ConfigurationError(`commands must be "semantic" for operation ${definition.key}.`)
  const atomicity = definition.atomicity as { kind?: unknown } | undefined
  if (definition.kind !== "mutation" || atomicity?.kind !== "atomic-batch") {
    throw new ConfigurationError(`Operation ${definition.key} refused: commands: "semantic" is only allowed on atomic-batch mutation operations. Fix: remove commands, or make the operation an atomic-batch mutation.`)
  }
}
