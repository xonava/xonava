import { ConfigurationError, ValidationError } from "../domain/errors"
import type { PredicateNode } from "../domain/predicate"
import type { EntityDescriptor, FieldDescriptor } from "../persistence/provider"
import { canonicalJsonString } from "../serialization/canonicalJson"

/** The part of an entity descriptor field encryption reads. */
export type EncryptionEntity = Pick<EntityDescriptor<Record<string, unknown>>, "name" | "namespace" | "primaryKey" | "tenantField" | "versionField" | "deletedAtField" | "activeRowFilter"> & {
  readonly fields: Readonly<Record<string, FieldDescriptor>>
}

export interface EncryptedFieldBinding {
  readonly field: string
  readonly index?: { readonly field: string; readonly unique: boolean }
  readonly acceptPlaintext: boolean
  /** A `custom` field: its value is the durable codec's encoded form. A `string` field accepts only strings. */
  readonly custom: boolean
}

const NONE: ReadonlyMap<string, EncryptedFieldBinding> = new Map()
const cache = new WeakMap<object, ReadonlyMap<string, EncryptedFieldBinding>>()
const DECLARATION_KEYS = new Set(["blindIndex", "acceptPlaintext"])
const INDEX_KEYS = new Set(["field", "unique"])
const IDENTITY_TYPES = new Set(["uuid", "string"])

/** `message` states what was refused and why; every caller ends it with its own Fix. */
function refuse(entity: EncryptionEntity, message: string, fix: string): never {
  throw new ConfigurationError(`Entity "${entity.name}" has an invalid encryption declaration: ${message}. Fix: change the declaration: ${fix}.`)
}

function record(entity: EncryptionEntity, value: unknown, keys: ReadonlySet<string>, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) refuse(entity, `${what} is not an object`, `declare encrypted: true, or an object with blindIndex and acceptPlaintext`)
  const unknown = Object.keys(value).find((key) => !keys.has(key))
  if (unknown !== undefined) refuse(entity, `${what} has the unknown key "${unknown}"`, `remove it`)
  return value as Record<string, unknown>
}

function assertFilterAvoids(entity: EncryptionEntity, node: PredicateNode, protectedFields: ReadonlySet<string>): void {
  switch (node.kind) {
    case "literal": return
    case "not": return assertFilterAvoids(entity, node.filter, protectedFields)
    case "and":
    case "or": node.filters.forEach((child) => assertFilterAvoids(entity, child, protectedFields)); return
    case "condition": if (protectedFields.has(node.field)) refuse(entity, `activeRowFilter compares the encrypted or blind-index field "${node.field}"`, `filter active rows on another field`)
  }
}

function build(entity: EncryptionEntity): ReadonlyMap<string, EncryptedFieldBinding> {
  const fields = entity.fields ?? {}
  const primaryKey = entity.primaryKey ?? "id"
  const roles: ReadonlyArray<readonly [string, string | undefined]> = [["primary key", primaryKey], ["tenant", entity.tenantField], ["version", entity.versionField], ["soft-delete", entity.deletedAtField]]
  const roleOf = (field: string): string | undefined => roles.find(([, name]) => name === field)?.[0]
  const bindings = new Map<string, EncryptedFieldBinding>()
  const indexes = new Set<string>()
  for (const [field, descriptor] of Object.entries(fields)) {
    const declared = descriptor.encrypted as unknown
    if (declared === undefined) continue
    const options = declared === true ? {} : record(entity, declared, DECLARATION_KEYS, `field "${field}" encrypted setting`)
    if (descriptor.type !== "string" && descriptor.type !== "custom") refuse(entity, `field "${field}" of type "${descriptor.type}" cannot be encrypted, because the column must hold the text envelope`, `use a string field, or a custom field with a durable codec, over a text column`)
    const role = roleOf(field)
    if (role !== undefined) refuse(entity, `${role} field "${field}" cannot be encrypted, because the framework compares it`, `remove encrypted from "${field}"`)
    if (options.acceptPlaintext !== undefined && typeof options.acceptPlaintext !== "boolean") refuse(entity, `field "${field}" acceptPlaintext is not a boolean`, `set it to true or remove it`)
    let index: EncryptedFieldBinding["index"]
    if (options.blindIndex !== undefined) {
      const declaredIndex = record(entity, options.blindIndex, INDEX_KEYS, `field "${field}" blindIndex setting`)
      const name = declaredIndex.field
      const target = typeof name === "string" && Object.hasOwn(fields, name) ? fields[name] : undefined
      if (typeof name !== "string" || target === undefined || target.type !== "string" || target.encrypted !== undefined || roleOf(name) !== undefined || indexes.has(name)) refuse(entity, `field "${field}" blindIndex.field must name its own declared, unencrypted string field`, `add a nullable string field (and column) used by no other blind index`)
      if (declaredIndex.unique !== undefined && typeof declaredIndex.unique !== "boolean") refuse(entity, `field "${field}" blindIndex.unique is not a boolean`, `set it to true or remove it`)
      indexes.add(name)
      index = Object.freeze({ field: name, unique: declaredIndex.unique === true })
    }
    bindings.set(field, Object.freeze({ field, ...(index ? { index } : {}), acceptPlaintext: options.acceptPlaintext === true, custom: descriptor.type === "custom" }))
  }
  if (bindings.size === 0) return NONE
  const identity = Object.hasOwn(fields, primaryKey) ? fields[primaryKey]!.type : undefined
  if (identity === undefined || !IDENTITY_TYPES.has(identity)) refuse(entity, `has encrypted fields, so its primary key "${primaryKey}" must be a uuid or string field assigned before the insert: each value is bound to its record id, which a database-generated number does not have yet`, `use a uuid or string primary key`)
  if (entity.activeRowFilter) assertFilterAvoids(entity, entity.activeRowFilter, new Set([...bindings.keys(), ...indexes]))
  return bindings
}

/** The encrypted fields of an entity, checked once per descriptor. Empty for an entity without any. */
export function encryptedFieldsOf(entity: EncryptionEntity): ReadonlyMap<string, EncryptedFieldBinding> {
  let bindings = cache.get(entity)
  if (bindings === undefined) {
    bindings = build(entity)
    cache.set(entity, bindings)
  }
  return bindings
}

export function hasEncryptedFields(entity: EncryptionEntity): boolean {
  return encryptedFieldsOf(entity).size > 0
}

/** The declared blind-index columns. The framework writes them; they are never returned and never written by a caller. */
export function blindIndexFields(entity: EncryptionEntity): ReadonlySet<string> {
  const names = new Set<string>()
  for (const binding of encryptedFieldsOf(entity).values()) if (binding.index) names.add(binding.index.field)
  return names
}

const EQUALITY = new Set(["eq", "neq", "in"])
const PRESENCE = new Set(["isNull", "isNotNull"])

/**
 * The single refusal of a comparison on an encrypted field: `isNull` and `isNotNull` always work; `eq`, `neq` and `in` need a
 * declared blind index; nothing else does. A blind-index column is never named by a caller.
 */
export function assertEncryptedCondition(entity: EncryptionEntity, field: string, op: string): void {
  const bindings = encryptedFieldsOf(entity)
  if (blindIndexFields(entity).has(field)) throw new ValidationError(`Field "${field}" of ${entity.name} is a blind index, which the framework alone reads and writes. Fix: filter on the encrypted field itself.`)
  const binding = bindings.get(field)
  if (binding === undefined || PRESENCE.has(op)) return
  if (!binding.index) throw new ValidationError(`Field "${field}" of ${entity.name} is encrypted, so the database cannot compare it. Fix: declare a blindIndex for equality, or filter on another field.`)
  if (!EQUALITY.has(op)) throw new ValidationError(`Field "${field}" of ${entity.name} is encrypted and its blind index answers only eq, neq and in, not ${op}. Fix: use one of those, or filter on another field.`)
}

export function assertEncryptedPredicate(entity: EncryptionEntity, filter: PredicateNode | undefined): void {
  if (filter === undefined || !hasEncryptedFields(entity)) return
  switch (filter.kind) {
    case "literal": return
    case "not": return assertEncryptedPredicate(entity, filter.filter)
    case "and":
    case "or": filter.filters.forEach((child) => assertEncryptedPredicate(entity, child)); return
    case "condition": assertEncryptedCondition(entity, filter.field, filter.op)
  }
}

/** Whether a predicate names an encrypted or blind-index field at all, for a path that cannot rewrite it. */
export function predicateNamesProtectedField(entity: EncryptionEntity, filter: PredicateNode): boolean {
  switch (filter.kind) {
    case "literal": return false
    case "not": return predicateNamesProtectedField(entity, filter.filter)
    case "and":
    case "or": return filter.filters.some((child) => predicateNamesProtectedField(entity, child))
    case "condition": return encryptedFieldsOf(entity).has(filter.field) || blindIndexFields(entity).has(filter.field)
  }
}

const storageViews = new WeakMap<object, string>()

const declarationOf = (entity: EncryptionEntity): string => canonicalJsonString([...encryptedFieldsOf(entity).values()])

/**
 * The entity as its table holds it: envelopes and blind indexes as plain strings, no version handling and no active-row
 * filter. Only the re-encryption job and the semantic-batch identity read use it; it is recognised by identity, so a copy or
 * a hand-built descriptor is not one.
 */
export function storageViewOf<T extends EncryptionEntity>(entity: T): T {
  const fields: Record<string, FieldDescriptor> = {}
  for (const [name, descriptor] of Object.entries(entity.fields)) {
    const { encrypted, durableCodec, ...rest } = descriptor
    fields[name] = encrypted === undefined ? descriptor : { ...rest, type: "string" }
  }
  const { versionField: _version, activeRowFilter: _active, ...rest } = entity as T & { versionField?: unknown; activeRowFilter?: unknown }
  const view = Object.freeze({ ...rest, fields: Object.freeze(fields) }) as unknown as T
  storageViews.set(view, declarationOf(entity))
  return view
}

/**
 * A provider refuses a descriptor that declares encryption differently from the registered one: without this, a second
 * descriptor of the same entity would write plaintext into an encrypted column.
 */
export function assertRegisteredEncryption(registered: EncryptionEntity, used: EncryptionEntity): void {
  const expected = declarationOf(registered)
  if (storageViews.get(used) === expected) return
  if (declarationOf(used) !== expected) throw new ConfigurationError(`Entity "${used.name}" declares other encrypted fields than the entity registered with the persistence provider, so values could be stored unencrypted. Fix: register the same descriptor the handlers use.`)
}
