import { ConfigurationError } from "../domain/errors.js"
import { MAX_BOUNDED_STALE_LAG_MS } from "../query/readConsistency.js"

/**
 * The classes an HTTP caller may ask for. `transaction` is not one of them: a single HTTP read does not run inside an operation
 * transaction, so there is nothing for it to read its own writes from.
 */
export type HttpReadConsistencyClass = "strong" | "session" | "eventual" | "bounded-stale"
export const HTTP_READ_CONSISTENCY_CLASSES: readonly HttpReadConsistencyClass[] = Object.freeze(["strong", "session", "eventual", "bounded-stale"] as const)
/** The read routes that take a `consistency` query parameter. */
export type ReadConsistencyRouteKey = "list" | "detail"

/** What one read route accepts. The route, never the caller, decides every field here. */
export interface EntityReadConsistencyRoute {
  /** The classes a caller may request. A class not listed is refused with 400. `bounded-stale` is opt-in. */
  readonly allow: readonly HttpReadConsistencyClass[]
  /** Required with `bounded-stale`: the tightest `maxLagMs` a caller may ask for. A smaller value is refused, never loosened. */
  readonly minLagMs?: number
  /** Whether a `bounded-stale` read no replica can prove may be served by the primary. Never taken from the caller. Default `false`. */
  readonly fallbackToPrimary?: boolean
}
export interface EntityReadConsistencyConfig {
  readonly list?: EntityReadConsistencyRoute
  readonly detail?: EntityReadConsistencyRoute
}
/** A route's policy with every default applied. */
export interface ResolvedReadConsistencyRoute {
  readonly allow: readonly HttpReadConsistencyClass[]
  readonly minLagMs?: number
  readonly fallbackToPrimary: boolean
}

/** What a route accepts when the entity declares nothing: exactly the classes the HTTP routes accepted before `bounded-stale`. */
export const DEFAULT_READ_CONSISTENCY_ROUTE: ResolvedReadConsistencyRoute = Object.freeze({ allow: Object.freeze(["strong", "session", "eventual"] as const), fallbackToPrimary: false })

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/** Checks one route's policy. `where` names the declaration, as in `Entity "order" readConsistency.list`. */
export function assertReadConsistencyRoute(where: string, value: unknown): void {
  if (!isPlainObject(value)) throw new ConfigurationError(`${where} must be an object.`)
  for (const key of Object.keys(value)) {
    if (key !== "allow" && key !== "minLagMs" && key !== "fallbackToPrimary") throw new ConfigurationError(`${where} declares unknown key "${key}". Fix: use only allow, minLagMs and fallbackToPrimary.`)
  }
  const { allow, minLagMs, fallbackToPrimary } = value
  if (!Array.isArray(allow)) throw new ConfigurationError(`${where}.allow must be an array of read consistency classes`)
  const seen = new Set<unknown>()
  for (const entry of allow) {
    if (!HTTP_READ_CONSISTENCY_CLASSES.includes(entry as HttpReadConsistencyClass)) {
      throw new ConfigurationError(`${where}.allow lists "${String(entry)}", which an HTTP caller may not request. Fix: list only ${HTTP_READ_CONSISTENCY_CLASSES.join(", ")}.`)
    }
    if (seen.has(entry)) throw new ConfigurationError(`${where}.allow lists "${String(entry)}" twice. Fix: list each class once.`)
    seen.add(entry)
  }
  const bounded = seen.has("bounded-stale")
  if (bounded) {
    if (typeof minLagMs !== "number" || !Number.isSafeInteger(minLagMs) || minLagMs < 0 || minLagMs > MAX_BOUNDED_STALE_LAG_MS) {
      throw new ConfigurationError(`${where}.minLagMs must be a non-negative safe integer of at most ${MAX_BOUNDED_STALE_LAG_MS} when bounded-stale is allowed.`)
    }
  } else if (minLagMs !== undefined || fallbackToPrimary !== undefined) {
    throw new ConfigurationError(`${where} sets minLagMs or fallbackToPrimary but does not allow bounded-stale, so they would never apply. Fix: add "bounded-stale" to allow, or remove them.`)
  }
  if (fallbackToPrimary !== undefined && typeof fallbackToPrimary !== "boolean") throw new ConfigurationError(`${where}.fallbackToPrimary must be a boolean`)
}

/** Validates an entity's `readConsistency` declaration. Anything but a well-formed policy is a configuration error. */
export function assertEntityReadConsistency(entityName: string, config: unknown): void {
  if (config === undefined) return
  if (!isPlainObject(config)) throw new ConfigurationError(`Entity "${entityName}" has a readConsistency that is not an object. Fix: declare readConsistency as { list?: policy, detail?: policy }.`)
  for (const [route, value] of Object.entries(config)) {
    if (route !== "list" && route !== "detail") throw new ConfigurationError(`Entity "${entityName}" declares readConsistency for unknown route "${route}". Fix: use only list and detail.`)
    if (value !== undefined) assertReadConsistencyRoute(`Entity "${entityName}" readConsistency.${route}`, value)
  }
}

/** The policy of one route with defaults applied. An undeclared route accepts `strong`, `session` and `eventual`, with no fallback. */
export function resolveReadConsistencyRoute(config: EntityReadConsistencyConfig | undefined, route: ReadConsistencyRouteKey): ResolvedReadConsistencyRoute {
  const declared = config?.[route]
  if (declared === undefined) return DEFAULT_READ_CONSISTENCY_ROUTE
  return Object.freeze({
    allow: Object.freeze([...declared.allow]),
    ...(declared.minLagMs !== undefined ? { minLagMs: declared.minLagMs } : {}),
    fallbackToPrimary: declared.fallbackToPrimary === true,
  })
}
