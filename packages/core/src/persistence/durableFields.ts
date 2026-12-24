import { ConfigurationError, PersistenceError, ValidationError } from "../domain/errors"
import type { PredicateNode, PredicateOp } from "../domain/predicate"
import type { QueryOptions } from "../query/queryPlan"
import type { SortSpec } from "../query/queryPlan"
import { CanonicalJsonError, canonicalJsonString } from "../serialization/canonicalJson"
import { assertDurableCodecDeclaration, assertDurableRoundTrip, resolveDurableCodec, type DurableCodec, type DurableCodecRegistry } from "../serialization/durableCodec"

/**
 * Durable field codecs in persistence.
 *
 * A field whose descriptor is `type: "custom"` names a durable codec. Three forms of its value exist:
 *
 * - the **domain** form, the value application code reads and writes through a repository;
 * - the **encoded** form, `codec.encode(domain)`: what is stored in the column, and also the **wire** form (HTTP bodies, OpenAPI,
 *   the typed client), the audit and outbox images, cursor values and predicate literals. It is always canonical JSON.
 *
 * The persistence adapters wrap every repository in the *domain view* (`withDurableCodecs(repository, entity, "domain")`): rows
 * written are encoded, rows read are decoded. The HTTP handlers use the *wire view* of the same repository, which converts the
 * other way, so everything between the repository and the wire sees the encoded form. Semantic atomic-batch commands carry the
 * encoded form and are checked for it by the adapters.
 */

/** The part of an entity descriptor the codecs need. */
export interface DurableCodecEntity {
  readonly name: string
  readonly fields: Readonly<Record<string, { readonly type: string; readonly durableCodec?: string }>>
  readonly durableCodecs?: DurableCodecRegistry
  readonly primaryKey?: string
  readonly tenantField?: string
  readonly versionField?: string
}

export interface DurableFieldBinding {
  readonly field: string
  readonly codecKey: string
  readonly codec: DurableCodec
  readonly equality: boolean
  readonly order: boolean
}

/** Where a value came from: `input` is caller-supplied (a failure is the caller's, 4xx), `stored` is the database's or the codec's (a failure is ours, 5xx). */
export type DurableFieldOrigin = "input" | "stored"

const NO_BINDINGS: ReadonlyMap<string, DurableFieldBinding> = new Map()
const bindingCache = new WeakMap<object, ReadonlyMap<string, DurableFieldBinding>>()

function fail(origin: DurableFieldOrigin, message: string): never {
  throw origin === "input" ? new ValidationError(message) : new PersistenceError(message)
}

/**
 * The codec bindings of an entity's fields, resolved once per descriptor. A `custom` field that names a codec must name a registered one, and only a
 * `custom` field may name one; anything else is a ConfigurationError, so a descriptor that skipped `defineEntity` is checked too.
 */
export function durableFieldBindings(entity: DurableCodecEntity): ReadonlyMap<string, DurableFieldBinding> {
  const cached = bindingCache.get(entity)
  if (cached !== undefined) return cached
  const bindings = new Map<string, DurableFieldBinding>()
  for (const [field, descriptor] of Object.entries(entity.fields ?? {})) {
    const named = descriptor.durableCodec !== undefined
    if (descriptor.type !== "custom") {
      if (named) throw new ConfigurationError(`Entity "${entity.name}" field "${field}" names a durable codec but is not a custom field, so the codec would never run. Fix: set the field type to "custom", or remove durableCodec.`)
      continue
    }
    // A bare descriptor's `custom` field that names no codec is an opaque column the repository stores as given (what it did before
    // codecs existed); `defineEntity` never lets one through, it requires the codec. A field that names a codec must resolve it.
    if (!named) continue
    const registry = entity.durableCodecs ?? {}
    if (typeof descriptor.durableCodec !== "string" || !Object.hasOwn(registry, descriptor.durableCodec)) throw new ConfigurationError(`Entity "${entity.name}" custom field "${field}" requires a registered durable codec.`)
    const codec = resolveDurableCodec(registry, descriptor.durableCodec)
    assertDurableCodecDeclaration(codec, descriptor.durableCodec)
    for (const [role, name] of [["primary key", entity.primaryKey], ["tenant", entity.tenantField], ["version", entity.versionField]] as const) {
      if (name === field) throw new ConfigurationError(`Entity "${entity.name}" ${role} field "${field}" has a durable codec, but the framework must read that field in its stored form. Fix: remove the durable codec from "${field}", or use another field for the ${role} role.`)
    }
    const order = codec.preserves?.order === true
    bindings.set(field, Object.freeze({ field, codecKey: descriptor.durableCodec, codec, equality: order || codec.preserves?.equality === true, order }))
  }
  const frozen = bindings.size === 0 ? NO_BINDINGS : bindings
  bindingCache.set(entity, frozen)
  return frozen
}

export function hasDurableFields(entity: DurableCodecEntity): boolean {
  return durableFieldBindings(entity).size > 0
}

function canonicalOrUndefined(value: unknown): string | undefined {
  try { return canonicalJsonString(value) } catch (error) {
    if (error instanceof CanonicalJsonError) return undefined
    throw error
  }
}

function encodeOne(binding: DurableFieldBinding, value: unknown, origin: DurableFieldOrigin): unknown {
  if (value === null || value === undefined) return value
  let encoded: unknown
  try {
    assertDurableRoundTrip(binding.codec, value)
    encoded = binding.codec.encode(value)
  } catch {
    return fail(origin, `durable codec '${binding.codecKey}' could not encode field '${binding.field}'`)
  }
  // NULL is the database's absence; a value never encodes to it, and an encoding the canonical JSON cannot carry is not durable.
  if (encoded === null || encoded === undefined || canonicalOrUndefined(encoded) === undefined) return fail(origin, `durable codec '${binding.codecKey}' must encode field '${binding.field}' to canonical JSON`)
  return encoded
}

function decodeOne(binding: DurableFieldBinding, value: unknown, origin: DurableFieldOrigin): unknown {
  if (value === null || value === undefined) return value
  try {
    return binding.codec.decode(value)
  } catch {
    return fail(origin, `durable codec '${binding.codecKey}' could not decode field '${binding.field}'`)
  }
}

function mapFields<R extends object>(entity: DurableCodecEntity, values: R, convert: (binding: DurableFieldBinding, value: unknown) => unknown): R {
  const bindings = durableFieldBindings(entity)
  if (bindings.size === 0) return values
  let copy: Record<string, unknown> | undefined
  for (const [field, binding] of bindings) {
    if (!Object.hasOwn(values, field)) continue
    const converted = convert(binding, (values as Record<string, unknown>)[field])
    copy ??= { ...(values as Record<string, unknown>) }
    copy[field] = converted
  }
  return (copy ?? values) as R
}

/** Domain to encoded, for the codec fields present in `values`; every value is round-trip checked. An absent field, `null` and `undefined` pass through. */
export function encodeDurableFields<R extends object>(entity: DurableCodecEntity, values: R, origin: DurableFieldOrigin): R {
  return mapFields(entity, values, (binding, value) => encodeOne(binding, value, origin))
}

/** Encoded to domain, for the codec fields present in `values`. */
export function decodeDurableFields<R extends object>(entity: DurableCodecEntity, values: R, origin: DurableFieldOrigin): R {
  return mapFields(entity, values, (binding, value) => decodeOne(binding, value, origin))
}

/**
 * Requires every codec field present in `values` to hold a canonical encoded value: one the codec decodes and re-encodes to itself.
 * The semantic atomic-batch commands carry the encoded form and are checked with this before any write.
 */
export function assertEncodedDurableFields(entity: DurableCodecEntity, values: object, origin: DurableFieldOrigin = "input"): void {
  for (const [field, binding] of durableFieldBindings(entity)) {
    if (!Object.hasOwn(values, field)) continue
    assertCanonicalEncoded(binding, (values as Record<string, unknown>)[field], origin)
  }
}

function assertCanonicalEncoded(binding: DurableFieldBinding, value: unknown, origin: DurableFieldOrigin): void {
  if (value === null) return
  const literal = canonicalOrUndefined(value)
  if (literal === undefined) return fail(origin, `field '${binding.field}' is not in the encoded form of durable codec '${binding.codecKey}'`)
  let reencoded: unknown
  try { reencoded = binding.codec.encode(binding.codec.decode(value)) } catch { return fail(origin, `field '${binding.field}' is not in the encoded form of durable codec '${binding.codecKey}'`) }
  if (canonicalOrUndefined(reencoded) !== literal) return fail(origin, `field '${binding.field}' is not in the canonical encoded form of durable codec '${binding.codecKey}'`)
}

type Requirement = "equality" | "order" | "null" | "never"

const OP_REQUIREMENT: Readonly<Record<PredicateOp, Requirement>> = {
  memberIncludes: "equality",
  eq: "equality", neq: "equality", in: "equality",
  gt: "order", lt: "order", gte: "order", lte: "order", between: "order",
  isNull: "null", isNotNull: "null",
  contains: "never", startsWith: "never", endsWith: "never", isEmpty: "never", isNotEmpty: "never",
  isTrue: "never", isFalse: "never", includesAny: "never", includesAll: "never",
}

function literalValues(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  if (typeof value === "object" && value !== null && !(value instanceof Date)) {
    const range = value as { from?: unknown; to?: unknown }
    return [range.from, range.to].filter((entry) => entry !== undefined)
  }
  return value === undefined ? [] : [value]
}

/**
 * The single refusal of a comparison on a codec field. A predicate is allowed on a codec field only when the codec declares the
 * property the operator needs (`equality` for eq, neq and in; `order` for gt, lt, gte, lte and between), and never for the
 * operators that read the value's shape (contains, startsWith, ...). `isNull` and `isNotNull` always hold: NULL is the database's
 * absence. Literals are in the encoded form and must be canonical, so equality of encoded values is equality of domain values.
 * A refusal is a ConfigurationError (the entity or policy is misconfigured); a malformed literal is a ValidationError.
 */
export function assertDurablePredicate(entity: DurableCodecEntity, filter: PredicateNode | undefined): void {
  const bindings = durableFieldBindings(entity)
  if (bindings.size === 0 || filter === undefined) return
  const visit = (node: PredicateNode): void => {
    switch (node.kind) {
      case "literal": return
      case "not": return visit(node.filter)
      case "and":
      case "or": node.filters.forEach(visit); return
      case "condition": {
        if (!Object.hasOwn(node, "field")) return
        const binding = bindings.get(node.field)
        if (binding === undefined) return
        const requirement = OP_REQUIREMENT[node.op] as Requirement | undefined
        if (requirement === undefined || requirement === "never") throw new ConfigurationError(`Entity "${entity.name}" field "${node.field}" uses durable codec '${binding.codecKey}', which cannot be used with operator '${String(node.op)}' because the stored form hides the value. Fix: filter on another field, or use an operator the codec supports (equality needs preserved equality).`)
        if (requirement === "null") return
        if (!binding[requirement]) throw new ConfigurationError(`Entity "${entity.name}" field "${node.field}" cannot be compared with '${node.op}': durable codec '${binding.codecKey}' does not declare preserved ${requirement}, so the database result would differ from the value comparison. Fix: declare ${requirement}: true on the codec if it holds, or filter on another field.`)
        for (const literal of literalValues(node.value)) assertCanonicalEncoded(binding, literal, "input")
        return
      }
    }
  }
  visit(filter)
}

/**
 * The check every semantic atomic-batch implementation applies to a write command before it builds or applies anything: the values
 * of an insert or update are in the canonical encoded form, and the condition of an update or delete follows the predicate rule.
 */
export function assertDurableCommand(entity: DurableCodecEntity, command: { readonly kind: "insert" | "update" | "delete" | "check"; readonly values?: object; readonly condition?: PredicateNode }): void {
  if (command.kind !== "delete" && command.kind !== "check" && command.values !== undefined) assertEncodedDurableFields(entity, command.values)
  if (command.kind !== "insert") assertDurablePredicate(entity, command.condition)
}

/** Sorting and cursor pagination need preserved order. */
export function assertDurableSort(entity: DurableCodecEntity, sort: readonly SortSpec[] | undefined): void {
  const bindings = durableFieldBindings(entity)
  if (bindings.size === 0 || sort === undefined) return
  for (const item of sort) {
    const binding = bindings.get(item.field)
    if (binding !== undefined && !binding.order) throw new ConfigurationError(`Entity "${entity.name}" field "${item.field}" cannot be sorted: durable codec '${binding.codecKey}' does not declare preserved order, so stored order differs from value order. Fix: sort by another field, or declare order: true on the codec if it preserves order.`)
  }
}

function assertCursorValues(entity: DurableCodecEntity, options: QueryOptions): void {
  const pagination = options.pagination
  if (pagination?.kind !== "cursor" || pagination.values === undefined || options.sort === undefined) return
  const bindings = durableFieldBindings(entity)
  options.sort.forEach((item, index) => {
    const binding = bindings.get(item.field)
    if (binding !== undefined) assertCanonicalEncoded(binding, pagination.values![index], "input")
  })
}

function assertQuery(entity: DurableCodecEntity, options: QueryOptions | undefined): void {
  if (options === undefined) return
  assertDurablePredicate(entity, options.filter)
  assertDurableSort(entity, options.sort)
  assertCursorValues(entity, options)
}

/** `domain`: callers hold domain values (the adapter's repository). `wire`: callers hold encoded values (the HTTP handlers' view). */
export type DurableRepositoryView = "domain" | "wire"

type AnyFunction = (...args: never[]) => unknown
type Repository = Record<string, AnyFunction | undefined>

/**
 * The methods a codec-aware repository exposes. Any other method of the wrapped repository is dropped, so a capability this
 * wrapper does not know how to convert can never reach the caller unconverted.
 */
const WRAPPED_METHODS = [
  "findById", "findByIdForUpdate", "findOneWhere", "countUpTo", "findMany",
  "insert", "bulkInsert", "update", "updateOneWhere", "updateOneWhereReturning", "updateManyWhere", "delete", "deleteWhere",
] as const

const FILTER_FIRST = new Set<string>(["findOneWhere", "countUpTo", "updateOneWhere", "updateOneWhereReturning", "updateManyWhere", "deleteWhere"])
const DATA_INDEX: Readonly<Record<string, number>> = { insert: 0, bulkInsert: 0, update: 1, updateOneWhere: 1, updateOneWhereReturning: 1, updateManyWhere: 1 }

/**
 * Applies the entity's durable codecs around a repository. Without codec fields the repository is returned as is. A failing codec
 * fails the whole call before the write is sent (nothing is partially written) and a row that cannot be converted is never returned.
 * In the `domain` view, writes are encoded (and round-trip checked) and rows decoded; predicates, sorts and cursors are checked here,
 * once, for every caller. The `wire` view is the inverse conversion and checks nothing more.
 */
export function withDurableCodecs<R extends object>(repository: R, entity: DurableCodecEntity, view: DurableRepositoryView): R {
  if (view !== "domain" && view !== "wire") throw new ConfigurationError(`Unknown durable codec view '${String(view)}'. Fix: use "domain" or "wire".`)
  if (!hasDurableFields(entity)) return repository
  const source = repository as unknown as Repository
  const writeOrigin: DurableFieldOrigin = "input"
  const writeValues = (data: unknown): unknown => data === null || typeof data !== "object" ? data
    : view === "domain" ? encodeDurableFields(entity, data, writeOrigin) : decodeDurableFields(entity, data, writeOrigin)
  const readRow = (row: unknown): unknown => row === null || typeof row !== "object" ? row
    : view === "domain" ? decodeDurableFields(entity, row, "stored") : encodeDurableFields(entity, row, "stored")
  const wrapped: Record<string, unknown> = {}
  for (const name of WRAPPED_METHODS) {
    const method = source[name] as ((...args: unknown[]) => Promise<unknown>) | undefined
    if (typeof method !== "function") continue
    wrapped[name] = async (...args: unknown[]): Promise<unknown> => {
      const next = [...args]
      if (view === "domain") {
        if (FILTER_FIRST.has(name)) assertDurablePredicate(entity, next[0] as PredicateNode | undefined)
        if (name === "findMany") assertQuery(entity, next[0] as QueryOptions | undefined)
      }
      const dataIndex = DATA_INDEX[name]
      if (dataIndex !== undefined) next[dataIndex] = name === "bulkInsert" && Array.isArray(next[0]) ? next[0].map(writeValues) : writeValues(next[dataIndex])
      const result = await method.apply(repository, next)
      if (name === "findMany" && result !== null && typeof result === "object") {
        const list = result as { rows: unknown[] }
        return { ...list, rows: list.rows.map(readRow) }
      }
      if (name === "bulkInsert" && Array.isArray(result)) return result.map(readRow)
      if (name === "delete" || name === "deleteWhere" || name === "updateOneWhere" || name === "updateManyWhere" || name === "countUpTo") return result
      return readRow(result)
    }
  }
  return Object.freeze(wrapped) as R
}
