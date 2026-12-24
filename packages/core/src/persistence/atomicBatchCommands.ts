import { ValidationError } from "../domain/errors"
import type { PredicateNode, PredicateOp, PredicatePrimitive, PredicateValue } from "../domain/predicate"
import type { AuditRecord } from "../events/durability/audit"
import type { IdempotencyCommitItem } from "../events/durability/idempotency"
import type { OutboxRecord } from "../events/durability/outbox"
import { isEntityVersion, type EntityVersion } from "../serialization/version"
import type { PersistenceCapabilities } from "./capabilities"
import type { PersistenceProvider } from "./provider"
import type { IoContext } from "../operation/deadline"

/** The wire version of every semantic atomic-batch command. A change to any command shape bumps it. */
export const ATOMIC_BATCH_COMMAND_VERSION = 1 as const

/** What a command needs to know about the entity it writes. Plain data: adapters resolve their own tables by `name`. */
export interface AtomicBatchEntityRef {
  readonly name: string
  readonly namespace?: string
  readonly primaryKey: string
  readonly versionField?: string
  /**
   * The field that holds the owning tenant. A tenant-scoped provider requires it (an entity without one is global and is
   * refused), injects or verifies it on insert, and ANDs it into every update and delete condition.
   */
  readonly tenantField?: string
  /** Every writable column of the entity. A command that names any other field is invalid. */
  readonly fields: readonly string[]
}

export interface AtomicBatchInsertCommand {
  readonly version: typeof ATOMIC_BATCH_COMMAND_VERSION
  readonly kind: "insert"
  readonly entity: AtomicBatchEntityRef
  readonly values: Readonly<Record<string, unknown>>
}

export interface AtomicBatchUpdateCommand {
  readonly version: typeof ATOMIC_BATCH_COMMAND_VERSION
  readonly kind: "update"
  readonly entity: AtomicBatchEntityRef
  readonly id: string | number
  /** When set, the row's version must equal it; the adapter increments the version on success. */
  readonly expectedVersion?: EntityVersion
  readonly values: Readonly<Record<string, unknown>>
  /** Evaluated by the database together with the id. A row that does not match fails the whole batch. */
  readonly condition?: PredicateNode
}

export interface AtomicBatchDeleteCommand {
  readonly version: typeof ATOMIC_BATCH_COMMAND_VERSION
  readonly kind: "delete"
  readonly entity: AtomicBatchEntityRef
  readonly id: string | number
  readonly expectedVersion?: EntityVersion
  readonly condition?: PredicateNode
}

/**
 * Asserts that one row exists and matches `expectedVersion` and `condition`. It writes nothing and never raises the
 * version. A check that matches no row fails the whole batch like a conditional update does. The row stays as checked
 * until the batch commits.
 */
export interface AtomicBatchCheckCommand {
  readonly version: typeof ATOMIC_BATCH_COMMAND_VERSION
  readonly kind: "check"
  readonly entity: AtomicBatchEntityRef
  readonly id: string | number
  readonly expectedVersion?: EntityVersion
  readonly condition?: PredicateNode
}

export interface AtomicBatchAuditCommand {
  readonly version: typeof ATOMIC_BATCH_COMMAND_VERSION
  readonly kind: "audit"
  readonly record: AuditRecord
}

export interface AtomicBatchOutboxCommand {
  readonly version: typeof ATOMIC_BATCH_COMMAND_VERSION
  readonly kind: "outbox"
  readonly record: OutboxRecord
}

export interface AtomicBatchIdempotencyCommitCommand {
  readonly version: typeof ATOMIC_BATCH_COMMAND_VERSION
  readonly kind: "idempotencyCommit"
  readonly commit: IdempotencyCommitItem
}

export interface AtomicBatchCacheGenerationCommand {
  readonly version: typeof ATOMIC_BATCH_COMMAND_VERSION
  readonly kind: "cacheGeneration"
  readonly tag: string
}

/** The closed set of semantic atomic-batch commands. Adapters translate these; they never see an opaque value. */
export type AtomicBatchCommand =
  | AtomicBatchInsertCommand
  | AtomicBatchUpdateCommand
  | AtomicBatchDeleteCommand
  | AtomicBatchCheckCommand
  | AtomicBatchAuditCommand
  | AtomicBatchOutboxCommand
  | AtomicBatchIdempotencyCommitCommand
  | AtomicBatchCacheGenerationCommand

export type AtomicBatchCommandKind = AtomicBatchCommand["kind"]

export const ATOMIC_BATCH_COMMAND_KINDS: readonly AtomicBatchCommandKind[] = Object.freeze(["insert", "update", "delete", "check", "audit", "outbox", "idempotencyCommit", "cacheGeneration"])

/** The row-writing kinds, which an authorization plan constrains. */
export type AtomicBatchWriteCommand = AtomicBatchInsertCommand | AtomicBatchUpdateCommand | AtomicBatchDeleteCommand

/** The kinds that address an entity's rows: the writes and `check`. Authorization and tenant scoping constrain them. */
export type AtomicBatchRowCommand = AtomicBatchWriteCommand | AtomicBatchCheckCommand

export interface AtomicBatchCommandResult {
  readonly kind: AtomicBatchCommandKind
  /** `{ affectedRows }` for insert, update, delete and check (always 0 for a check); adapter-defined for the other kinds. */
  readonly result: unknown
}

/**
 * Optional adapter capability: executes an already authorized, validated and constrained command list atomically
 * (all or nothing). A conditional update, delete or check whose condition or version does not match the stored row MUST
 * fail the whole batch and roll everything back; it MUST NOT report success with zero affected rows.
 * Results are positional: one result per command, of the same kind. `io` (see `IoContext`) is checked before the batch is
 * sent; an adapter that can cancel in flight also honours its signal and deadline.
 */
export interface SemanticAtomicBatchProvider extends PersistenceProvider {
  readonly capabilities: PersistenceCapabilities & { semanticAtomicBatch: true }
  executeSemanticAtomicBatch(items: readonly AtomicBatchCommand[], io?: IoContext): Promise<readonly AtomicBatchCommandResult[]>
}

export function supportsSemanticAtomicBatch(provider: PersistenceProvider): provider is SemanticAtomicBatchProvider {
  return provider.capabilities.semanticAtomicBatch === true &&
    typeof (provider as Partial<SemanticAtomicBatchProvider>).executeSemanticAtomicBatch === "function"
}

type EntityInput = {
  readonly name: string
  readonly namespace?: string
  readonly primaryKey?: string
  readonly versionField?: string
  readonly tenantField?: string
  readonly fields: Readonly<Record<string, unknown>> | readonly string[]
}

const invalid = (message: string): never => { throw new ValidationError(`Invalid atomic-batch command: ${message}`) }

/** Reads an own enumerable data property. Accessors, inherited values and exotic objects are refused. */
function own(source: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(source, key)
  if (descriptor === undefined) return undefined
  if (!("value" in descriptor)) return invalid(`"${key}" must be a data property`)
  return descriptor.value
}

function plainRecord(value: unknown, what: string): object {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return invalid(`${what} must be an object`)
  const proto: unknown = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return invalid(`${what} must be a plain object`)
  return value
}

function assertExactKeys(source: object, allowed: readonly string[], what: string): void {
  for (const key of Reflect.ownKeys(source)) {
    if (typeof key !== "string" || !allowed.includes(key)) invalid(`${what} has unknown key ${typeof key === "string" ? `"${key}"` : "(symbol)"}`)
  }
}

function nonEmptyString(value: unknown, what: string): string {
  if (typeof value !== "string" || value.length === 0) return invalid(`${what} must be a non-empty string`)
  return value
}

const MAX_DEPTH = 32

function snapshotValue(value: unknown, depth: number, what: string): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean" || typeof value === "bigint") return value
  if (typeof value === "number") return Number.isNaN(value) ? invalid(`${what} must not be NaN`) : value
  if (depth > MAX_DEPTH) return invalid(`${what} is nested too deeply`)
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? invalid(`${what} is an invalid Date`) : Object.freeze(new Date(value.getTime()))
  if (value instanceof Uint8Array) return new Uint8Array(value)
  if (Array.isArray(value)) return Object.freeze(value.map((entry) => snapshotValue(entry, depth + 1, what)))
  if (typeof value === "object") {
    const record = plainRecord(value, what)
    const copy: Record<string, unknown> = {}
    for (const key of Object.keys(record)) copy[key] = snapshotValue(own(record, key), depth + 1, what)
    return Object.freeze(copy)
  }
  return invalid(`${what} contains an unsupported value`)
}

export function normalizeAtomicBatchEntity(value: unknown): AtomicBatchEntityRef {
  const entity = plainRecord(value, "entity") as Partial<EntityInput>
  const name = nonEmptyString(own(entity, "name"), "entity.name")
  const namespaceValue = own(entity, "namespace")
  const namespace = namespaceValue === undefined ? undefined : nonEmptyString(namespaceValue, "entity.namespace")
  const primaryKeyValue = own(entity, "primaryKey")
  const primaryKey = primaryKeyValue === undefined ? "id" : nonEmptyString(primaryKeyValue, "entity.primaryKey")
  const versionValue = own(entity, "versionField")
  const versionField = versionValue === undefined ? undefined : nonEmptyString(versionValue, "entity.versionField")
  const tenantValue = own(entity, "tenantField")
  const tenantField = tenantValue === undefined ? undefined : nonEmptyString(tenantValue, "entity.tenantField")
  const rawFields = own(entity, "fields")
  let fields: string[]
  if (Array.isArray(rawFields)) fields = rawFields.map((field) => nonEmptyString(field, "entity.fields entry"))
  else if (typeof rawFields === "object" && rawFields !== null) fields = Object.keys(plainRecord(rawFields, "entity.fields"))
  else return invalid("entity.fields must be an array of field names or a field descriptor map")
  if (fields.length === 0) invalid("entity.fields must not be empty")
  if (new Set(fields).size !== fields.length) invalid("entity.fields must not repeat a field")
  if (!fields.includes(primaryKey)) invalid("entity.primaryKey must be one of entity.fields")
  if (versionField !== undefined && !fields.includes(versionField)) invalid("entity.versionField must be one of entity.fields")
  if (tenantField !== undefined && !fields.includes(tenantField)) invalid("entity.tenantField must be one of entity.fields")
  return Object.freeze({
    name,
    ...(namespace !== undefined ? { namespace } : {}),
    primaryKey,
    ...(versionField !== undefined ? { versionField } : {}),
    ...(tenantField !== undefined ? { tenantField } : {}),
    fields: Object.freeze(fields),
  })
}

function normalizeValues(value: unknown, entity: AtomicBatchEntityRef, what: string, forbidden?: readonly string[]): Readonly<Record<string, unknown>> {
  const record = plainRecord(value, what)
  const keys = Reflect.ownKeys(record)
  if (keys.length === 0) invalid(`${what} must set at least one field`)
  const copy: Record<string, unknown> = {}
  for (const key of keys) {
    if (typeof key !== "string") return invalid(`${what} has a symbol key`)
    if (!entity.fields.includes(key)) return invalid(`${what} sets unknown field "${key}" of entity ${entity.name}`)
    if (forbidden?.includes(key)) return invalid(`${what} must not set ${key}`)
    const field = own(record, key)
    if (field === undefined) return invalid(`${what} field "${key}" must not be undefined`)
    copy[key] = snapshotValue(field, 0, `${what}.${key}`)
  }
  return Object.freeze(copy)
}

const PREDICATE_OPS: ReadonlySet<string> = new Set<PredicateOp>([
  "eq", "neq", "contains", "startsWith", "endsWith", "isEmpty", "isNotEmpty", "gt", "lt", "gte", "lte",
  "isTrue", "isFalse", "isNull", "isNotNull", "in", "includesAny", "includesAll", "between", "memberIncludes",
])

function predicatePrimitive(value: unknown): PredicatePrimitive {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value
  if (typeof value === "number") return Number.isNaN(value) ? invalid("condition value must not be NaN") : value
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? invalid("condition has an invalid Date") : new Date(value.getTime())
  return invalid("condition value must be a primitive")
}

function predicateValue(value: unknown): PredicateValue {
  if (Array.isArray(value)) return value.map(predicatePrimitive)
  if (typeof value === "object" && value !== null && !(value instanceof Date)) {
    const range = plainRecord(value, "condition range")
    assertExactKeys(range, ["from", "to"], "condition range")
    const from = own(range, "from")
    const to = own(range, "to")
    return { ...(from !== undefined ? { from: predicatePrimitive(from) } : {}), ...(to !== undefined ? { to: predicatePrimitive(to) } : {}) }
  }
  return predicatePrimitive(value)
}

/** Validates a predicate tree and returns a detached frozen copy. */
export function normalizeAtomicBatchCondition(value: unknown, depth = 0): PredicateNode {
  if (depth > MAX_DEPTH) return invalid("condition is nested too deeply")
  const node = plainRecord(value, "condition")
  const kind = own(node, "kind")
  if (kind === "condition") {
    assertExactKeys(node, ["kind", "field", "op", "value"], "condition")
    const field = nonEmptyString(own(node, "field"), "condition.field")
    const op = own(node, "op")
    if (typeof op !== "string" || !PREDICATE_OPS.has(op)) return invalid("condition.op is not a known operator")
    const raw = own(node, "value")
    return Object.freeze({ kind, field, op: op as PredicateOp, ...(raw !== undefined ? { value: Object.freeze(predicateValue(raw)) as PredicateValue } : {}) })
  }
  if (kind === "and" || kind === "or") {
    assertExactKeys(node, ["kind", "filters"], "condition group")
    const filters = own(node, "filters")
    if (!Array.isArray(filters)) return invalid("condition group filters must be an array")
    return Object.freeze({ kind, filters: Object.freeze(filters.map((filter) => normalizeAtomicBatchCondition(filter, depth + 1))) as PredicateNode[] })
  }
  if (kind === "not") {
    assertExactKeys(node, ["kind", "filter"], "condition negation")
    return Object.freeze({ kind, filter: normalizeAtomicBatchCondition(own(node, "filter"), depth + 1) })
  }
  if (kind === "literal") {
    assertExactKeys(node, ["kind", "value"], "condition literal")
    const literal = own(node, "value")
    if (typeof literal !== "boolean") return invalid("condition literal value must be boolean")
    return Object.freeze({ kind, value: literal })
  }
  return invalid("condition has an unknown node kind")
}

function normalizeRowId(value: unknown): string | number {
  if (typeof value === "string" && value.length > 0) return value
  if (typeof value === "number" && Number.isFinite(value)) return value
  return invalid("id must be a non-empty string or a finite number")
}

function normalizeExpectedVersion(value: unknown): EntityVersion {
  if (!isEntityVersion(value)) return invalid("expectedVersion must be a non-negative safe integer")
  return value
}

function normalizeRecordObject(value: unknown, what: string, required: readonly string[]): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return invalid(`${what} must be an object`)
  for (const key of required) if (own(value, key) === undefined) invalid(`${what}.${key} is required`)
  return Object.freeze({ ...value })
}

const WRITE_KEYS = {
  insert: ["version", "kind", "entity", "values"],
  update: ["version", "kind", "entity", "id", "expectedVersion", "values", "condition"],
  delete: ["version", "kind", "entity", "id", "expectedVersion", "condition"],
  check: ["version", "kind", "entity", "id", "expectedVersion", "condition"],
} as const

/**
 * Validates any value claimed to be a command and returns a fresh, frozen, detached copy built only from own data
 * properties. The pipeline and every provider run it again at execution, so a hand-built object, a command mutated
 * after construction, an accessor or a prototype trick never reaches an adapter.
 */
export function normalizeAtomicBatchCommand(value: unknown): AtomicBatchCommand {
  const command = plainRecord(value, "command")
  const version = own(command, "version")
  if (version !== ATOMIC_BATCH_COMMAND_VERSION) return invalid(`unsupported command version ${String(version)}`)
  const kind = own(command, "kind")
  switch (kind) {
    case "insert": {
      assertExactKeys(command, WRITE_KEYS.insert, "insert command")
      const entity = normalizeAtomicBatchEntity(own(command, "entity"))
      return Object.freeze({ version, kind, entity, values: normalizeValues(own(command, "values"), entity, "insert values") })
    }
    case "update": {
      assertExactKeys(command, WRITE_KEYS.update, "update command")
      const entity = normalizeAtomicBatchEntity(own(command, "entity"))
      const expected = own(command, "expectedVersion")
      const condition = own(command, "condition")
      if (expected !== undefined && entity.versionField === undefined) invalid(`entity ${entity.name} declares no versionField for expectedVersion`)
      return Object.freeze({
        version, kind, entity,
        id: normalizeRowId(own(command, "id")),
        ...(expected !== undefined ? { expectedVersion: normalizeExpectedVersion(expected) } : {}),
        // The key and the version column are never written through `values`: the id selects the row and the adapter owns the version.
        values: normalizeValues(own(command, "values"), entity, "update values", [entity.primaryKey, ...(entity.versionField !== undefined ? [entity.versionField] : [])]),
        ...(condition !== undefined ? { condition: normalizeAtomicBatchCondition(condition) } : {}),
      })
    }
    case "delete":
    case "check": {
      assertExactKeys(command, WRITE_KEYS[kind], `${kind} command`)
      const entity = normalizeAtomicBatchEntity(own(command, "entity"))
      const expected = own(command, "expectedVersion")
      const condition = own(command, "condition")
      if (expected !== undefined && entity.versionField === undefined) invalid(`entity ${entity.name} declares no versionField for expectedVersion`)
      return Object.freeze({
        version, kind, entity,
        id: normalizeRowId(own(command, "id")),
        ...(expected !== undefined ? { expectedVersion: normalizeExpectedVersion(expected) } : {}),
        ...(condition !== undefined ? { condition: normalizeAtomicBatchCondition(condition) } : {}),
      })
    }
    case "audit": {
      assertExactKeys(command, ["version", "kind", "record"], "audit command")
      return Object.freeze({ version, kind, record: normalizeRecordObject(own(command, "record"), "audit record", ["id", "action", "resourceType", "resourceId", "actor"]) as unknown as AuditRecord })
    }
    case "outbox": {
      assertExactKeys(command, ["version", "kind", "record"], "outbox command")
      return Object.freeze({ version, kind, record: normalizeRecordObject(own(command, "record"), "outbox record", ["id", "type", "aggregateType", "aggregateId", "idempotencyKey"]) as unknown as OutboxRecord })
    }
    case "idempotencyCommit": {
      assertExactKeys(command, ["version", "kind", "commit"], "idempotencyCommit command")
      const commit = plainRecord(own(command, "commit"), "idempotency commit")
      assertExactKeys(commit, ["scope", "key", "fingerprint", "token", "resource", "invalidations"], "idempotency commit")
      const resource = own(commit, "resource")
      const invalidations = own(commit, "invalidations")
      if (invalidations !== undefined && (!Array.isArray(invalidations) || invalidations.some((tag) => typeof tag !== "string" || tag.length === 0))) invalid("idempotency commit invalidations must be non-empty strings")
      return Object.freeze({
        version, kind,
        commit: Object.freeze({
          scope: nonEmptyString(own(commit, "scope"), "idempotency commit scope"),
          key: nonEmptyString(own(commit, "key"), "idempotency commit key"),
          fingerprint: nonEmptyString(own(commit, "fingerprint"), "idempotency commit fingerprint"),
          token: nonEmptyString(own(commit, "token"), "idempotency commit token"),
          ...(resource !== undefined ? { resource: snapshotValue(resource, 0, "idempotency commit resource") as NonNullable<IdempotencyCommitItem["resource"]> } : {}),
          ...(invalidations !== undefined ? { invalidations: Object.freeze([...(invalidations as string[])]) } : {}),
        }),
      })
    }
    case "cacheGeneration": {
      assertExactKeys(command, ["version", "kind", "tag"], "cacheGeneration command")
      return Object.freeze({ version, kind, tag: nonEmptyString(own(command, "tag"), "cache generation tag") })
    }
    default:
      return invalid(`unknown command kind ${typeof kind === "string" ? `"${kind}"` : String(kind)}`)
  }
}

export function insertCommand(args: { entity: EntityInput; values: Record<string, unknown> }): AtomicBatchInsertCommand {
  return normalizeAtomicBatchCommand({ version: ATOMIC_BATCH_COMMAND_VERSION, kind: "insert", entity: normalizeAtomicBatchEntity(args.entity), values: args.values }) as AtomicBatchInsertCommand
}

export function updateCommand(args: { entity: EntityInput; id: string | number; values: Record<string, unknown>; expectedVersion?: EntityVersion; condition?: PredicateNode }): AtomicBatchUpdateCommand {
  return normalizeAtomicBatchCommand({
    version: ATOMIC_BATCH_COMMAND_VERSION, kind: "update", entity: normalizeAtomicBatchEntity(args.entity), id: args.id, values: args.values,
    ...(args.expectedVersion !== undefined ? { expectedVersion: args.expectedVersion } : {}),
    ...(args.condition !== undefined ? { condition: args.condition } : {}),
  }) as AtomicBatchUpdateCommand
}

export function deleteCommand(args: { entity: EntityInput; id: string | number; expectedVersion?: EntityVersion; condition?: PredicateNode }): AtomicBatchDeleteCommand {
  return normalizeAtomicBatchCommand({
    version: ATOMIC_BATCH_COMMAND_VERSION, kind: "delete", entity: normalizeAtomicBatchEntity(args.entity), id: args.id,
    ...(args.expectedVersion !== undefined ? { expectedVersion: args.expectedVersion } : {}),
    ...(args.condition !== undefined ? { condition: args.condition } : {}),
  }) as AtomicBatchDeleteCommand
}

export function checkCommand(args: { entity: EntityInput; id: string | number; expectedVersion?: EntityVersion; condition?: PredicateNode }): AtomicBatchCheckCommand {
  return normalizeAtomicBatchCommand({
    version: ATOMIC_BATCH_COMMAND_VERSION, kind: "check", entity: normalizeAtomicBatchEntity(args.entity), id: args.id,
    ...(args.expectedVersion !== undefined ? { expectedVersion: args.expectedVersion } : {}),
    ...(args.condition !== undefined ? { condition: args.condition } : {}),
  }) as AtomicBatchCheckCommand
}

export function auditCommand(record: AuditRecord): AtomicBatchAuditCommand {
  return normalizeAtomicBatchCommand({ version: ATOMIC_BATCH_COMMAND_VERSION, kind: "audit", record }) as AtomicBatchAuditCommand
}

export function outboxCommand(record: OutboxRecord): AtomicBatchOutboxCommand {
  return normalizeAtomicBatchCommand({ version: ATOMIC_BATCH_COMMAND_VERSION, kind: "outbox", record }) as AtomicBatchOutboxCommand
}

export function idempotencyCommitCommand(commit: IdempotencyCommitItem): AtomicBatchIdempotencyCommitCommand {
  return normalizeAtomicBatchCommand({ version: ATOMIC_BATCH_COMMAND_VERSION, kind: "idempotencyCommit", commit }) as AtomicBatchIdempotencyCommitCommand
}

export function cacheGenerationCommand(tag: string): AtomicBatchCacheGenerationCommand {
  return normalizeAtomicBatchCommand({ version: ATOMIC_BATCH_COMMAND_VERSION, kind: "cacheGeneration", tag }) as AtomicBatchCacheGenerationCommand
}

export function isAtomicBatchRowCommand(command: AtomicBatchCommand): command is AtomicBatchRowCommand {
  return command.kind === "check" || isAtomicBatchWriteCommand(command)
}

export function isAtomicBatchWriteCommand(command: AtomicBatchCommand): command is AtomicBatchWriteCommand {
  return command.kind === "insert" || command.kind === "update" || command.kind === "delete"
}

/** Returns the command with `condition` replaced. Re-validated, so the result is frozen like any constructed command. */
export function withAtomicBatchCondition<TCommand extends AtomicBatchUpdateCommand | AtomicBatchDeleteCommand | AtomicBatchCheckCommand>(command: TCommand, condition: PredicateNode): TCommand {
  return normalizeAtomicBatchCommand({ ...command, condition }) as TCommand
}
