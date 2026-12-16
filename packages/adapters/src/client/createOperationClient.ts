import { compileContractSchema } from "../openapi/contractSchema"
import { routeErrorShapes } from "../openapi/errorResponses"
import { validateJsonSchema, type JsonSchema } from "@xonava/core/serialization"
import { isRouteContract, routeErrorContext, type RouteContract } from "../openapi/routeContract"
import type { OpenApiJsonObject } from "../openapi/types"
import { CrudClientMisuseError } from "./errors"
import type { OperationClient, OperationContracts } from "./operationTypes"
import { decodeFailure, exchange, isObject, malformedResponse, normalizeBaseUrl, resolveHeaders, resolveIdempotencyKey } from "./transport"
import type { CrudClientOptions } from "./types"

interface CompiledContract {
  readonly name: string
  readonly contract: RouteContract
  readonly params: Readonly<Record<string, OpenApiJsonObject>>
  readonly query: Readonly<Record<string, OpenApiJsonObject>>
  readonly body: OpenApiJsonObject | undefined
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
    body: contract.body === undefined ? undefined : compileContractSchema(contract.body, operationId, "body"),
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
    const given = checkedKeys(`${where}: the input`, input, ["params", "query", "body"]) as CallInput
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
      const value = Object.hasOwn(queryValues, name) ? queryValues[name] : undefined
      if (value === undefined) {
        if (!contract.query[name]!.isOptional) throw new CrudClientMisuseError(`${where}: the query parameter "${name}" is required`)
        continue
      }
      assertValid(`${where}: query.${name}`, compiled.query[name]!, value)
      search.append(name, scalarText(value))
    }
    let body: string | undefined
    if (compiled.body !== undefined) {
      if (given.body === undefined) throw new CrudClientMisuseError(`${where}: the body is required`)
      assertValid(`${where}: body`, compiled.body, given.body)
      body = JSON.stringify(given.body)
    } else if (given.body !== undefined) throw new CrudClientMisuseError(`${where}: the route takes no body, so the request would not match the contract. Fix: remove the body or declare one in the route contract.`)

    const key = resolveIdempotencyKey(options, contract.idempotency, callOptions?.idempotencyKey)
    const headers = await resolveHeaders(options, { hasBody: body !== undefined, key, versioned: contract.versioned, version: callOptions?.version })
    const queryString = search.toString()
    const label = `${contract.method} ${path}`
    const init: RequestInit = {
      method: contract.method,
      headers,
      ...(body === undefined ? {} : { body }),
      ...(options.credentials === undefined ? {} : { credentials: options.credentials }),
      ...(callOptions?.signal === undefined ? {} : { signal: callOptions.signal }),
    }
    const withKey = <T extends object>(result: T): T => (key === undefined ? result : { ...result, idempotencyKey: key })
    const received = await exchange(options, { url: `${baseUrl}${path}${queryString === "" ? "" : `?${queryString}`}`, init, label, key })
    const { response, parsed, meta } = received

    const unexpected = (): unknown => withKey({ ...decodeFailure(received), error: { code: "UNEXPECTED_RESPONSE", message: `HTTP ${String(response.status)}`, details: parsed ?? (received.text === "" ? undefined : received.text) } })
    if (response.status < 200 || response.status > 299) {
      const failure = decodeFailure(received)
      return Object.hasOwn(failure, "error") && compiled.errors.get(response.status)?.has(failure.error.code) === true ? withKey(failure) : unexpected()
    }
    // Only the status the contract declares is a success; any other 2xx is not what the document says.
    if (response.status !== contract.successStatus) return unexpected()
    const { node } = contract.output
    if (parsed === undefined || (node.kind === "object" && !node.nullable && !isObject(parsed)) || (node.kind === "array" && !node.nullable && !Array.isArray(parsed))) return malformedResponse(label, response.status, key)
    return withKey({ ok: true, ...meta, outcome: "ok", data: parsed })
  }

  const client: Record<string, unknown> = {}
  for (const name of Object.keys(contracts)) {
    const compiled = compileContract(name, contracts[name])
    if (operationIds.has(compiled.contract.operationId)) throw new CrudClientMisuseError(`createOperationClient: the operation id "${compiled.contract.operationId}" is used by two contracts, so a call could not name one. Fix: give each route contract its own operationId.`)
    operationIds.add(compiled.contract.operationId)
    const hasInput = Object.keys(compiled.contract.params).length > 0 || Object.keys(compiled.contract.query).length > 0 || compiled.body !== undefined
    client[name] = hasInput
      ? (input?: CallInput, callOptions?: CallOptions) => run(compiled, input, callOptions)
      : (callOptions?: CallOptions) => run(compiled, undefined, callOptions)
  }
  return Object.freeze(client) as unknown as OperationClient<TContracts>
}
