import { deref, documentedOperations, isJsonObject, schemaContext, validateOpenApiDocument, type DocumentedOperation, type JsonObject } from "./document"
import { validateJsonSchema, type JsonSchema } from "./jsonSchema"
import { mediaTypeAllowed, scalarFromText } from "@xonava/core/serialization"

type CrudAction = "list" | "detail" | "create" | "update" | "delete"
const ACTIONS: readonly CrudAction[] = ["list", "detail", "create", "update", "delete"]

/** The part of an `OpenApiCrudResource` (`@xonava/adapters/openapi`) the behaviour check reads. */
export interface OpenApiHarnessResource {
  readonly definition: {
    readonly moduleKey: string
    readonly entity: { readonly primaryKey?: string; readonly versionField?: string }
    readonly optimisticConcurrency?: { readonly versionField?: string }
    readonly routes: Readonly<Record<CrudAction, boolean>>
  }
  readonly routeBindings: { readonly [action: string]: { readonly method: string; readonly pathTemplate: string } | undefined }
}

export interface OpenApiHarnessCompiled {
  readonly resources: readonly OpenApiHarnessResource[]
}

export interface OpenApiHarnessFixture {
  /** A body the create handler accepts. */
  readonly create: unknown
  /** A body the update handler accepts for a record created from `create`. */
  readonly update: unknown
  /** The record to work on when the module disables `create`. */
  readonly existing?: () => Promise<Readonly<Record<string, unknown>>>
}

type QueryValue = string | number | boolean

/**
 * One request to a declared route (`defineRouteContract`): its path parameters, query, body and extra headers. An array query
 * parameter is an array. A `binary()` or `text()` body is a `Uint8Array` or a string, sent as it is, as `contentType` (by default
 * the first documented media type).
 */
export interface OpenApiHarnessRequest {
  readonly path?: Readonly<Record<string, string | number>>
  readonly query?: Readonly<Record<string, QueryValue | readonly QueryValue[]>>
  readonly body?: unknown
  readonly contentType?: string
  readonly headers?: Readonly<Record<string, string>>
}

/** What the behaviour check needs to drive one declared route, keyed in `operations` by its `operationId`. */
export interface OpenApiHarnessOperationFixture {
  /**
   * A request the handler accepts, made fresh for every probe so it can carry the current state (a record id, its version).
   * It must succeed with the documented success status.
   */
  readonly request: () => OpenApiHarnessRequest | Promise<OpenApiHarnessRequest>
  /** Requests that provoke an error the contract declares: each must answer exactly this status and, when given, this code. */
  readonly errors?: readonly {
    readonly name: string
    readonly request: () => OpenApiHarnessRequest | Promise<OpenApiHarnessRequest>
    readonly status: number
    readonly code?: string
  }[]
}

export interface OpenApiHarnessOptions {
  /** Sends a request to the application under test: the real handlers behind the real HTTP router. */
  readonly fetch: (request: Request) => Promise<Response>
  /** Headers the application's session resolution accepts. They are sent only to operations the document secures. */
  readonly authenticatedHeaders: Readonly<Record<string, string>>
  /** Request fixtures by module key. */
  readonly fixtures: Readonly<Record<string, OpenApiHarnessFixture>>
  /** Declared routes (custom operations, hand-written endpoints) by `operationId`: every one is driven, and the document may describe no route without one. */
  readonly operations?: Readonly<Record<string, OpenApiHarnessOperationFixture>>
  readonly origin?: string
}

export interface OpenApiHarnessReport {
  /** Every response the check received: its operation, status and error code. */
  readonly observed: readonly { readonly operationId: string; readonly status: number; readonly code?: string }[]
  /** Documented statuses no scenario provoked. */
  readonly unexercised: readonly { readonly operationId: string; readonly status: string }[]
}

export class OpenApiMismatchError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`The OpenAPI document does not match the handlers (${String(problems.length)} problem${problems.length === 1 ? "" : "s"}):\n- ${problems.join("\n- ")}\nFix: change the handlers or the document so they agree, then run the check again.`)
    this.name = "OpenApiMismatchError"
  }
}

interface Reply { readonly status: number; readonly body: unknown; readonly headers: Headers }
interface Sent {
  readonly path?: string
  readonly pathParams?: Readonly<Record<string, string | number>>
  readonly query?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: string | Uint8Array
  /** A body that is not JSON declares its `Content-Length`, unless this is `false`. */
  readonly length?: boolean
  readonly contentType?: string | null
  readonly authenticated?: boolean
  readonly omit?: string
}

function withoutQuery(input: Sent, name: string): Sent {
  const { query, ...rest } = input
  const remaining = new URLSearchParams(query ?? "")
  remaining.delete(name)
  return remaining.size === 0 ? rest : { ...rest, query: remaining.toString() }
}

const array = (value: unknown): unknown[] => Array.isArray(value) ? value : []

function parameterList(operation: JsonObject): JsonObject[] {
  return array(operation.parameters).filter(isJsonObject)
}

function templated(template: string): string {
  return template.replaceAll(/:([A-Za-z_][A-Za-z0-9_]*)/g, "{$1}")
}

export async function assertOpenApiMatchesHandlers(compiled: OpenApiHarnessCompiled, document: unknown, options: OpenApiHarnessOptions): Promise<OpenApiHarnessReport> {
  const problems: string[] = validateOpenApiDocument(document)
  if (problems.length > 0) throw new OpenApiMismatchError(problems)
  const operations = documentedOperations(document)
  const origin = options.origin ?? "https://api.example.test"
  const context = schemaContext(document)
  const observed: { operationId: string; status: number; code?: string }[] = []

  // Every route the compiled bindings serve is documented, and nothing else is.
  const expected = new Map<string, string>()
  for (const resource of compiled.resources) {
    for (const action of ACTIONS) {
      if (!resource.definition.routes[action]) continue
      const binding = resource.routeBindings[action]
      if (binding === undefined) { problems.push(`${resource.definition.moduleKey}.${action}: the route is enabled but has no binding`); continue }
      expected.set(`${binding.method.toUpperCase()} ${templated(binding.pathTemplate)}`, `${resource.definition.moduleKey}.${action}`)
    }
  }
  const operationFixtures = options.operations ?? {}
  for (const operationId of Object.keys(operationFixtures)) {
    const entry = operations.find((candidate) => candidate.operation.operationId === operationId)
    if (entry === undefined) problems.push(`${operationId}: a fixture is given, but the document does not describe an operation with this id`)
    else expected.set(`${entry.method} ${entry.path}`, operationId)
  }
  const documented = new Map<string, DocumentedOperation>(operations.map((entry) => [`${entry.method} ${entry.path}`, entry]))
  for (const [key, name] of expected) if (!documented.has(key)) problems.push(`${name} serves ${key}, which the document does not describe`)
  for (const key of documented.keys()) if (!expected.has(key)) problems.push(`the document describes ${key}, which no handler serves`)

  const bodyOf = (bytes: Uint8Array): unknown => {
    const text = new TextDecoder().decode(bytes)
    if (text === "") return undefined
    try { return JSON.parse(text) as unknown } catch { return text }
  }
  const operationFor = (resource: OpenApiHarnessResource, action: CrudAction): DocumentedOperation | undefined => {
    const binding = resource.routeBindings[action]
    return binding === undefined ? undefined : documented.get(`${binding.method.toUpperCase()} ${templated(binding.pathTemplate)}`)
  }

  const send = async (entry: DocumentedOperation, label: string, input: Sent = {}): Promise<Reply> => {
    const operationId = String(entry.operation.operationId)
    const secured = array(entry.operation.security).length > 0
    const headers = new Headers()
    if ((input.authenticated ?? true) && secured) for (const [name, value] of Object.entries(options.authenticatedHeaders)) headers.set(name, value)
    for (const parameter of parameterList(entry.operation)) {
      if (parameter.in === "header" && parameter.name === "Idempotency-Key" && input.omit !== "Idempotency-Key") headers.set("Idempotency-Key", crypto.randomUUID())
    }
    for (const [name, value] of Object.entries(input.headers ?? {})) headers.set(name, value)
    if (input.omit !== undefined) headers.delete(input.omit)
    if (input.body !== undefined && input.contentType !== null) headers.set("content-type", input.contentType ?? "application/json")
    if (input.body !== undefined && input.length === true) headers.set("content-length", String(typeof input.body === "string" ? new TextEncoder().encode(input.body).byteLength : input.body.byteLength))
    const path = entry.path.replaceAll(/\{([^}]+)\}/g, (_match, name: string) => encodeURIComponent(String(input.pathParams?.[name] ?? (name === "id" ? input.path ?? "00000000-0000-4000-8000-000000000000" : "unknown"))))
    const request = new Request(`${origin}${path}${input.query === undefined ? "" : `?${input.query}`}`, { method: entry.method, headers, ...(input.body === undefined ? {} : { body: input.body as BodyInit }) })
    const response = await options.fetch(request)
    const bytes = new Uint8Array(await response.arrayBuffer())
    const body = bodyOf(bytes)
    const status = String(response.status)
    const responses = isJsonObject(entry.operation.responses) ? entry.operation.responses : {}
    const spec = deref(document, Object.hasOwn(responses, status) ? responses[status] : responses.default)
    const code = isJsonObject(body) && typeof body.code === "string" ? body.code : undefined
    observed.push({ operationId, status: response.status, ...(code === undefined ? {} : { code }) })
    const where = `${label} (${entry.method} ${entry.path}) answered ${status}`
    if (!isJsonObject(spec)) {
      problems.push(`${where}, which the operation does not document`)
      return { status: response.status, body, headers: response.headers }
    }
    const content = isJsonObject(spec.content) ? spec.content : {}
    const types = Object.keys(content)
    const contentType = response.headers.get("content-type")
    if (types.length === 0) {
      if (bytes.byteLength > 0) problems.push(`${where} with a body, which the operation documents as empty`)
      if (contentType !== null) problems.push(`${where} with content-type ${contentType}, which the operation documents as empty`)
    } else if (types.length === 1 && types[0] === "application/json") {
      const media = content["application/json"] as JsonObject
      if (!(contentType ?? "").toLowerCase().startsWith("application/json")) problems.push(`${where} with content-type ${String(contentType)}, not application/json`)
      if (media.schema !== undefined) for (const problem of validateJsonSchema(media.schema as JsonSchema, body, context)) problems.push(`${where}: ${problem}`)
    } else if (!mediaTypeAllowed(types, contentType)) {
      problems.push(`${where} with content-type ${String(contentType)}, not ${types.join(" or ")}`)
    } else {
      const media = content[types.find((type) => mediaTypeAllowed([type], contentType))!] as JsonObject
      const maxBytes = media["x-xonava-max-bytes"]
      if (typeof maxBytes === "number" && bytes.byteLength > maxBytes) problems.push(`${where} with ${String(bytes.byteLength)} bytes, more than the documented ${String(maxBytes)}`)
      if (media.schema !== undefined) {
        try {
          for (const problem of validateJsonSchema(media.schema as JsonSchema, new TextDecoder("utf-8", { fatal: true }).decode(bytes), context)) problems.push(`${where}: ${problem}`)
        } catch { problems.push(`${where} with a body that is not UTF-8 text`) }
      }
    }
    for (const [name, header] of Object.entries(isJsonObject(spec.headers) ? spec.headers : {})) {
      if (!isJsonObject(header)) continue
      const value = response.headers.get(name)
      if (header.required === true && value === null) problems.push(`${where} without the documented header ${name}`)
      if (value !== null && isJsonObject(header.schema)) for (const problem of validateJsonSchema(header.schema as JsonSchema, scalarFromText(header.schema as JsonSchema, value), context)) problems.push(`${where}: header ${name}: ${problem}`)
    }
    return { status: response.status, body, headers: response.headers }
  }
  const expectError = (label: string, reply: Reply, status: number, code?: string): void => {
    const actualCode = isJsonObject(reply.body) ? reply.body.code : undefined
    if (reply.status !== status) problems.push(`${label}: expected ${String(status)}, received ${String(reply.status)}${typeof actualCode === "string" ? ` ${actualCode}` : ""}`)
    else if (code !== undefined && actualCode !== code) problems.push(`${label}: expected code ${code}, received ${String(actualCode)}`)
  }
  const expectOk = (label: string, reply: Reply, status: number): void => {
    if (reply.status !== status) problems.push(`${label}: expected ${String(status)}, received ${String(reply.status)} ${JSON.stringify(reply.body)}`)
  }

  // Undocumented methods on a documented path are not served.
  for (const entry of operations) {
    for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
      if (documented.has(`${method} ${entry.path}`)) continue
      const response = await options.fetch(new Request(`${origin}${entry.path.replaceAll(/\{[^}]+\}/g, () => crypto.randomUUID())}`, { method, headers: new Headers(options.authenticatedHeaders), ...(method === "GET" ? {} : { body: "{}" }) }))
      await response.body?.cancel()
      if (response.status !== 404 && response.status !== 405) problems.push(`${method} ${entry.path} answered ${String(response.status)}, but the document does not describe it`)
    }
  }

  // The documented required headers and query parameters are enforced: omit each from an otherwise valid request.
  const requiredProbe = async (entry: DocumentedOperation, label: string, valid: Sent): Promise<void> => {
    for (const parameter of parameterList(entry.operation)) {
      if (parameter.required !== true || parameter.in === "path") continue
      const name = String(parameter.name)
      const missing = parameter["x-xonava-missing-response"]
      if (!isJsonObject(missing) || typeof missing.status !== "number") { problems.push(`${label}: required ${String(parameter.in)} parameter ${name} documents no response for its absence`); continue }
      const reply = await send(entry, `${label} without ${name}`, parameter.in === "header" ? { ...valid, omit: name } : withoutQuery(valid, name))
      expectError(`${label} without ${name}`, reply, missing.status, typeof missing.code === "string" ? missing.code : undefined)
    }
  }
  // A parameter documented as optional really is: a request without it succeeds.
  const optionalProbe = async (entry: DocumentedOperation, label: string, valid: () => Promise<Sent>, status: number): Promise<void> => {
    for (const parameter of parameterList(entry.operation)) {
      if (parameter.required === true || parameter.in === "path") continue
      const name = String(parameter.name)
      const sent = await valid()
      expectOk(`${label} without the optional ${name}`, await send(entry, `${label} without ${name}`, parameter.in === "header" ? { ...sent, omit: name } : withoutQuery(sent, name)), status)
    }
  }
  const anonymousProbe = async (entry: DocumentedOperation, label: string, valid: Sent, status = 200): Promise<void> => {
    const secured = array(entry.operation.security).length > 0
    const reply = await send(entry, `${label} without a session`, { ...valid, authenticated: false })
    if (secured) expectError(`${label} without a session`, reply, 401, "UNAUTHORIZED")
    else expectOk(`${label} without a session (a public route)`, reply, status)
  }

  for (const resource of compiled.resources) {
    const { moduleKey, entity } = resource.definition
    const fixture = Object.hasOwn(options.fixtures, moduleKey) ? options.fixtures[moduleKey] : undefined
    if (fixture === undefined) { problems.push(`${moduleKey}: no fixture is given`); continue }
    const primaryKey = entity.primaryKey ?? "id"
    const versionField = resource.definition.optimisticConcurrency?.versionField ?? entity.versionField
    const create = operationFor(resource, "create")
    const detail = operationFor(resource, "detail")
    const list = operationFor(resource, "list")
    const update = operationFor(resource, "update")
    const remove = operationFor(resource, "delete")
    const json = (value: unknown): string => JSON.stringify(value)
    const tooLarge = json({ padding: "x".repeat(1024 * 1024 + 1) })

    const seed = async (): Promise<{ id: string; version: unknown } | undefined> => {
      if (create === undefined) return undefined
      const reply = await send(create, `${moduleKey}.create (seed)`, { body: json(fixture.create) })
      if (!isJsonObject(reply.body) || reply.body[primaryKey] === undefined) return undefined
      return { id: String(reply.body[primaryKey]), version: versionField === undefined ? undefined : reply.body[versionField] }
    }
    let record: Record<string, unknown> | undefined
    if (create !== undefined) {
      const label = `${moduleKey}.create`
      const reply = await send(create, label, { body: json(fixture.create) })
      expectOk(label, reply, 201)
      if (isJsonObject(reply.body) && reply.body[primaryKey] !== undefined) record = { ...reply.body }
      else problems.push(`${label}: the created record has no "${primaryKey}", so the other routes cannot be exercised`)
      const valid: Sent = { body: json(fixture.create) }
      await requiredProbe(create, label, valid)
      await optionalProbe(create, label, () => Promise.resolve(valid), 201)
      await anonymousProbe(create, label, valid)
      expectError(`${label} with an invalid body`, await send(create, `${label} invalid body`, { body: "[]" }), 400, "VALIDATION_ERROR")
      expectError(`${label} with malformed JSON`, await send(create, `${label} malformed JSON`, { body: "{" }), 400, "INVALID_JSON")
      expectError(`${label} with a text body`, await send(create, `${label} text body`, { body: json(fixture.create), contentType: "text/plain" }), 415, "UNSUPPORTED_MEDIA_TYPE")
      expectError(`${label} with an oversized body`, await send(create, `${label} oversized body`, { body: tooLarge }), 413, "REQUEST_BODY_TOO_LARGE")
    } else if (fixture.existing !== undefined) {
      record = { ...await fixture.existing() }
    }
    if (record === undefined) { if (create === undefined) problems.push(`${moduleKey}: create is disabled and the fixture has no existing record`); continue }
    const id = String(record[primaryKey])
    let version = versionField === undefined ? undefined : record[versionField]
    const ifMatch = (value: unknown): Record<string, string> => ({ "If-Match": `"${String(value)}"` })

    if (detail !== undefined) {
      const label = `${moduleKey}.detail`
      expectOk(label, await send(detail, label, { path: id }), 200)
      await anonymousProbe(detail, label, { path: id })
      const idSchema = parameterList(detail.operation).find((parameter) => parameter.name === "id")?.schema
      if (isJsonObject(idSchema) && idSchema.format === "uuid") expectError(`${label} with an invalid id`, await send(detail, `${label} invalid id`, { path: "not-a-uuid" }), 400, "VALIDATION_ERROR")
      expectError(`${label} for an unknown id`, await send(detail, `${label} unknown id`, { path: crypto.randomUUID() }), 404, "NOT_FOUND")
    }

    if (list !== undefined) {
      const label = `${moduleKey}.list`
      expectOk(label, await send(list, label), 200)
      expectOk(`${label} with paging`, await send(list, `${label} paging`, { query: "page=1&pageSize=5" }), 200)
      const fields = parameterList(list.operation).some((parameter) => parameter.name === "fields") ? primaryKey : undefined
      if (fields !== undefined) expectOk(`${label} with fields`, await send(list, `${label} fields`, { query: `fields=${primaryKey}` }), 200)
      await anonymousProbe(list, label, {})
      expectError(`${label} with page 0`, await send(list, `${label} page 0`, { query: "page=0" }), 400, "VALIDATION_ERROR")
      expectError(`${label} with a repeated parameter`, await send(list, `${label} repeated parameter`, { query: "page=1&page=2" }), 400, "VALIDATION_ERROR")
      expectError(`${label} with a cursor`, await send(list, `${label} cursor`, { query: "cursor=abc" }), 400, "VALIDATION_ERROR")
    }

    if (update !== undefined) {
      const label = `${moduleKey}.update`
      const valid = (): Sent => ({ path: id, body: json(fixture.update), headers: versionField === undefined ? {} : ifMatch(version) })
      await requiredProbe(update, label, valid())
      await optionalProbe(update, label, async () => {
        const fresh = await seed()
        return fresh === undefined ? { path: id, body: json(fixture.update) } : { path: fresh.id, body: json(fixture.update), headers: versionField === undefined ? {} : ifMatch(fresh.version) }
      }, 200)
      await anonymousProbe(update, label, valid())
      expectError(`${label} for an unknown id`, await send(update, `${label} unknown id`, { ...valid(), path: crypto.randomUUID() }), 404, "NOT_FOUND")
      expectError(`${label} with an invalid body`, await send(update, `${label} invalid body`, { ...valid(), body: "[]" }), 400, "VALIDATION_ERROR")
      expectError(`${label} with malformed JSON`, await send(update, `${label} malformed JSON`, { ...valid(), body: "{" }), 400, "INVALID_JSON")
      expectError(`${label} with a text body`, await send(update, `${label} text body`, { ...valid(), contentType: "text/plain" }), 415, "UNSUPPORTED_MEDIA_TYPE")
      expectError(`${label} with an oversized body`, await send(update, `${label} oversized body`, { ...valid(), body: tooLarge }), 413, "REQUEST_BODY_TOO_LARGE")
      const idSchema = parameterList(update.operation).find((parameter) => parameter.name === "id")?.schema
      if (isJsonObject(idSchema) && idSchema.format === "uuid") expectError(`${label} with an invalid id`, await send(update, `${label} invalid id`, { ...valid(), path: "not-a-uuid" }), 400, "VALIDATION_ERROR")
      if (versionField !== undefined) {
        expectError(`${label} with a stale version`, await send(update, `${label} stale version`, { ...valid(), headers: ifMatch(Number(version) + 100) }), 409)
        expectError(`${label} with a weak version`, await send(update, `${label} weak version`, { ...valid(), headers: { "If-Match": `W/"${String(version)}"` } }), 409, "CONFLICT")
      }
      const reply = await send(update, label, valid())
      expectOk(label, reply, 200)
      if (isJsonObject(reply.body) && versionField !== undefined && typeof reply.body[versionField] === "number") version = reply.body[versionField]
    }

    if (remove !== undefined) {
      const label = `${moduleKey}.delete`
      const valid = (): Sent => ({ path: id, headers: versionField === undefined ? {} : ifMatch(version) })
      await requiredProbe(remove, label, valid())
      await optionalProbe(remove, label, async () => {
        const fresh = await seed()
        return fresh === undefined ? { path: id } : { path: fresh.id, headers: versionField === undefined ? {} : ifMatch(fresh.version) }
      }, 200)
      await anonymousProbe(remove, label, valid())
      expectError(`${label} for an unknown id`, await send(remove, `${label} unknown id`, { ...valid(), path: crypto.randomUUID() }), 404, "NOT_FOUND")
      expectError(`${label} with a body`, await send(remove, `${label} body`, { ...valid(), body: "{}" }), 415, "BODY_NOT_ACCEPTED")
      expectError(`${label} with an oversized body`, await send(remove, `${label} oversized body`, { ...valid(), body: tooLarge }), 413, "REQUEST_BODY_TOO_LARGE")
      if (versionField !== undefined) {
        expectError(`${label} with a stale version`, await send(remove, `${label} stale version`, { ...valid(), headers: ifMatch(Number(version) + 100) }), 409)
        expectError(`${label} with a weak version`, await send(remove, `${label} weak version`, { ...valid(), headers: { "If-Match": `W/"${String(version)}"` } }), 409, "CONFLICT")
      }
      expectOk(label, await send(remove, label, valid()), 200)
      if (detail !== undefined) expectError(`${moduleKey}.detail after delete`, await send(detail, `${moduleKey}.detail after delete`, { path: id }), 404, "NOT_FOUND")
    }
  }

  // Declared routes: the handler is held to the contract it was declared with, through the same checks as a CRUD route.
  for (const [operationId, fixture] of Object.entries(operationFixtures)) {
    const entry = operations.find((candidate) => candidate.operation.operationId === operationId)
    if (entry === undefined) continue
    const label = operationId
    const documentedResponses = isJsonObject(entry.operation.responses) ? entry.operation.responses : {}
    const successStatus = Number(Object.keys(documentedResponses).find((status) => /^2\d\d$/.test(status)))
    const requestBody = isJsonObject(entry.operation.requestBody) ? entry.operation.requestBody : undefined
    const requestContent = isJsonObject(requestBody?.content) ? requestBody.content : {}
    const requestTypes = Object.keys(requestContent)
    const raw = requestTypes.length > 0 && !requestTypes.includes("application/json")
    const bodySent = (request: OpenApiHarnessRequest): Sent => {
      if (request.body === undefined) return {}
      if (!raw) return { body: JSON.stringify(request.body), ...(request.contentType === undefined ? {} : { contentType: request.contentType }) }
      if (typeof request.body !== "string" && !(request.body instanceof Uint8Array)) {
        problems.push(`${label}: the operation takes ${requestTypes.join(" or ")}, so the fixture body must be a string or a Uint8Array`)
        return {}
      }
      return { body: request.body, length: true, contentType: request.contentType ?? (requestTypes[0] === "*/*" ? "application/octet-stream" : requestTypes[0]!) }
    }
    const toSent = (request: OpenApiHarnessRequest): Sent => {
      const query = new URLSearchParams()
      for (const [name, value] of Object.entries(request.query ?? {})) for (const item of Array.isArray(value) ? value : [value]) query.append(name, String(item))
      return {
        ...(request.path === undefined ? {} : { pathParams: request.path }),
        ...(query.size === 0 ? {} : { query: query.toString() }),
        ...bodySent(request),
        ...(request.headers === undefined ? {} : { headers: request.headers }),
      }
    }
    const valid = async (): Promise<Sent> => toSent(await fixture.request())
    expectOk(label, await send(entry, label, await valid()), successStatus)
    await requiredProbe(entry, label, await valid())
    await optionalProbe(entry, label, valid, successStatus)
    await anonymousProbe(entry, label, await valid(), successStatus)
    // A header the request needs must be documented: without an undocumented one the request still succeeds.
    const documentedHeaders = new Set(parameterList(entry.operation).filter((parameter) => parameter.in === "header").map((parameter) => String(parameter.name).toLowerCase()))
    for (const name of Object.keys((await fixture.request()).headers ?? {})) {
      if (documentedHeaders.has(name.toLowerCase())) continue
      const sent = await valid()
      const { [name]: _omitted, ...remaining } = sent.headers ?? {}
      expectOk(`${label} without the undocumented header ${name}`, await send(entry, `${label} without ${name}`, { ...sent, headers: remaining }), successStatus)
    }
    // An array parameter is bounded, and a single value is an array of one.
    for (const parameter of parameterList(entry.operation)) {
      const schema = parameter.schema
      if (parameter.in !== "query" || !isJsonObject(schema) || schema.type !== "array" || typeof schema.maxItems !== "number") continue
      const name = String(parameter.name)
      const sent = await valid()
      const search = new URLSearchParams(sent.query ?? "")
      const first = search.get(name)
      if (first === null) continue
      search.delete(name)
      for (let index = 0; index <= schema.maxItems; index++) search.append(name, first)
      expectError(`${label} with too many ${name}`, await send(entry, `${label} with too many ${name}`, { ...sent, query: search.toString() }), 400, "VALIDATION_ERROR")
      if (typeof schema.minItems === "number" && schema.minItems > 1) continue
      const single = await valid()
      const one = new URLSearchParams(single.query ?? "")
      const value = one.get(name)
      if (value === null) continue
      one.set(name, value)
      expectOk(`${label} with a single ${name}`, await send(entry, `${label} with a single ${name}`, { ...single, query: one.toString() }), successStatus)
    }
    // A body that is not JSON: its media type, size and declared length are enforced.
    if (raw) {
      const media = requestContent[requestTypes[0]!] as JsonObject
      if (!requestTypes.includes("*/*")) {
        expectError(`${label} with an undeclared media type`, await send(entry, `${label} undeclared media type`, { ...await valid(), contentType: "application/x-undeclared" }), 415, "UNSUPPORTED_MEDIA_TYPE")
      }
      const maxBytes = media["x-xonava-max-bytes"]
      // A larger limit is not probed: the request itself would be too large to build.
      if (typeof maxBytes === "number" && maxBytes <= 4 * 1024 * 1024) {
        const large = requestBody?.["x-xonava-too-large-response"]
        const status = isJsonObject(large) && typeof large.status === "number" ? large.status : 413
        const code = isJsonObject(large) && typeof large.code === "string" ? large.code : "REQUEST_BODY_TOO_LARGE"
        expectError(`${label} with an oversized body`, await send(entry, `${label} oversized body`, { ...await valid(), body: "a".repeat(maxBytes + 1) }), status, code)
      }
      if (requestBody?.["x-xonava-length-required"] === true) {
        expectError(`${label} without Content-Length`, await send(entry, `${label} without Content-Length`, { ...await valid(), length: false }), 400, "VALIDATION_ERROR")
      }
    }
    for (const scenario of fixture.errors ?? []) {
      const name = `${label} ${scenario.name}`
      expectError(name, await send(entry, name, toSent(await scenario.request())), scenario.status, scenario.code)
    }
  }

  if (problems.length > 0) throw new OpenApiMismatchError(problems)
  const seen = new Set(observed.map((entry) => `${entry.operationId} ${String(entry.status)}`))
  const unexercised: { operationId: string; status: string }[] = []
  for (const entry of operations) {
    for (const status of Object.keys(isJsonObject(entry.operation.responses) ? entry.operation.responses : {})) {
      if (!seen.has(`${String(entry.operation.operationId)} ${status}`)) unexercised.push({ operationId: String(entry.operation.operationId), status })
    }
  }
  return { observed, unexercised }
}


