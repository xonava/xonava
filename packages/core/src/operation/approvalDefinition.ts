import { ConfigurationError } from "../domain/errors"
import type { ExecutionIdentity } from "../domain/principal"
import type { RequestContext } from "../domain/requestContext"
import { toValidationSchema } from "../domain/schemaValidation"
import type { ValidationSchemaInput } from "../kernel/validation"
import type { AtomicBatchCheckCommand } from "../persistence/atomicBatchCommands"
import type { EntityDescriptor } from "../persistence/provider"
import type { PreparationOperationContext } from "./operationContext"

export const MAX_REQUIRED_APPROVALS = 10

/** Opaque: a row version, or any other string that changes when the target does. Only compared for equality. */
export type ApprovalTargetVersion = string | number

/** The record a proposal is about, as read when proposing and compared again when applying. */
export interface ApprovalTarget {
  readonly resourceType: string
  readonly resourceId: string
  readonly version: ApprovalTargetVersion
}

export interface SeparationOfDutiesArgs<TInput> {
  readonly proposer: ExecutionIdentity
  readonly approver: ExecutionIdentity
  readonly input: TInput
}

export interface OperationApprovalConfig<TInput> {
  /** An integer from 1 to 10, or a function of the validated input. Computed and stored when proposing. */
  readonly requiredApprovals: number | ((context: { readonly input: TInput; readonly request: RequestContext }) => number)
  /** How long a proposal may be approved and applied. */
  readonly expiresInMs: number
  /** Raise it when the meaning of the input or of the operation changes: older proposals are then refused at apply. */
  readonly definitionVersion: number
  /** Validates the input, when proposing and again when applying. Parsing its own output must give the same value. */
  readonly input: ValidationSchemaInput<TInput>
  /** Reads the target and its version. Runs when proposing and, inside the operation, when applying. */
  readonly capture: (args: { readonly input: TInput; readonly operation: PreparationOperationContext }) => Promise<ApprovalTarget> | ApprovalTarget
  /** Adds restrictions on who may approve; the proposer can never approve, whatever this returns. */
  readonly separationOfDuties?: (args: SeparationOfDutiesArgs<TInput>) => boolean | Promise<boolean>
  /**
   * Required for an operation that runs as an atomic batch: check commands that hold the captured version inside the
   * batch, one of them with the target's id and `expectedVersion`.
   */
  readonly batchGuard?: (args: { readonly input: TInput; readonly target: ApprovalTarget }) => readonly AtomicBatchCheckCommand[]
  /** Entities the operation writes. An input field named like one of their encrypted fields is refused without field encryption. */
  readonly writes?: readonly Pick<EntityDescriptor<unknown>, "name" | "fields">[]
}

const KEYS: readonly string[] = ["requiredApprovals", "expiresInMs", "definitionVersion", "input", "capture", "separationOfDuties", "batchGuard", "writes"]

export function assertRequiredApprovals(value: unknown, owner: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > MAX_REQUIRED_APPROVALS) throw new ConfigurationError(`${owner} requiredApprovals must be a whole number from 1 to ${MAX_REQUIRED_APPROVALS}. Fix: return or declare a number in that range.`)
  return value as number
}

export function validateApprovalConfig(definition: { readonly key: string; readonly kind: string; readonly approval?: unknown; readonly atomicity?: { readonly kind: string }; readonly commands?: unknown; readonly atomicBatch?: { readonly commands?: unknown } }): void {
  if (definition.approval === undefined) return
  const owner = `Operation ${definition.key} approval`
  const config = definition.approval as Record<string, unknown>
  if (typeof config !== "object" || config === null || Array.isArray(config)) throw new ConfigurationError(`${owner} is not an object. Fix: declare approval as { requiredApprovals, expiresInMs, definitionVersion, input, capture }.`)
  if (definition.kind !== "mutation") throw new ConfigurationError(`${owner} is declared on a read, and only a mutation has a change to hold. Fix: remove approval.`)
  for (const key of Object.keys(config)) if (!KEYS.includes(key)) throw new ConfigurationError(`${owner} has the unknown setting "${key}". Fix: use only ${KEYS.join(", ")}.`)
  if (typeof config.requiredApprovals !== "function") assertRequiredApprovals(config.requiredApprovals, owner)
  if (!Number.isSafeInteger(config.expiresInMs) || (config.expiresInMs as number) < 1) throw new ConfigurationError(`${owner} expiresInMs must be a positive whole number. Fix: set how long a proposal stays open, in milliseconds.`)
  if (!Number.isSafeInteger(config.definitionVersion) || (config.definitionVersion as number) < 1) throw new ConfigurationError(`${owner} definitionVersion must be a positive whole number. Fix: start at 1.`)
  if (typeof config.capture !== "function") throw new ConfigurationError(`${owner} has no capture function, so a changed target could not be noticed. Fix: declare capture({ input, operation }).`)
  if (typeof (toValidationSchema(config.input as ValidationSchemaInput) as { parseAsync?: unknown } | undefined)?.parseAsync !== "function") throw new ConfigurationError(`${owner} has no input schema, so a stored proposal could not be validated. Fix: declare input with a schema (Zod or Standard Schema).`)
  for (const name of ["separationOfDuties", "batchGuard"] as const) if (config[name] !== undefined && typeof config[name] !== "function") throw new ConfigurationError(`${owner} ${name} is not a function. Fix: declare it as a function, or remove it.`)
  if (config.writes !== undefined && !Array.isArray(config.writes)) throw new ConfigurationError(`${owner} writes is not a list. Fix: list the entity descriptors the operation writes.`)
  const batch = definition.atomicity?.kind === "atomic-batch" ? definition : definition.atomicBatch
  if (batch !== undefined) {
    if (batch.commands !== "semantic") throw new ConfigurationError(`${owner} needs semantic commands, because the state change must join the batch. Fix: declare commands: "semantic".`)
    if (config.batchGuard === undefined) throw new ConfigurationError(`${owner} runs as an atomic batch without batchGuard, so the target version could not be checked inside the batch. Fix: declare batchGuard returning checkCommand for the target.`)
  }
}
