import { mediaTypeAllowed, scalarFromText, validateJsonSchema, type JsonSchema } from "@xonava/core/serialization"
import { boundedStream, readStreamBytes } from "../http/requestBody"
import { compileContractSchema, isContentNode, type ContractContentNode } from "../openapi/contractSchema"
import { routeErrorShapes } from "../openapi/errorResponses"
import { isRouteContract, routeErrorContext, type RouteContract } from "../openapi/routeContract"
import type { OpenApiJsonObject } from "../openapi/types"
import { CrudClientMisuseError, CrudClientTransportError } from "./errors"
import type { OperationClient, OperationContracts } from "./operationTypes"
import { decodeFailure, exchange, isObject, malformedResponse, normalizeBaseUrl, resolveHeaders, resolveIdempotencyKey } from "./transport"
import type { CrudClientOptions } from "./types"

interface CompiledContract {
  readonly name: string
  readonly contract: RouteContract
  readonly params: Readonly<Record<string, OpenApiJsonObject>>
  readonly query: Readonly<Record<string, OpenApiJsonObject>>
  /** The schema of a JSON body. */
  readonly body: OpenApiJsonObject | undefined
  readonly responseHeaders: Readonly<Record<string, OpenApiJsonObject>>
  /** The codes the document lists for each error status of this route. */
  readonly errors: ReadonlyMap<number, ReadonlySet<string>>
}

const NO_REFS = { resolve: (): undefined => undefined }

function compileContract(name: string, contract: unknown): CompiledContract {
  if (!isRouteContract(contract)) throw new CrudClientMisuseError(`createOperationClient: "${name}" is not a route contract made by defineRouteContract (a copy, a deserialized object or a cast is refused). Fix: pass the contract object that defineRouteContract returned.`)
  const { operationId } = contract
  const compile = (schemas: Readonly<Record<string, Parameters<typeof compileContractSchema>[0]>>, group: string): Record<string, OpenApiJsonObject> =>
    Object.fromEntries(Object.keys(schemas).map((key) => [key, compileContractSchema(schemas[key]!, operationId, `${group}.${key}`)]))
  return {
    name,
    contract,
    params: compile(contract.params, "params"),
    query: compile(contract.query, "query"),
    body: contract.body === undefined || isContentNode(contract.body.node) ? undefined : compileContractSchema(contract.body, operationId, "body"),
    responseHeaders: compile(contract.responseHeaders, "responseHeaders"),
    errors: new Map(routeErrorShapes(routeErrorContext(contract)).map((shape) => [shape.status, new Set(shape.codes)])),
  }
}

/** The reasons a value does not satisfy a schema, as one misuse error: the call is refused before anything is sent. */
function assertValid(label: string, schema: OpenApiJsonObject, value: unknown): void {
  const problems = validateJsonSchema(schema as JsonSchema, value, NO_REFS)
  if (problems.length > 0) throw new CrudClientMisuseError(`${label} does not satisfy the route contract schema: ${problems.join("; ")}. Fix: send a value that satisfies the schema.`)
}

function scalarText(value: unknown): string {
  return String(value)
}

interface CallInput {
  readonly params?: Readonly<Record<string, unknown>>
  readonly query?: Readonly<Record<string, unknown>>
  readonly body?: unknown
  readonly contentType?: unknown
}

interface CallOptions {
  readonly signal?: AbortSignal
  readonly idempotencyKey?: string
  readonly version?: unknown
}

function checkedKeys(label: string, value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (value === undefined) return {}
  if (!isObject(value)) throw new CrudClientMisuseError(`${label} must be an object`)
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new CrudClientMisuseError(`${label} has "${key}", which the route does not declare. Fix: remove "${key}" or declare it in the route contract.`)
  return value
}

type RawNode = Extract<ContractContentNode, { kind: "binary" | "text" }>

/** The bytes a value would send, when that is known without reading it. */
function knownSize(value: unknown): number | undefined {
  if (typeof value === "string") return new TextEncoder().encode(value).byteLength
  if (value instanceof Blob) return value.size
  if (value instanceof ArrayBuffer || value instanceof Uint8Array) return value.byteLength
  return undefined
}

/** A `binary()` or `text()` body as it is sent, with its media type. Refused before anything is sent. */
function rawBody(where: string, node: RawNode, value: unknown, given: unknown): { readonly body: BodyInit; readonly contentType: string; readonly stream: boolean } {
  const stream = typeof ReadableStream === "function" && value instanceof ReadableStream
  if (node.kind === "text") {
    if (typeof value !== "string") throw new CrudClientMisuseError(`${where}: the body is text, so it must be a string`)
  } else if (!(value instanceof Blob || value instanceof ArrayBuffer || value instanceof Uint8Array || stream)) {
    throw new CrudClientMisuseError(`${where}: the body is binary, so it must be a Blob, an ArrayBuffer, a Uint8Array or a ReadableStream`)
  }
  if (stream && node.lengthRequired) throw new CrudClientMisuseError(`${where}: the route needs a Content-Length, which a stream does not have. Fix: pass a Blob or bytes.`)
  const size = knownSize(value)
  if (size !== undefined && size > node.maxBytes) throw new CrudClientMisuseError(`${where}: the body is ${String(size)} bytes, more than the ${String(node.maxBytes)} the route takes. Fix: send a smaller body.`)
  const any = node.mediaTypes.includes("*/*")
  const fallback = any ? (value instanceof Blob && value.type !== "" ? value.type : "application/octet-stream") : node.mediaTypes.length === 1 ? node.mediaTypes[0] : undefined
  const contentType = given ?? fallback
  if (typeof contentType !== "string" || !mediaTypeAllowed(node.mediaTypes, contentType)) {
    throw new CrudClientMisuseError(`${where}: contentType must be ${node.mediaTypes.join(" or ")}`)
  }
  const body = stream ? boundedStream(value as ReadableStream<Uint8Array>, node.maxBytes, () => new CrudClientMisuseError(`${where}: the body is more than the ${String(node.maxBytes)} bytes the route takes. Fix: send a smaller body.`)) : value as BodyInit
  return { body, contentType, stream }
}

/** The declared success headers, read from their text; `undefined` when a required one is missing or one does not match. */
function readHeaders(compiled: CompiledContract, headers: Headers): Record<string, unknown> | undefined {
  const result: Record<string, unknown> = {}
  for (const [name, schema] of Object.entries(compiled.responseHeaders)) {
    const text = headers.get(name)
    if (text === null) {
      if (!compiled.contract.responseHeaders[name]!.isOptional) return undefined
      continue
    }
    const value = scalarFromText(schema as JsonSchema, text)
    if (validateJsonSchema(schema as JsonSchema, value, NO_REFS).length > 0) return undefined
    result[name] = value
  }
  return result
}

/**
 * A typed Fetch client for the routes declared with `defineRouteContract`: custom operations and hand-written endpoints. It shares
 * the transport of {@link createCrudClient} (base URL, headers, `Idempotency-Key`, `If-Match`, error envelopes, no throw for an HTTP
 * error status), and each method's input and result types are inferred from the contract, so the client and the OpenAPI document
 * come from one declaration. A call is refused before sending (`CrudClientMisuseError`) when its path parameters, query or body do
 * not match the contract's schemas. An error whose status or code the document does not list is a failure with the code
 * `UNEXPECTED_RESPONSE`. The success body is not re-validated: the behaviour check is what holds a handler to its contract.
 */
export function createOperationClient<const TContracts extends OperationContracts>(contracts: TContracts, options: CrudClientOptions): OperationClient<TContracts> {
  const baseUrl = normalizeBaseUrl(options, "createOperationClient")
  const operationIds = new Set<string>()

  async function run(compiled: CompiledContract, input: CallInput | undefined, callOptions: CallOptions | undefined): Promise<unknown> {
    const { contract } = compiled
    const where = contract.operationId
    const given = checkedKeys(`${where}: the input`, input, contract.body !== undefined && isContentNode(contract.body.node) ? ["params", "query", "body", "contentType"] : ["params", "query", "body"]) as CallInput
    const paramValues = checkedKeys(`${where}: params`, given.params, Object.keys(contract.params))
    let path = contract.path
    for (const name of Object.keys(contract.params)) {
      if (!Object.hasOwn(paramValues, name) || paramValues[name] === undefined) throw new CrudClientMisuseError(`${where}: the path parameter "${name}" is required`)
      const value = paramValues[name]
      assertValid(`${where}: params.${name}`, compiled.params[name]!, value)
      if (scalarText(value) === "") throw new CrudClientMisuseError(`${where}: the path parameter "${name}" cannot be empty, so the path would not identify a resource. Fix: pass a non-empty value for "${name}".`)
      path = path.replace(`{${name}}`, encodeURIComponent(scalarText(value)))
    }
    const queryValues = checkedKeys(`${where}: query`, given.query, Object.keys(contract.query))
    const search = new URLSearchParams()
    for (const name of Object.keys(contract.query)) {
      let value = Object.hasOwn(queryValues, name) ? queryValues[name] : undefined
      // An empty array is sent as no parameter, so for an optional one it is the same as leaving it out.
      if (Array.isArray(value) && value.length === 0 && contract.query[name]!.isOptional) value = undefined
      if (value === undefined) {
        if (!contract.query[name]!.isOptional) throw new CrudClientMisuseError(`${where}: the query parameter "${name}" is required`)
        continue
      }
      assertValid(`${where}: query.${name}`, compiled.query[name]!, value)
      for (const item of Array.isArray(value) ? value : [value]) search.append(name, scalarText(item))
    }
    let body: BodyInit | undefined
    let contentType: string | undefined
    let stream = false
    const bodyNode = contract.body?.node
    if (bodyNode !== undefined) {
      if (given.body === undefined) throw new CrudClientMisuseError(`${where}: the body is required`)
      if (bodyNode.kind === "binary" || bodyNode.kind === "text") {
        ;({ body, contentType, stream } = rawBody(where, bodyNode, given.body, given.contentType))
      } else {
        assertValid(`${where}: body`, compiled.body!, given.body)
        body = JSON.stringify(given.body)
      }
    } else if (given.body !== undefined) throw new CrudClientMisuseError(`${where}: the route takes no body, so the request would not match the contract. Fix: remove the body or declare one in the route contract.`)

    const output = contract.output.node
    const key = resolveIdempotencyKey(options, contract.idempotency, callOptions?.idempotencyKey)
    const headers = await resolveHeaders(options, {
      hasBody: body !== undefined, contentType, key,
      accept: output.kind === "binary" || output.kind === "text" ? [...output.mediaTypes, "application/json"].join(", ") : undefined,
      versioned: contract.versioned, version: callOptions?.version,
    })
    const queryString = search.toString()
    const label = `${contract.method} ${path}`
    const init: RequestInit = {
      method: contract.method,
      headers,
      ...(body === undefined ? {} : { body }),
      ...(stream ? { duplex: "half" } : {}),
      ...(options.credentials === undefined ? {} : { credentials: options.credentials }),
      ...(callOptions?.signal === undefined ? {} : { signal: callOptions.signal }),
    }
    const withKey = <T extends object>(result: T): T => (key === undefined ? result : { ...result, idempotencyKey: key })
    // A declared success that is not JSON is not read as text: bytes stay unread, and text is bounded and strictly UTF-8.
    const consume = async (response: Response): Promise<string> => {
      if (response.status !== contract.successStatus || (output.kind !== "binary" && output.kind !== "text") || !mediaTypeAllowed(output.mediaTypes, response.headers.get("content-type"))) return response.text()
      if (output.kind === "binary" || response.body === null) return ""
      const bytes = await readStreamBytes(response.body, output.maxBytes, () => new Error(`The response is more than the ${String(output.maxBytes)} bytes the route declares`))
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    }
    const received = await exchange(options, { url: `${baseUrl}${path}${queryString === "" ? "" : `?${queryString}`}`, init, label, key, consume })
    const { response, parsed, meta } = received

    const unexpected = (): unknown => withKey({ ...decodeFailure(received), error: { code: "UNEXPECTED_RESPONSE", message: `HTTP ${String(response.status)}`, details: parsed ?? (received.text === "" ? undefined : received.text) } })
    if (response.status < 200 || response.status > 299) {
      const failure = decodeFailure(received)
      return Object.hasOwn(failure, "error") && compiled.errors.get(response.status)?.has(failure.error.code) === true ? withKey(failure) : unexpected()
    }
    // Only the status the contract declares is a success; any other 2xx is not what the document says.
    if (response.status !== contract.successStatus) return unexpected()
    const declared = Object.keys(compiled.responseHeaders).length === 0 ? undefined : readHeaders(compiled, response.headers)
    if (Object.keys(compiled.responseHeaders).length > 0 && declared === undefined) return malformedResponse(label, response.status, key, "without the response headers the route declares")
    const succeed = (data: unknown): unknown => withKey({ ok: true, ...meta, outcome: "ok", data, ...(declared === undefined ? {} : { responseHeaders: declared }) })
    if (output.kind === "empty") return received.text === "" ? succeed(undefined) : malformedResponse(label, response.status, key, "with a body where the route declares none")
    if (output.kind === "binary" || output.kind === "text") {
      if (!mediaTypeAllowed(output.mediaTypes, response.headers.get("content-type"))) return malformedResponse(label, response.status, key, "with a media type the route does not declare")
      if (output.kind === "text") return succeed(received.text)
      const tooLarge = (): Error => new CrudClientTransportError(`${label} answered more than the ${String(output.maxBytes)} bytes the route declares`, { idempotencyKey: key })
      return succeed(boundedStream(response.body ?? new Blob([]).stream(), output.maxBytes, tooLarge))
    }
    const isShapeOf = output.kind === "union" || (output.kind === "object" && !output.nullable) ? isObject : output.kind === "array" && !output.nullable ? Array.isArray : undefined
    if (parsed === undefined || (isShapeOf !== undefined && !isShapeOf(parsed))) return malformedResponse(label, response.status, key)
    return succeed(parsed)
  }

  const client: Record<string, unknown> = {}
  for (const name of Object.keys(contracts)) {
    const compiled = compileContract(name, contracts[name])
    if (operationIds.has(compiled.contract.operationId)) throw new CrudClientMisuseError(`createOperationClient: the operation id "${compiled.contract.operationId}" is used by two contracts, so a call could not name one. Fix: give each route contract its own operationId.`)
    operationIds.add(compiled.contract.operationId)
    const hasInput = Object.keys(compiled.contract.params).length > 0 || Object.keys(compiled.contract.query).length > 0 || compiled.contract.body !== undefined
    client[name] = hasInput
      ? (input?: CallInput, callOptions?: CallOptions) => run(compiled, input, callOptions)
      : (callOptions?: CallOptions) => run(compiled, undefined, callOptions)
  }
  return Object.freeze(client) as unknown as OperationClient<TContracts>
}
