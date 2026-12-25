import { LEGAL_HOLD_ENTITY } from "@xonava/core/governance"
import { NOTIFICATION_ENTITY } from "@xonava/core/notifications"
import { governedDelete, type SemanticHolds } from "./holdGuard"
import { encryptedFieldsOf, FIELD_ENVELOPE_PREFIX } from "@xonava/core/encryption"
import type { ResolvedMemberships } from "./membership"
import { and, eq, sql, type AnyColumn, type SQL } from "drizzle-orm"
import { ConfigurationError, ConflictError } from "@xonava/core/domain"
import {
  assertDurableCommand,
  normalizeAtomicBatchCommand,
  type DurableCodecEntity,
  type AtomicBatchCommand,
  type AtomicBatchCommandResult,
  type AtomicBatchEntityRef,
  type AtomicBatchRowCommand,
} from "@xonava/core/persistence"
import { assertEntityVersion, assertEntityVersionCanIncrement } from "@xonava/core/serialization"
import { DrizzlePredicateCompiler, type DrizzleColumnMap, type PredicateDialect } from "./predicateCompiler"

/**
 * What a dialect needs to know about a registered entity to translate a semantic command. The descriptor fields are
 * checked against the command's entity reference, so a command can never write through a mapping that disagrees about
 * the key, version or tenant column.
 */
export interface SemanticEntityMapping<TTable> {
  readonly table: TTable
  readonly columnMap: DrizzleColumnMap
  readonly memberships?: () => ResolvedMemberships | undefined
  readonly entity: {
    readonly name: string
    readonly primaryKey?: string | number | symbol
    readonly versionField?: string | number | symbol
    readonly tenantField?: string | number | symbol
    /** The registered descriptor's fields and codecs: a command's codec fields are checked against them. */
    readonly fields?: DurableCodecEntity["fields"]
    readonly durableCodecs?: DurableCodecEntity["durableCodecs"]
  }
}

/** A row command (a write or a check) translated to the dialect-neutral pieces of its statement. */
export type PlannedSemanticWrite<TTable> =
  | {
      readonly kind: "insert"
      readonly table: TTable
      readonly values: Record<string, unknown>
      /** Set for the framework's notifications: a row whose unique key is taken is left as it is, and the batch goes on. */
      readonly ifAbsent?: true
    }
  | { readonly kind: "update"; readonly table: TTable; readonly values: Record<string, unknown>; readonly where: SQL<unknown> }
  | { readonly kind: "delete"; readonly table: TTable; readonly where: SQL<unknown> }
  /** A locking read: the matched row must not change until the batch commits. */
  | { readonly kind: "check"; readonly table: TTable; readonly key: AnyColumn; readonly where: SQL<unknown> }

/** The dialect-specific half of a semantic batch. Every method runs inside the batch's one atomic unit. */
export interface SemanticBatchDialect<TTable> {
  readonly predicates: PredicateDialect
  /** How this database reads holds: a delete of a governed entity carries the condition. */
  readonly holds?: SemanticHolds
  resolve(entity: AtomicBatchEntityRef): SemanticEntityMapping<TTable> | undefined
  /** Takes the lock that makes a hold placement wait for the deletes already running. Absent where writes are serialized anyway. */
  lockHoldPlacement?(table: TTable): Promise<void>
  /** Executes one planned write and returns the number of rows it matched (an insert reports 1 or throws, and 0 for a duplicate with `ifAbsent`; a check writes nothing). */
  write(plan: PlannedSemanticWrite<TTable>): Promise<number>
  audit(record: Extract<AtomicBatchCommand, { kind: "audit" }>["record"]): Promise<void>
  outbox(record: Extract<AtomicBatchCommand, { kind: "outbox" }>["record"]): Promise<void>
  idempotencyCommit(commit: Extract<AtomicBatchCommand, { kind: "idempotencyCommit" }>["commit"]): Promise<void>
  cacheGeneration(tag: string): Promise<void>
}

/** An update never moves a version past this: the increment would no longer be a safe integer. */
const MAX_VERSION = Number.MAX_SAFE_INTEGER

function describeRef(entity: AtomicBatchEntityRef): string {
  return entity.namespace !== undefined ? `${entity.namespace}:${entity.name}` : entity.name
}

function assertRefMatchesMapping<TTable>(entity: AtomicBatchEntityRef, mapping: SemanticEntityMapping<TTable>): void {
  const label = describeRef(entity)
  const registeredKey = String(mapping.entity.primaryKey ?? "id")
  if (entity.primaryKey !== registeredKey) throw new ConfigurationError(`Atomic-batch command for "${label}" names primary key "${entity.primaryKey}" but the registered entity uses "${registeredKey}", so the command could address the wrong row. Fix: build the command from the registered entity.`)
  const registeredVersion = mapping.entity.versionField === undefined ? undefined : String(mapping.entity.versionField)
  if (entity.versionField !== registeredVersion) throw new ConfigurationError(`Atomic-batch command for "${label}" disagrees with the registered entity about its version field, so concurrency checks could be skipped. Fix: build the command from the registered entity.`)
  const registeredTenant = mapping.entity.tenantField === undefined ? undefined : String(mapping.entity.tenantField)
  if (entity.tenantField !== registeredTenant) throw new ConfigurationError(`Atomic-batch command for "${label}" disagrees with the registered entity about its tenant field, so tenant isolation could be skipped. Fix: build the command from the registered entity.`)
}

/** The registered mapping of a command's entity, checked against the command's reference. Throws when there is none. */
export function checkedSemanticMapping<TTable>(entity: AtomicBatchEntityRef, mapping: SemanticEntityMapping<TTable> | undefined): SemanticEntityMapping<TTable> {
  if (!mapping) throw new ConfigurationError(`Entity "${describeRef(entity)}" is not registered in the Drizzle entity registry, so the command has no table mapping. Fix: register the entity with the persistence provider registry before use.`)
  assertRefMatchesMapping(entity, mapping)
  return mapping
}

function mappingFor<TTable>(dialect: SemanticBatchDialect<TTable>, entity: AtomicBatchEntityRef): SemanticEntityMapping<TTable> {
  return checkedSemanticMapping(entity, dialect.resolve(entity))
}

function columnOf(mapping: SemanticEntityMapping<unknown>, field: string): AnyColumn {
  return mapping.columnMap[field]!
}

/**
 * Translates one row command. Values are handed to Drizzle unchanged, and the column decides how a Date, bigint, JSON
 * value, null or byte array is encoded; a durable-codec field already holds its encoded form, which is checked, never converted. The condition goes through the
 * same predicate compiler the repositories use. An update, delete or check is `WHERE pk = ? [AND version = ?] AND <condition>`;
 * a versioned entity's update also increments its version.
 */
export function planSemanticWrite<TTable>(command: AtomicBatchRowCommand, mapping: SemanticEntityMapping<TTable>, predicates: PredicateDialect, holds?: SemanticHolds): PlannedSemanticWrite<TTable> {
  const { entity } = command
  // The reference may list fields that are not columns (derived output fields); only a field a command writes must be mapped.
  if ("values" in command) {
    for (const field of Object.keys(command.values)) {
      if (!Object.prototype.hasOwnProperty.call(mapping.columnMap, field)) throw new ConfigurationError(`Atomic-batch command for "${describeRef(entity)}" writes field "${field}", which is not mapped to a column. Fix: add "${field}" to the entity column map.`)
    }
  }
  // The command carries the encoded form of a codec field (the same form a predicate literal, a cursor and the wire use). A value
  // that is not canonical in it fails the batch before any statement is built, so nothing is partially written.
  if (mapping.entity.fields !== undefined) {
    let fields = mapping.entity.fields
    // An encrypted value arrives sealed: the codec check ran on its plaintext, and anything else is not stored.
    for (const [field] of encryptedFieldsOf(mapping.entity as never)) {
      const value = "values" in command ? (command.values as Record<string, unknown>)[field] : undefined
      if (value !== undefined && value !== null && !(typeof value === "string" && value.startsWith(FIELD_ENVELOPE_PREFIX))) throw new ConfigurationError(`Atomic-batch command for "${describeRef(entity)}" would store the encrypted field "${field}" unsealed. Fix: run the batch through the adapter's provider.`)
      const { [field]: _sealed, ...rest } = fields
      fields = rest
    }
    const codecEntity: DurableCodecEntity = { name: mapping.entity.name, fields, ...(mapping.entity.durableCodecs !== undefined ? { durableCodecs: mapping.entity.durableCodecs } : {}) }
    assertDurableCommand(codecEntity, command)
  }
  const versionField = entity.versionField
  if (command.kind === "insert") {
    const values: Record<string, unknown> = { ...command.values }
    if (versionField !== undefined) {
      if (values[versionField] === undefined) values[versionField] = 1
      else assertEntityVersion(values[versionField])
    }
    return { kind: "insert", table: mapping.table, values, ...(entity.namespace === undefined && entity.name === NOTIFICATION_ENTITY.name ? { ifAbsent: true as const } : {}) }
  }
  const conditions: SQL<unknown>[] = [eq(columnOf(mapping, entity.primaryKey), command.id as never)]
  if (versionField !== undefined) {
    const versionColumn = columnOf(mapping, versionField)
    if (command.expectedVersion !== undefined) {
      if (command.kind !== "check") assertEntityVersionCanIncrement(command.expectedVersion)
      conditions.push(eq(versionColumn, command.expectedVersion as never))
    }
    // A literal, as in the repositories: bound as a parameter it would be typed as the column (a 32-bit integer column cannot hold it).
    if (command.kind === "update") conditions.push(sql`${versionColumn} < ${sql.raw(String(MAX_VERSION))}`)
  }
  if (command.condition !== undefined) conditions.push(new DrizzlePredicateCompiler(mapping.columnMap, { dialect: predicates, memberships: mapping.memberships?.() }).compileWhere(command.condition))
  const where = and(...conditions)!
  if (command.kind === "delete") {
    const guard = holds === undefined ? undefined : governedDelete({ tables: holds.tables(mapping.table), entity: mapping.entity as never, columns: mapping.columnMap as never, asText: holds.asText })
    // A held row matches nothing, so the batch rolls back as for any missed delete.
    return { kind: "delete", table: mapping.table, where: guard === undefined ? where : and(where, guard.allowed)! }
  }
  if (command.kind === "check") return { kind: "check", table: mapping.table, key: columnOf(mapping, entity.primaryKey), where }
  const values: Record<string, unknown> = { ...command.values }
  if (versionField !== undefined) values[versionField] = sql`${columnOf(mapping, versionField)} + 1`
  return { kind: "update", table: mapping.table, values, where }
}

/** The failure of a conditional write that matched no row. Only its kind and entity are named; nothing else leaks. */
function missedWrite(command: AtomicBatchRowCommand, dialect: string): ConflictError {
  return new ConflictError(`The ${command.kind} of ${command.entity.name} matched no row; the batch was rolled back.`, { dialect, reason: "semantic-batch-miss", command: command.kind, entity: command.entity.name })
}

/**
 * Applies a validated command list in order inside the caller's atomic unit. The caller owns the transaction: any
 * throw here must roll everything back. Every command is re-validated first, so a hand-built or mutated value never
 * reaches the database. An update, delete or check that does not match exactly one row throws `ConflictError`.
 */
export async function applySemanticCommands<TTable>(items: readonly AtomicBatchCommand[], dialect: SemanticBatchDialect<TTable>, dialectName: string): Promise<AtomicBatchCommandResult[]> {
  const commands = items.map((item) => normalizeAtomicBatchCommand(item))
  const results: AtomicBatchCommandResult[] = []
  // Before anything else in the transaction, so the lock is held by the time the hold row is written.
  const placement = commands.find((command) => command.kind === "insert" && command.entity.name === LEGAL_HOLD_ENTITY.name)
  if (placement?.kind === "insert") await dialect.lockHoldPlacement?.(mappingFor(dialect, placement.entity).table)
  for (const command of commands) {
    switch (command.kind) {
      case "insert":
      case "update":
      case "delete":
      case "check": {
        const plan = planSemanticWrite(command, mappingFor(dialect, command.entity), dialect.predicates, dialect.holds)
        const affectedRows = await dialect.write(plan)
        if (command.kind !== "insert" && affectedRows !== 1) throw missedWrite(command, dialectName)
        results.push({ kind: command.kind, result: { affectedRows: command.kind === "check" ? 0 : affectedRows } })
        break
      }
      case "audit": await dialect.audit(command.record); results.push({ kind: "audit", result: { applied: true } }); break
      case "outbox": await dialect.outbox(command.record); results.push({ kind: "outbox", result: { applied: true } }); break
      case "idempotencyCommit": await dialect.idempotencyCommit(command.commit); results.push({ kind: "idempotencyCommit", result: { applied: true } }); break
      case "cacheGeneration": await dialect.cacheGeneration(command.tag); results.push({ kind: "cacheGeneration", result: { applied: true } }); break
    }
  }
  return results
}

/** Validates the whole list before a transaction is opened, so a forged command costs no I/O. */
export function validateSemanticCommands(items: readonly AtomicBatchCommand[]): readonly AtomicBatchCommand[] {
  return Object.freeze(items.map((item) => normalizeAtomicBatchCommand(item)))
}
