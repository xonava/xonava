import { crudIdempotencyMode, type CrudIdempotencyMode } from "../openapi/crudRoutes"
import type { CrudAction } from "../openapi/errorResponses"
import { CrudClientMisuseError } from "./errors"
import { describeCrudClient, type CrudClientOperation } from "./operations"
import { MAX_BOUNDED_STALE_LAG_MS } from "@xonava/core/query"
import { readConsistencyRouteFor } from "../http/crudHandlers/publicRead"
import { READ_CONSISTENCY_PARAMETER, READ_MAX_LAG_PARAMETER, resolveRequestedReadConsistency } from "../http/crudHandlers/readConsistency"
import { decodeFailure, exchange, isObject, malformedResponse, normalizeBaseUrl, resolveHeaders, resolveIdempotencyKey } from "./transport"
import type { CrudClient, CrudClientOptions, CrudClientResources, CrudDefaultListQuery, CrudReadConsistency, CrudReadOptions, CrudVersionedWriteOptions, CrudWriteOptions } from "./types"

/** The query string the list handler reads: scalars as text, `fields` comma-separated and any other object or array as JSON. */
export function serializeListQuery(query: object | undefined): string {
  if (query === undefined) return ""
  const params = new URLSearchParams()
  for (const [name, value] of Object.entries(query as Record<string, unknown>)) {
    if (value === undefined || value === null) continue
    if (typeof value === "string") params.append(name, value)
    else if (typeof value === "number" || typeof value === "boolean") params.append(name, String(value))
    else if (name === "fields" && Array.isArray(value) && value.every((field) => typeof field === "string")) params.append(name, value.join(","))
    else params.append(name, JSON.stringify(value))
  }
  return params.toString()
}

/**
 * The `consistency` (and `maxLagMs`) parameters of a read, checked against the route's own policy before anything is sent:
 * the same function the handler runs, so the client refuses exactly what the route would answer with 400.
 */
function consistencyParameters(resource: CrudClientResources[string], action: "list" | "detail", consistency: CrudReadConsistency | undefined, isPublic: boolean): URLSearchParams {
  const params = new URLSearchParams()
  if (consistency === undefined) return params
  if (typeof consistency === "string") params.set(READ_CONSISTENCY_PARAMETER, consistency)
  else if (isObject(consistency) && consistency.class === "bounded-stale" && Object.keys(consistency).every((key) => key === "class" || key === "maxLagMs")) {
    if (typeof consistency.maxLagMs !== "number" || !Number.isSafeInteger(consistency.maxLagMs) || consistency.maxLagMs < 0 || consistency.maxLagMs > MAX_BOUNDED_STALE_LAG_MS) {
      throw new CrudClientMisuseError(`consistency.maxLagMs must be a non-negative integer of at most ${String(MAX_BOUNDED_STALE_LAG_MS)} milliseconds`)
    }
    params.set(READ_CONSISTENCY_PARAMETER, "bounded-stale")
    params.set(READ_MAX_LAG_PARAMETER, String(consistency.maxLagMs))
  } else throw new CrudClientMisuseError("consistency must be strong, session, eventual or { class: \"bounded-stale\", maxLagMs }")
  try {
    resolveRequestedReadConsistency(params, readConsistencyRouteFor(resource.definition.readConsistency, action, isPublic))
  } catch (cause) {
    throw new CrudClientMisuseError(`The requested read consistency was refused for the ${action} route: ${cause instanceof Error ? cause.message : "Consistency is not accepted by this route"} Fix: send a consistency class the route allows, or change the entity readConsistency.`)
  }
  return params
}

/**
 * The paging parameters of a list, checked against the route's pagination before anything is sent (the handler refuses the same
 * combinations with 400): a cursor route takes `cursor` or `before` and `limit`, an offset route takes `page` and `pageSize`.
 */
function assertPagingParameters(resource: CrudClientResources[string], query: object | undefined): void {
  if (query === undefined) return
  const given = (name: string): boolean => Object.hasOwn(query, name) && (query as Record<string, unknown>)[name] !== undefined && (query as Record<string, unknown>)[name] !== null
  const cursorRoute = resource.definition.pagination?.strategy === "cursor"
  const cursorParameters = ["cursor", "before", "limit"].filter(given)
  const offsetParameters = ["page", "pageSize"].filter(given)
  if (cursorRoute && offsetParameters.length > 0) throw new CrudClientMisuseError(`${offsetParameters.join(" and ")} cannot be sent to a cursor-paginated list. Fix: page with cursor or before and limit.`)
  if (!cursorRoute && cursorParameters.length > 0) throw new CrudClientMisuseError(`${cursorParameters.join(" and ")} cannot be sent to a list that pages by offset. Fix: page with page and pageSize, or declare pagination: { strategy: "cursor" } on the entity.`)
  if (given("cursor") && given("before")) throw new CrudClientMisuseError("cursor and before cannot be combined. Fix: send the endCursor as cursor to page forward, or the startCursor as before to page back.")
}

/** The query string of a read: the list query, the `include` parameter (comma-separated) and the consistency parameters. */
function serializeReadQuery(query: object | undefined, include: readonly string[] | undefined, consistency: URLSearchParams): string {
  const params = new URLSearchParams(serializeListQuery(query))
  if (include !== undefined) params.set("include", include.join(","))
  for (const [name, value] of consistency) params.set(name, value)
  return params.toString()
}

/** The include paths of a read, refused before sending when the entity does not allowlist one for this route. */
function includeOf(resource: CrudClientResources[string], action: "list" | "detail", include: readonly string[] | undefined): readonly string[] | undefined {
  if (include === undefined) return undefined
  const allowed: readonly string[] = resource.definition.includes?.[action] ?? []
  if (!Array.isArray(include) || include.length === 0 || include.some((path) => typeof path !== "string" || !allowed.includes(path))) {
    throw new CrudClientMisuseError(`include must be a non-empty list of relation paths the entity allowlists for ${action}${allowed.length === 0 ? " (it allowlists none)" : `: ${allowed.join(", ")}`}`)
  }
  return [...new Set(include)]
}

interface Call {
  readonly id?: unknown
  readonly query?: object | undefined
  readonly include?: readonly string[] | undefined
  readonly consistency?: CrudReadConsistency | undefined
  readonly body?: unknown
  readonly version?: unknown
  readonly key?: string | undefined
  readonly signal?: AbortSignal | undefined
}

function buildClient(resources: CrudClientResources, options: CrudClientOptions, idempotencyModeOf: (action: CrudAction) => CrudIdempotencyMode | undefined): CrudClient<CrudClientResources> {
  const baseUrl = normalizeBaseUrl(options, "createCrudClient")
  const operations = describeCrudClient(resources, idempotencyModeOf)

  async function run(operation: CrudClientOperation, call: Call): Promise<unknown> {
    const write = operation.action === "create" || operation.action === "update" || operation.action === "delete"
    let path = operation.path
    if (path.includes("{id}")) {
      if ((typeof call.id !== "string" && typeof call.id !== "number") || String(call.id) === "") throw new CrudClientMisuseError(`${operation.method} needs the record id`)
      path = path.replace("{id}", encodeURIComponent(String(call.id)))
    }
    const key = resolveIdempotencyKey(options, operation.idempotency, call.key)
    // A public route is anonymous: the default headers (an `Authorization` token, a CSRF token) are never sent to it.
    const headers = await resolveHeaders(options, { hasBody: call.body !== undefined, key, versioned: operation.versioned, version: call.version, anonymous: operation.exposure === "public" })
    if (operation.action === "list") assertPagingParameters(resources[operation.resource]!, call.query)
    const queryString = operation.action === "list" || operation.action === "detail" ? serializeReadQuery(operation.action === "list" ? call.query : undefined, includeOf(resources[operation.resource]!, operation.action, call.include), consistencyParameters(resources[operation.resource]!, operation.action, call.consistency, operation.exposure === "public")) : ""
    const url = `${baseUrl}${path}${queryString === "" ? "" : `?${queryString}`}`
    const init: RequestInit = {
      method: operation.httpMethod,
      headers,
      ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
      // Never a cookie to a public route, whatever the client's default.
      ...(operation.exposure === "public" ? { credentials: "omit" as const } : options.credentials === undefined ? {} : { credentials: options.credentials }),
      ...(call.signal === undefined ? {} : { signal: call.signal }),
    }
    const withKey = <T extends object>(result: T): T => (write && key !== undefined ? { ...result, idempotencyKey: key } : result)

    const received = await exchange(options, { url, init, label: `${operation.httpMethod} ${path}`, key })
    const { response, parsed, meta } = received

    if (response.status < 200 || response.status > 299) return withKey(decodeFailure(received))

    const malformed = (): never => malformedResponse(`${operation.httpMethod} ${path}`, response.status, key)
    if (!isObject(parsed)) return malformed()
    if (operation.action === "list") {
      if (!Array.isArray(parsed.rows)) return malformed()
      return { ok: true, ...meta, outcome: "page", data: parsed }
    }
    if (operation.action === "delete") return withKey({ ok: true, ...meta, outcome: "deleted", data: parsed })
    const outsideReason = operation.action === "create" ? "CREATED_OUTSIDE_READ_SCOPE" : operation.action === "update" ? "UPDATED_OUTSIDE_READ_SCOPE" : undefined
    if (outsideReason !== undefined && Object.keys(parsed).length === 2 && parsed.success === true && parsed.reason === outsideReason) {
      return withKey({ ok: true, ...meta, outcome: "outside-read-scope", data: parsed })
    }
    return withKey({ ok: true, ...meta, outcome: "record", data: parsed })
  }

  const call = (name: string, action: CrudAction, input: Call): Promise<unknown> => {
    const operation = operations.find((candidate) => candidate.resource === name && candidate.action === action)
    return operation === undefined
      ? Promise.reject(new CrudClientMisuseError(`The ${action} route of "${name}" is disabled by its entity, so the client will not call it. Fix: enable the ${action} route on the entity, or do not call it.`))
      : run(operation, input)
  }

  const client: Record<string, unknown> = {}
  for (const name of Object.keys(resources)) {
    client[name] = {
      list: (query?: CrudDefaultListQuery, callOptions?: CrudReadOptions) => call(name, "list", { query, include: callOptions?.include, consistency: callOptions?.consistency, signal: callOptions?.signal }),
      get: (id: unknown, callOptions?: CrudReadOptions) => call(name, "detail", { id, include: callOptions?.include, consistency: callOptions?.consistency, signal: callOptions?.signal }),
      create: (body: unknown, callOptions?: CrudWriteOptions) => call(name, "create", { body, key: callOptions?.idempotencyKey, signal: callOptions?.signal }),
      update: (id: unknown, patch: unknown, callOptions?: CrudVersionedWriteOptions) => call(name, "update", { id, body: patch, version: callOptions?.version, key: callOptions?.idempotencyKey, signal: callOptions?.signal }),
      delete: (id: unknown, callOptions?: CrudVersionedWriteOptions) => call(name, "delete", { id, version: callOptions?.version, key: callOptions?.idempotencyKey, signal: callOptions?.signal }),
    }
  }
  return Object.freeze(client) as unknown as CrudClient<CrudClientResources>
}

/**
 * A typed Fetch client for the routes `CRUD()` serves, derived from the same compiled definitions and route bindings the OpenAPI
 * document is generated from (no code generation, no parsing of the document). Each resource has `list`, `get`, `create`,
 * `update` and `delete`; each returns a result with `ok`, and an HTTP error status is a result with `ok: false`, never an
 * exception. It throws {@link CrudClientMisuseError} before sending when it is used wrongly and {@link CrudClientTransportError}
 * when the request does not complete.
 *
 * A write whose operation requires an idempotency key gets an `Idempotency-Key` automatically (`crypto.randomUUID()`, or the
 * `idempotencyKey` option); the result carries the key, and passing it back as `idempotencyKey` retries the write safely. The
 * header is not sent for an operation whose policy is `derived` or `forbidden`. `update` and `delete` send `If-Match` with
 * the `version` you pass, as a strong entity tag.
 */
export function createCrudClient<const TResources extends CrudClientResources>(resources: TResources, options: CrudClientOptions): CrudClient<TResources> {
  return buildClient(resources, options, crudIdempotencyMode) as unknown as CrudClient<TResources>
}

/** The client with an explicit idempotency policy table. Tests use it to hold the `derived` and `forbidden` paths; the public entry point reads the built-in CRUD policy. */
export const buildCrudClientWithPolicy = buildClient
