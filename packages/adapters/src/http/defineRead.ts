import { ConfigurationError, type AbacAuthorizer, type PredicateNode, type RequestContext } from "@xonava/core/domain"
import { assertRateLimitSetting, assertReadConsistencyRoute, type CapabilityCheckConfig, type EntityRateLimitSetting, type EntityReadConsistencyRoute } from "@xonava/core/entity"
import type { ReadOnlyPersistenceProvider } from "@xonava/core/persistence"
import type { ReadConsistencyDeclaration } from "@xonava/core/query"
import { isContentNode, type ContractNode, type ContractSchemaLike } from "../openapi/contractSchema"
import { isRouteContract, type RouteContract, type RouteParams, type RouteQuery } from "../openapi/routeContract"
import { assertEntityDefinition, type AnyEntityDefinition } from "./entityScopeKinds"
import { READ_CONSISTENCY_PARAMETER, READ_MAX_LAG_PARAMETER } from "./crudHandlers/readConsistency"

/** How many items a list in the answer may hold when the read does not say. */
export const DEFAULT_READ_MAX_ROWS = 100
/** Ceiling: the whole answer is held in memory while the field rules are applied. */
export const MAX_READ_MAX_ROWS = 10_000
/** `at` for an answer that is itself the record, or a list of records. */
export const WHOLE_ANSWER = "$"

/** The validated input of a read: what its contract declares, typed. */
export interface ReadInput<TContract extends RouteContract = RouteContract> {
  readonly params: RouteParams<TContract>
  readonly query: RouteQuery<TContract>
}

export interface ReadLoadArgs<TContract extends RouteContract = RouteContract> {
  readonly input: ReadInput<TContract>
  readonly context: RequestContext
  /** Read only, and limited to the caller's tenant on a tenant route. */
  readonly persistence: ReadOnlyPersistenceProvider
  readonly signal: AbortSignal
  /** Permission questions about the read's own module. */
  readonly authorizer: AbacAuthorizer
  /** The rows of the returned entity this caller may read. Add it to the filter. Absent when the read returns `"plain"`. */
  readonly readScope?: PredicateNode
  /** The consistency class the caller asked for. Pass it to `findMany`. */
  readonly consistency?: ReadConsistencyDeclaration
}

/**
 * What the answer holds. An entity: its field rules are applied to the records at `at`, which is `"$"` for the whole answer or the
 * name of a property. `"plain"`: the answer shows no entity's record, and only the contract's output limits it.
 */
export type ReadReturns = "plain" | { readonly entity: AnyEntityDefinition; readonly at: string }

export interface ReadCacheSetting {
  /** How long an answer may be served. Default: the cache's own. */
  readonly ttlMs?: number
  /** A larger answer is returned and not stored. */
  readonly maxEntryBytes?: number
  /** Every entity `load` reads. A write to one of them clears the answer; a write to any other entity does not. */
  readonly reads: readonly AnyEntityDefinition[]
  /** Share an answer between callers with the same permissions. Only for a `load` that does not look at who is asking. Default `false`. */
  readonly shareAcrossCallers?: boolean
}

export type ReadDeclaration<TContract extends RouteContract = RouteContract> = {
  /** The route: a `GET` contract with a JSON output. */
  readonly contract: TContract
  /** Key of the route binding in `requestNormalization.routeBindings`. */
  readonly routeKey: string
  readonly moduleKey: string
  /** The module action the caller must hold, for example `read`. */
  readonly action: string
  readonly returns: ReadReturns
  readonly load: (args: ReadLoadArgs<TContract>) => Promise<unknown>
  /** The most items any list in the answer may hold. More is an error, never a shortened answer. */
  readonly maxRows?: number
  /** Limits requests. The contract must then say `rateLimited: true`. */
  readonly rateLimit?: EntityRateLimitSetting & { readonly key?: (request: Request, context: RequestContext) => string }
  /** Records each successful read under this resource name. */
  readonly audit?: { readonly resource: string }
  /** The consistency classes a caller may ask for, as `readConsistency.list` of an entity. The contract must declare the parameters. */
  readonly consistency?: EntityReadConsistencyRoute
  readonly cache?: ReadCacheSetting
} & CapabilityCheckConfig

declare const READ: unique symbol
/** A read declared with {@link defineRead}. */
export type DefinedRead<TContract extends RouteContract = RouteContract> = ReadDeclaration<TContract> & { readonly [READ]: true }

const reads = new WeakSet<object>()

/** Whether `value` was made by {@link defineRead}. */
export function isDefinedRead(value: unknown): value is DefinedRead<any> {
  return typeof value === "object" && value !== null && reads.has(value)
}

const KEYS: ReadonlySet<string> = new Set(["contract", "routeKey", "moduleKey", "action", "returns", "load", "maxRows", "rateLimit", "audit", "consistency", "cache", "skipCapabilityCheck", "customCapabilityKey"])
const CACHE_KEYS: ReadonlySet<string> = new Set(["ttlMs", "maxEntryBytes", "reads", "shareAcrossCallers"])
const RATE_LIMIT_KEYS: ReadonlySet<string> = new Set(["max", "timeWindow", "algorithm", "cost", "consistency", "failureMode", "key"])

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

function assertKeys(where: string, value: object, allowed: ReadonlySet<string>): void {
  for (const key of Object.keys(value)) if (!allowed.has(key)) throw new ConfigurationError(`${where} has the unknown setting "${key}", which would have no effect. Fix: remove it, or use one of ${[...allowed].join(", ")}.`)
}

function assertWholeNumber(where: string, value: unknown, max = Number.MAX_SAFE_INTEGER): void {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > max) throw new ConfigurationError(`${where} is ${String(value)}, which is out of range. Fix: use a whole number from 1 to ${max}.`)
}

/** The schema of one record at `at`: an object, or the items of a list of objects. */
export function recordSchemaAt(output: ContractSchemaLike, at: string): ContractSchemaLike | undefined {
  const { node } = output
  const target = at === WHOLE_ANSWER ? output : node.kind === "object" && Object.hasOwn(node.properties, at) ? node.properties[at] : undefined
  if (target === undefined) return undefined
  const record: ContractSchemaLike = target.node.kind === "array" ? target.node.item : target
  return record.node.kind === "object" ? record : undefined
}

function assertReturns(where: string, returns: unknown, output: ContractSchemaLike): void {
  if (returns === "plain") return
  if (!isObject(returns)) throw new ConfigurationError(`${where} does not say what it returns, so no field rules could be applied. Fix: set returns to { entity, at }, or to "plain" when the answer shows no entity's record.`)
  assertKeys(`${where}: returns`, returns, new Set(["entity", "at"]))
  const { entity, at } = returns
  assertEntityDefinition(`${where}: returns.entity`, entity)
  if (typeof at !== "string") throw new ConfigurationError(`${where}: returns.at is missing, so the records could not be found in the answer. Fix: use "$" when the answer is the record or the list, or the name of the property that holds them, such as "items".`)
  const record = recordSchemaAt(output, at)
  if (record === undefined) throw new ConfigurationError(`${where}: returns.at is "${at}", but the contract's output has no record or list of records there. Fix: use "$" for the whole answer, or the name of an output property that is an object or an array of objects.`)
  const { properties } = record.node as Extract<ContractNode, { kind: "object" }>
  const unknown = Object.keys(properties).find((name) => !Object.hasOwn(entity.entity.fields, name))
  if (unknown !== undefined) throw new ConfigurationError(`${where}: the output declares "${unknown}" on a record of "${entity.entity.name}", which has no such field, so the field rules would always remove it. Fix: put it next to the records, or remove it.`)
}

function assertCache(where: string, cache: unknown, returns: ReadReturns): void {
  if (!isObject(cache)) throw new ConfigurationError(`${where}: cache must be an object, because it names the entities whose writes clear the answer. Fix: use { reads: [entity] }, or leave cache out to read live.`)
  assertKeys(`${where}: cache`, cache, CACHE_KEYS)
  if (cache.ttlMs !== undefined) assertWholeNumber(`${where}: cache.ttlMs`, cache.ttlMs)
  if (cache.maxEntryBytes !== undefined) assertWholeNumber(`${where}: cache.maxEntryBytes`, cache.maxEntryBytes)
  if (cache.shareAcrossCallers !== undefined && typeof cache.shareAcrossCallers !== "boolean") throw new ConfigurationError(`${where}: cache.shareAcrossCallers must be true or false. Fix: leave it out to keep each caller's answers apart.`)
  const { reads: entities } = cache
  if (!Array.isArray(entities) || entities.length === 0) throw new ConfigurationError(`${where}: cache.reads names no entity, so no write would ever clear the answer. Fix: list every entity that load reads.`)
  for (const entity of entities) {
    assertEntityDefinition(`${where}: each entity in cache.reads`, entity)
    if (entity.cache === false) throw new ConfigurationError(`${where}: cache.reads names "${entity.entity.name}", whose cache is off, so its writes clear nothing and the answer would stay old. Fix: turn its cache on (cache: { list: false, detail: false } keeps its own reads live), or remove cache from this read.`)
  }
  if (returns !== "plain" && !entities.includes(returns.entity)) throw new ConfigurationError(`${where} returns "${returns.entity.entity.name}" but cache.reads does not name it, so its writes would not clear the answer. Fix: add it to cache.reads.`)
}

function assertConsistency(where: string, consistency: unknown, contract: RouteContract): void {
  const names = [READ_CONSISTENCY_PARAMETER, READ_MAX_LAG_PARAMETER]
  if (consistency === undefined) {
    const taken = names.find((name) => Object.hasOwn(contract.query, name))
    if (taken !== undefined) throw new ConfigurationError(`${where}: the contract declares the query parameter "${taken}", but the read declares no consistency, so asking for it would do nothing. Fix: declare consistency, or rename the parameter.`)
    return
  }
  assertReadConsistencyRoute(`${where} consistency`, consistency)
  const needed = (consistency as EntityReadConsistencyRoute).allow.includes("bounded-stale") ? names : names.slice(0, 1)
  const missing = needed.find((name) => !Object.hasOwn(contract.query, name) || !contract.query[name]!.isOptional)
  if (missing !== undefined) throw new ConfigurationError(`${where} declares consistency, but its contract has no optional query parameter "${missing}", so callers could not see how to ask for it. Fix: add it to the contract's query as optional().`)
}

/**
 * Declares a custom read once: its route, who may call it, what it returns and how it is loaded. Everything that can be wrong with
 * the declaration is refused here, at startup. Build the handler with `createFrameworkReadHandler(runtime, read)`.
 */
export function defineRead<const TContract extends RouteContract>(declaration: ReadDeclaration<TContract>): DefinedRead<TContract> {
  if (!isObject(declaration)) throw new ConfigurationError("defineRead() needs a declaration object. Fix: pass { contract, routeKey, moduleKey, action, returns, load }.")
  const { contract, returns, rateLimit, audit, cache, maxRows } = declaration
  if (!isRouteContract(contract)) throw new ConfigurationError("defineRead() needs a contract made by defineRouteContract(), because a copy or a cast was never checked. Fix: pass the object defineRouteContract() returned.")
  const where = `Read "${contract.operationId}"`
  assertKeys(where, declaration, KEYS)
  if (contract.method !== "GET") throw new ConfigurationError(`${where} has a ${contract.method} contract, but a read changes nothing. Fix: use GET, or createFrameworkWriteHandler for a write.`)
  if (contract.exposure !== "authenticated") throw new ConfigurationError(`${where} has a public contract, and a custom read always needs a signed-in caller. Fix: use an authenticated contract, or publish the entity's own list or detail with publicRead.`)
  if (isContentNode(contract.output.node)) throw new ConfigurationError(`${where} answers with ${contract.output.node.kind} content, but a read answers with JSON so that its fields can be checked. Fix: declare a JSON output.`)
  if (Object.keys(contract.responseHeaders).length > 0) throw new ConfigurationError(`${where} declares responseHeaders, which a read cannot send, so its contract would be wrong. Fix: put the values in the output.`)
  for (const name of ["routeKey", "moduleKey", "action"] as const) {
    if (typeof declaration[name] !== "string" || declaration[name].trim() === "") throw new ConfigurationError(`${where} has no ${name}, so it could not be reached or permitted. Fix: set ${name} to a non-empty string.`)
  }
  if ((declaration.skipCapabilityCheck === true) === (typeof declaration.customCapabilityKey === "string" && declaration.customCapabilityKey !== "")) {
    throw new ConfigurationError(`${where} must say whether it needs a capability, so that none is skipped by accident. Fix: set either customCapabilityKey, or skipCapabilityCheck: true.`)
  }
  if (typeof declaration.load !== "function") throw new ConfigurationError(`${where} has no load function, so it has nothing to answer with. Fix: add load: async ({ input, persistence }) => ...`)
  if (maxRows !== undefined) assertWholeNumber(`${where}: maxRows`, maxRows, MAX_READ_MAX_ROWS)
  assertReturns(where, returns, contract.output)
  if ((rateLimit !== undefined) !== contract.rateLimited) {
    throw new ConfigurationError(`${where} and its contract disagree about a rate limit, so the API document would be wrong. Fix: set rateLimit on the read and rateLimited: true on the contract, or neither.`)
  }
  if (rateLimit !== undefined) {
    assertRateLimitSetting(where, contract.operationId, rateLimit)
    assertKeys(`${where}: rateLimit`, rateLimit, RATE_LIMIT_KEYS)
    if (rateLimit.key !== undefined && typeof rateLimit.key !== "function") throw new ConfigurationError(`${where}: rateLimit.key must be a function, because it is asked for each request. Fix: use (request, context) => string.`)
  }
  if (audit !== undefined) {
    if (!isObject(audit) || typeof audit.resource !== "string" || audit.resource.trim() === "") throw new ConfigurationError(`${where}: audit names no resource, so its records could not be found. Fix: use audit: { resource: "orders" }.`)
    assertKeys(`${where}: audit`, audit, new Set(["resource"]))
  } else if (returns !== "plain" && returns.entity.audit !== false && returns.entity.audit.readAudit === true) {
    throw new ConfigurationError(`${where} returns "${returns.entity.entity.name}", whose reads are audited, but declares no audit, so these reads would leave no record. Fix: add audit: { resource }.`)
  }
  assertConsistency(where, declaration.consistency, contract)
  if (cache !== undefined) assertCache(where, cache, returns)

  const read = Object.freeze({
    ...declaration,
    returns: returns === "plain" ? returns : Object.freeze({ ...returns }),
    ...(rateLimit === undefined ? {} : { rateLimit: Object.freeze({ ...rateLimit }) }),
    ...(audit === undefined ? {} : { audit: Object.freeze({ ...audit }) }),
    ...(declaration.consistency === undefined ? {} : { consistency: Object.freeze({ ...declaration.consistency, allow: Object.freeze([...declaration.consistency.allow]) }) }),
    ...(cache === undefined ? {} : { cache: Object.freeze({ ...cache, reads: Object.freeze([...cache.reads]) }) }),
  })
  reads.add(read)
  return read as unknown as DefinedRead<TContract>
}
