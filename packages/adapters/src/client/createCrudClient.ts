import { MAX_IDEMPOTENCY_KEY_LENGTH } from "../http/idempotency"
import { crudIdempotencyMode, type CrudIdempotencyMode } from "../openapi/crudRoutes"
import type { CrudAction } from "../openapi/errorResponses"
import { CrudClientMisuseError, CrudClientTransportError } from "./errors"
import { describeCrudClient, type CrudClientOperation } from "./operations"
import { MAX_BOUNDED_STALE_LAG_MS } from "@xonava/core/query"
import { readConsistencyRouteFor } from "../http/crudHandlers/publicRead"
import { READ_CONSISTENCY_PARAMETER, READ_FALLBACK_HEADER, READ_LAG_HEADER, READ_MAX_LAG_PARAMETER, READ_SOURCE_HEADER, resolveRequestedReadConsistency } from "../http/crudHandlers/readConsistency"
import type { CrudClient, CrudClientOptions, CrudClientResources, CrudDefaultListQuery, CrudFailure, CrudReadConsistency, CrudReadOptions, CrudReadSource, CrudVersionedWriteOptions, CrudWriteOptions } from "./types"

const PRINTABLE_ASCII = /^[\x20-\x7e]+$/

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
    throw new CrudClientMisuseError(`${cause instanceof Error ? cause.message : "consistency is not accepted by this route"} (${action})`)
  }
  return params
}

/** The query string of a read: the list query, the `include` parameter (comma-separated) and the consistency parameters. */
function serializeReadQuery(query: object | undefined, include: readonly string[] | undefined, consistency: URLSearchParams): string {
  const params = new URLSearchParams(serializeListQuery(query))
  if (include !== undefined) params.set("include", include.join(","))
  for (const [name, value] of consistency) params.set(name, value)
  return params.toString()
}

/** What the response headers say served the read; a header that is not exactly what the server sends is ignored. */
function readSourceOf(headers: Headers): CrudReadSource | undefined {
  const source = headers.get(READ_SOURCE_HEADER)
  if (source !== "primary" && source !== "replica") return undefined
  const lag = headers.get(READ_LAG_HEADER)
  return { source, lagMs: lag !== null && /^\d+$/.test(lag) ? Number(lag) : undefined, fellBackToPrimary: headers.get(READ_FALLBACK_HEADER) === "primary" }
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

function strongEtag(version: unknown): string {
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 0) {
    throw new CrudClientMisuseError("version must be a non-negative safe integer: the version of the record you read")
  }
  return `"${String(version)}"`
}

function assertIdempotencyKey(key: unknown): string {
  if (typeof key !== "string" || key.length === 0 || key.length > MAX_IDEMPOTENCY_KEY_LENGTH || key.trim() !== key || !PRINTABLE_ASCII.test(key)) {
    throw new CrudClientMisuseError(`An Idempotency-Key must be 1 to ${String(MAX_IDEMPOTENCY_KEY_LENGTH)} printable ASCII characters without surrounding spaces`)
  }
  return key
}

function generateIdempotencyKey(): string {
  const randomUUID = (globalThis.crypto as { randomUUID?: () => string } | undefined)?.randomUUID
  if (typeof randomUUID !== "function") throw new CrudClientMisuseError("crypto.randomUUID is not available here: pass the idempotencyKey option to createCrudClient")
  return randomUUID.call(globalThis.crypto)
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseJson(text: string): unknown {
  if (text === "") return undefined
  try { return JSON.parse(text) } catch { return undefined }
}

function retryAfterSeconds(headers: Headers): number | undefined {
  const value = headers.get("retry-after")
  return value !== null && /^\d+$/.test(value) ? Number(value) : undefined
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
  if (typeof options.baseUrl !== "string" || options.baseUrl.trim() === "") throw new CrudClientMisuseError("createCrudClient needs a baseUrl")
  const baseUrl = options.baseUrl.replace(/\/+$/, "")
  const operations = describeCrudClient(resources, idempotencyModeOf)

  async function resolveHeaders(operation: CrudClientOperation, call: Call, key: string | undefined): Promise<Headers> {
    // A public route is anonymous: the default headers (an `Authorization` token, a CSRF token) are never sent to it.
    const configured = operation.exposure === "public" ? undefined : typeof options.headers === "function" ? await options.headers() : options.headers
    const headers = new Headers(configured)
    // The operation's policy decides this header: a default header must not send a key the operation refuses.
    headers.delete("Idempotency-Key")
    headers.set("Accept", "application/json")
    if (call.body !== undefined) headers.set("Content-Type", "application/json")
    if (key !== undefined) headers.set("Idempotency-Key", key)
    if (operation.versioned) headers.set("If-Match", strongEtag(call.version))
    return headers
  }

  async function run(operation: CrudClientOperation, call: Call): Promise<unknown> {
    const write = operation.action === "create" || operation.action === "update" || operation.action === "delete"
    let path = operation.path
    if (path.includes("{id}")) {
      if ((typeof call.id !== "string" && typeof call.id !== "number") || String(call.id) === "") throw new CrudClientMisuseError(`${operation.method} needs the record id`)
      path = path.replace("{id}", encodeURIComponent(String(call.id)))
    }
    const key = operation.idempotency === "required"
      ? assertIdempotencyKey(call.key ?? options.idempotencyKey?.() ?? generateIdempotencyKey())
      : undefined
    const headers = await resolveHeaders(operation, call, key)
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

    let response: Response
    let text: string
    try {
      const send = options.fetch ?? ((input: string, requestInit: RequestInit) => globalThis.fetch(input, requestInit))
      response = await send(url, init)
      text = await response.text()
    } catch (cause) {
      throw new CrudClientTransportError(`${operation.httpMethod} ${path} did not complete: ${cause instanceof Error ? cause.message : String(cause)}`, { cause, idempotencyKey: key })
    }
    const parsed = parseJson(text)
    const meta = { status: response.status, headers: response.headers, requestId: response.headers.get("x-request-id") ?? undefined, readSource: readSourceOf(response.headers) }

    if (response.status < 200 || response.status > 299) {
      const envelope = isObject(parsed) && typeof parsed.code === "string" && typeof parsed.error === "string" ? parsed : undefined
      const failure: CrudFailure = {
        ok: false,
        ...meta,
        error: envelope === undefined
          ? { code: "UNEXPECTED_RESPONSE", message: `HTTP ${String(response.status)}`, details: parsed ?? (text === "" ? undefined : text) }
          : { code: envelope.code as string, message: envelope.error as string, details: envelope.details },
        retryAfterSeconds: retryAfterSeconds(response.headers),
      }
      return withKey(failure)
    }

    const malformed = (): never => { throw new CrudClientTransportError(`${operation.httpMethod} ${path} answered ${String(response.status)} with a body that is not the expected JSON object`, { idempotencyKey: key }) }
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
      ? Promise.reject(new CrudClientMisuseError(`The ${action} route of "${name}" is disabled by its entity`))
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
