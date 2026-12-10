import { ValidationError } from "@xonava/core/domain"
import { HTTP_READ_CONSISTENCY_CLASSES, type HttpReadConsistencyClass, type ResolvedReadConsistencyRoute } from "@xonava/core/entity"
import { MAX_BOUNDED_STALE_LAG_MS, type ReadConsistencyDeclaration, type ReadSourceReport } from "@xonava/core/query"

/** The query parameter that names the class a caller asks for. */
export const READ_CONSISTENCY_PARAMETER = "consistency"
/** The query parameter that carries the bound of a `bounded-stale` request, in milliseconds. */
export const READ_MAX_LAG_PARAMETER = "maxLagMs"
/** A caller never decides this; sending it is refused. */
const FORBIDDEN_FALLBACK_PARAMETER = "fallbackToPrimary"

/** `primary` or `replica`: what served the read. Sent only when the read ran (a response served from cache has none, and a read that declares a class is never cached). */
export const READ_SOURCE_HEADER = "x-xonava-read-source"
/** The lag, in whole milliseconds, the serving source was proven to be within. Sent for a `bounded-stale` read. */
export const READ_LAG_HEADER = "x-xonava-read-lag-ms"
/** `primary` when a `bounded-stale` read no replica could prove was served by the primary because the route allows it. */
export const READ_FALLBACK_HEADER = "x-xonava-read-fallback"

const LAG_PATTERN = /^(0|[1-9]\d{0,9})$/

function single(searchParams: URLSearchParams, name: string): string | undefined {
  const values = searchParams.getAll(name)
  if (values.length > 1) throw new ValidationError(`Duplicate query parameter: ${name}`)
  return values[0]
}

/**
 * Turns the `consistency` and `maxLagMs` query parameters into the declaration the read runs under, or `undefined` when the
 * caller asked for none. Everything is checked against the route's policy and nothing is clamped: a class the route does not
 * accept, a bound below its floor, a malformed bound, a bound with a class that takes none, `transaction` and any attempt to
 * set `fallbackToPrimary` are all 400. `fallbackToPrimary` of the declaration is the route's, never the caller's.
 */
export function resolveRequestedReadConsistency(searchParams: URLSearchParams, route: ResolvedReadConsistencyRoute): ReadConsistencyDeclaration | undefined {
  if (searchParams.has(FORBIDDEN_FALLBACK_PARAMETER)) throw new ValidationError("fallbackToPrimary is decided by the route and cannot be requested")
  const requested = single(searchParams, READ_CONSISTENCY_PARAMETER)
  const rawLag = single(searchParams, READ_MAX_LAG_PARAMETER)
  if (requested === undefined) {
    if (rawLag !== undefined) throw new ValidationError("maxLagMs requires consistency=bounded-stale")
    return undefined
  }
  if (requested === "transaction") throw new ValidationError("consistency=transaction is not available over HTTP: a single read does not run inside an operation transaction")
  if (!HTTP_READ_CONSISTENCY_CLASSES.includes(requested as HttpReadConsistencyClass)) throw new ValidationError(`consistency must be one of ${route.allow.join(", ")}`)
  if (!route.allow.includes(requested as HttpReadConsistencyClass)) throw new ValidationError(`consistency=${requested} is not accepted by this route; it accepts ${route.allow.join(", ") || "none"}`)
  if (requested !== "bounded-stale") {
    if (rawLag !== undefined) throw new ValidationError("maxLagMs applies only to consistency=bounded-stale")
    return requested as "strong" | "session" | "eventual"
  }
  if (rawLag === undefined) throw new ValidationError("consistency=bounded-stale requires maxLagMs")
  if (!LAG_PATTERN.test(rawLag)) throw new ValidationError("maxLagMs must be a non-negative integer number of milliseconds")
  const maxLagMs = Number(rawLag)
  if (maxLagMs > MAX_BOUNDED_STALE_LAG_MS) throw new ValidationError(`maxLagMs must be at most ${MAX_BOUNDED_STALE_LAG_MS}`)
  // The floor is present whenever bounded-stale is allowed (validated when the entity is defined).
  if (maxLagMs < route.minLagMs!) throw new ValidationError(`maxLagMs must be at least ${route.minLagMs} for this route`)
  return { class: "bounded-stale", maxLagMs, fallbackToPrimary: route.fallbackToPrimary }
}

/** Tells the caller what served its read. */
export function applyReadSourceHeaders(response: Response, report: ReadSourceReport | undefined): Response {
  if (!report) return response
  response.headers.set(READ_SOURCE_HEADER, report.topology)
  if (report.lagMs !== undefined) response.headers.set(READ_LAG_HEADER, String(Math.ceil(report.lagMs)))
  if (report.fellBackToPrimary) response.headers.set(READ_FALLBACK_HEADER, "primary")
  return response
}
