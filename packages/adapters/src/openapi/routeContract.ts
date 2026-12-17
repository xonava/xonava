import { ConfigurationError } from "@xonava/core/domain"
import type { CrudIdempotencyMode } from "./crudRoutes"
import { PATH_LITERAL } from "./crudRoutes"
import type { RouteErrorContext } from "./errorResponses"
import { isContractSchema, type ContractSchemaLike, type InferContractObject, type InferContractSchema } from "./contractSchema"

declare const TYPES: unique symbol

export type RouteMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE"
export type RouteExposure = "authenticated" | "public"
const METHODS: readonly RouteMethod[] = ["GET", "POST", "PUT", "PATCH", "DELETE"]
const BODY_METHODS: ReadonlySet<string> = new Set(["POST", "PUT", "PATCH"])
const IDEMPOTENCY_MODES: readonly CrudIdempotencyMode[] = ["required", "derived", "forbidden"]
const OPERATION_ID = /^[A-Za-z][A-Za-z0-9._-]{0,127}$/
const PARAMETER_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/
const TEMPLATE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const ERROR_CODE = /^[A-Z][A-Z0-9_]{2,63}$/
const EXAMPLE_NAME = /^[A-Za-z0-9._-]{1,64}$/
const SUCCESS_STATUSES: readonly number[] = [200, 201, 202]
const MAX_EXAMPLES = 32

export type ContractParameters = Readonly<Record<string, ContractSchemaLike>>
/** The codes a contract adds to a status: `{ 404: ["ORDER_NOT_FOUND"] }`. */
export type ContractErrors = Readonly<Record<number, readonly string[]>>

/** One named example of a call: the request values and/or the response body, each checked against its schema when the document is generated. */
export interface RouteExample {
  readonly name: string
  readonly summary?: string
  readonly request?: {
    readonly params?: Readonly<Record<string, unknown>>
    readonly query?: Readonly<Record<string, unknown>>
    readonly body?: unknown
  }
  /** The success body. */
  readonly response?: unknown
}

export interface RouteContractInput<
  TParams extends ContractParameters,
  TQuery extends ContractParameters,
  TBody extends ContractSchemaLike | undefined,
  TOutput extends ContractSchemaLike,
  TErrors extends ContractErrors,
  TIdempotency extends CrudIdempotencyMode | undefined,
  TVersioned extends boolean,
> {
  /** The document's `operationId`, and the name the behaviour check reports the route under. Unique in a document. */
  readonly operationId: string
  readonly method: RouteMethod
  /** The path template, with `{name}` for each path parameter: `/orders/{id}/assign-warehouse`. */
  readonly path: string
  readonly summary?: string
  readonly description?: string
  readonly tags?: readonly string[]
  /** The path parameters. Each is a required scalar, and the set must equal the `{name}`s of `path`. */
  readonly params?: TParams
  /** The query parameters: scalars, each optional or required. */
  readonly query?: TQuery
  /** The JSON request body (POST, PUT and PATCH only). */
  readonly body?: TBody
  /** The success body. */
  readonly output: TOutput
  /** The success status. Defaults to 200. */
  readonly successStatus?: 200 | 201 | 202
  /**
   * The error codes the route can answer with, by status, beyond the ones the contract implies (401 and 403 for an authenticated
   * route, 400 for input, 413 and 415 for a body, 428 and 409 for a version, 429 for a rate limit, 500, 503 and 504).
   */
  readonly errors?: TErrors
  /**
   * How a transport obtains the idempotency key of a write: the operation's own `idempotency` policy. Required for POST, PUT,
   * PATCH and DELETE, which are not safe to repeat unless declared otherwise; refused for GET. Only `"required"` sends and
   * documents `Idempotency-Key`.
   */
  readonly idempotency?: TIdempotency
  /** The route needs `If-Match` with the record version (writes only). */
  readonly versioned?: TVersioned
  /** `"authenticated"` (the default) needs a session; `"public"` is open and is documented without a security requirement. */
  readonly exposure?: RouteExposure
  /** The route is rate limited, so it can answer 429. */
  readonly rateLimited?: boolean
  /** The write needs a valid CSRF token. Defaults to true for an authenticated write. */
  readonly csrf?: boolean
  /** The key of the route binding that serves it (`x-xonava-route`). */
  readonly routeKey?: string
  readonly examples?: readonly RouteExample[]
}

/** The codes a contract declares, as a union (`never` for none). */
export type DeclaredCodes<TErrors extends ContractErrors> = [keyof TErrors] extends [never] ? never : TErrors[keyof TErrors] extends readonly (infer TCode)[] ? TCode & string : never

/** The types a contract carries for the client; a phantom, never present at runtime. */
export interface RouteContractTypes<TParams, TQuery, TBody, TOutput, TCode extends string, TIdempotency, TVersioned extends boolean> {
  readonly params: TParams
  readonly query: TQuery
  readonly body: TBody
  readonly output: TOutput
  readonly code: TCode
  readonly idempotency: TIdempotency
  readonly versioned: TVersioned
}

/**
 * A route declared once: what the document says and what the typed client sends and returns. Made only by
 * {@link defineRouteContract}; a copy, a deserialized object or a cast is refused wherever a contract is read.
 */
export interface RouteContract<TTypes extends RouteContractTypes<any, any, any, any, string, any, boolean> = RouteContractTypes<any, any, any, any, string, any, boolean>> {
  readonly operationId: string
  readonly method: RouteMethod
  readonly path: string
  readonly summary: string | undefined
  readonly description: string | undefined
  readonly tags: readonly string[]
  readonly params: ContractParameters
  readonly query: ContractParameters
  readonly body: ContractSchemaLike | undefined
  readonly output: ContractSchemaLike
  readonly successStatus: 200 | 201 | 202
  /** The declared codes by status (the status as a string, codes sorted). */
  readonly errors: Readonly<Record<string, readonly string[]>>
  readonly idempotency: CrudIdempotencyMode | undefined
  readonly versioned: boolean
  readonly exposure: RouteExposure
  readonly rateLimited: boolean
  readonly csrf: boolean
  readonly routeKey: string | undefined
  readonly examples: readonly RouteExample[]
  readonly [TYPES]?: TTypes
}

const contracts = new WeakSet<object>()

/** Whether `value` was made by {@link defineRouteContract}. */
export function isRouteContract(value: unknown): value is RouteContract {
  return typeof value === "object" && value !== null && contracts.has(value)
}

function fail(operationId: string, message: string): never {
  throw new ConfigurationError(`Route contract "${operationId}": ${message.replace(/\.$/, "")}. Fix: correct this in the object passed to defineRouteContract.`)
}

function assertJson(operationId: string, value: unknown, where: string, depth = 0): void {
  if (depth > 32) fail(operationId, `${where} nests too deeply.`)
  if (value === null || typeof value === "string" || typeof value === "boolean") return
  if (typeof value === "number") { if (!Number.isFinite(value)) fail(operationId, `${where} holds a number that is not finite.`); return }
  if (Array.isArray(value)) { value.forEach((item, index) => assertJson(operationId, item, `${where}[${String(index)}]`, depth + 1)); return }
  if (typeof value === "object") {
    const prototype = Object.getPrototypeOf(value) as unknown
    if (prototype !== Object.prototype && prototype !== null) fail(operationId, `${where} is not plain JSON.`)
    for (const [key, item] of Object.entries(value)) assertJson(operationId, item, `${where}.${key}`, depth + 1)
    return
  }
  fail(operationId, `${where} is not plain JSON.`)
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const item of Object.values(value)) deepFreeze(item)
  }
  return value
}

/** The names of the `{name}` segments of a path template, in order. */
export function pathTemplateNames(operationId: string, path: string): string[] {
  if (typeof path !== "string" || !path.startsWith("/") || path === "/" || path.endsWith("/")) fail(operationId, `path "${String(path)}" must start with "/", name at least one segment and not end with "/".`)
  const names: string[] = []
  for (const segment of path.slice(1).split("/")) {
    const parameter = /^\{([^{}]*)\}$/.exec(segment)
    if (parameter !== null) {
      if (!TEMPLATE_NAME.test(parameter[1]!)) fail(operationId, `path "${path}" has the parameter "${segment}", whose name is not an identifier.`)
      if (names.includes(parameter[1]!)) fail(operationId, `path "${path}" names the parameter "${parameter[1]!}" twice.`)
      names.push(parameter[1]!)
    } else if (!PATH_LITERAL.test(segment) || segment === "." || segment === "..") {
      fail(operationId, `path "${path}" has the segment "${segment}"; a segment is a literal or one {name}.`)
    }
  }
  return names
}

function scalarParameters(operationId: string, parameters: unknown, where: "params" | "query"): ContractParameters {
  if (parameters === undefined) return Object.freeze({})
  if (typeof parameters !== "object" || parameters === null || Array.isArray(parameters)) fail(operationId, `${where} must be a record of schemas.`)
  const result: Record<string, ContractSchemaLike> = {}
  for (const name of Object.keys(parameters)) {
    const schema = (parameters as Record<string, unknown>)[name]
    if (!PARAMETER_NAME.test(name)) fail(operationId, `${where} parameter "${name}" is not a valid name.`)
    if (!isContractSchema(schema)) fail(operationId, `${where} parameter "${name}" must be a schema made with contractSchema.`)
    const { node } = schema
    if (node.kind !== "field" || node.descriptor.type === "json") fail(operationId, `${where} parameter "${name}" must be a scalar (string, uuid, number, integer, boolean, decimal, datetime, date or enum); an object, an array or json travels in the body.`)
    if (node.descriptor.nullable === true) fail(operationId, `${where} parameter "${name}" cannot be nullable: a parameter is present or absent.`)
    if (where === "params" && schema.isOptional) fail(operationId, `path parameter "${name}" cannot be optional.`)
    result[name] = schema
  }
  return Object.freeze(result)
}

function normalizeErrors(operationId: string, errors: unknown): Readonly<Record<string, readonly string[]>> {
  if (errors === undefined) return Object.freeze({})
  if (typeof errors !== "object" || errors === null || Array.isArray(errors)) fail(operationId, "errors must be a record of status to codes.")
  const result: Record<string, readonly string[]> = {}
  for (const [key, codes] of Object.entries(errors)) {
    const status = Number(key)
    if (!/^\d{3}$/.test(key) || status < 400 || status > 599) fail(operationId, `errors names the status "${key}"; an error status is 400 to 599.`)
    if (!Array.isArray(codes) || codes.length === 0) fail(operationId, `errors ${key} must list at least one code.`)
    for (const code of codes) if (typeof code !== "string" || !ERROR_CODE.test(code)) fail(operationId, `errors ${key} has the code ${JSON.stringify(code)}; a code matches ${ERROR_CODE.source}.`)
    result[key] = Object.freeze([...new Set(codes as string[])].sort())
  }
  return Object.freeze(result)
}

function normalizeExamples(operationId: string, examples: unknown): readonly RouteExample[] {
  if (examples === undefined) return Object.freeze([])
  if (!Array.isArray(examples) || examples.length > MAX_EXAMPLES) fail(operationId, `examples must be an array of at most ${String(MAX_EXAMPLES)} entries.`)
  const names = new Set<string>()
  return deepFreeze(examples.map((example: unknown, index) => {
    const where = `examples[${String(index)}]`
    if (typeof example !== "object" || example === null || Array.isArray(example)) fail(operationId, `${where} must be an object.`)
    const { name, summary, request, response, ...rest } = example as Record<string, unknown>
    if (Object.keys(rest).length > 0) fail(operationId, `${where} has the unknown property "${Object.keys(rest)[0]!}".`)
    if (typeof name !== "string" || !EXAMPLE_NAME.test(name)) fail(operationId, `${where} needs a name of letters, digits, ".", "_" or "-".`)
    if (names.has(name)) fail(operationId, `the example name "${name}" is used twice.`)
    names.add(name)
    if (summary !== undefined && typeof summary !== "string") fail(operationId, `${where} summary must be a string.`)
    if (request === undefined && response === undefined) fail(operationId, `${where} needs a request, a response or both.`)
    if (request !== undefined) {
      if (typeof request !== "object" || request === null || Array.isArray(request)) fail(operationId, `${where} request must be an object.`)
      const unknown = Object.keys(request).find((key) => key !== "params" && key !== "query" && key !== "body")
      if (unknown !== undefined) fail(operationId, `${where} request has the unknown property "${unknown}".`)
    }
    if (request !== undefined) assertJson(operationId, request, `${where}.request`)
    if (response !== undefined) assertJson(operationId, response, `${where}.response`)
    return structuredClone({ name, ...(summary === undefined ? {} : { summary }), ...(request === undefined ? {} : { request }), ...(response === undefined ? {} : { response }) }) as RouteExample
  }))
}

/**
 * Declares a custom operation's or a hand-written endpoint's route once: method, path, input and output schemas, the error codes
 * it can answer with, idempotency and version requirements, exposure and examples. `generateOpenApiDocument` documents it
 * alongside the CRUD routes (`operations`), `createOperationClient` calls it with types inferred from this declaration, and
 * `assertOpenApiMatchesHandlers` holds the real handler to it. A contract that contradicts itself is a `ConfigurationError`.
 */
export function defineRouteContract<
  const TParams extends ContractParameters = {},
  const TQuery extends ContractParameters = {},
  const TBody extends ContractSchemaLike | undefined = undefined,
  const TOutput extends ContractSchemaLike = ContractSchemaLike,
  const TErrors extends ContractErrors = {},
  const TIdempotency extends CrudIdempotencyMode | undefined = undefined,
  const TVersioned extends boolean = false,
>(input: RouteContractInput<TParams, TQuery, TBody, TOutput, TErrors, TIdempotency, TVersioned>): RouteContract<RouteContractTypes<TParams, TQuery, TBody, TOutput, DeclaredCodes<TErrors>, TIdempotency, TVersioned>> {
  if (typeof input !== "object" || input === null) throw new ConfigurationError("A route contract must be an object.")
  const operationId = typeof input.operationId === "string" ? input.operationId : ""
  if (!OPERATION_ID.test(operationId)) throw new ConfigurationError(`Route contract operationId ${JSON.stringify(input.operationId)} must match ${OPERATION_ID.source}.`)
  if (!METHODS.includes(input.method)) fail(operationId, `method must be one of ${METHODS.join(", ")}.`)
  const write = input.method !== "GET"
  const templated = pathTemplateNames(operationId, input.path)
  const params = scalarParameters(operationId, input.params, "params")
  const declared = Object.keys(params)
  for (const name of templated) if (!declared.includes(name)) fail(operationId, `path "${input.path}" has {${name}}, but params does not declare it.`)
  for (const name of declared) if (!templated.includes(name)) fail(operationId, `params declares "${name}", which path "${input.path}" does not name.`)
  const query = scalarParameters(operationId, input.query, "query")
  for (const name of Object.keys(query)) if (name in params) fail(operationId, `"${name}" is both a path and a query parameter.`)
  if (input.body !== undefined) {
    if (!BODY_METHODS.has(input.method)) fail(operationId, `${input.method} takes no request body.`)
    if (!isContractSchema(input.body) || input.body.node.kind !== "object" || input.body.isOptional || input.body.node.nullable) fail(operationId, "body must be an object schema made with contractSchema.object().")
  }
  if (!isContractSchema(input.output) || input.output.isOptional) fail(operationId, "output must be a schema made with contractSchema.")
  const successStatus = input.successStatus ?? 200
  if (!SUCCESS_STATUSES.includes(successStatus)) fail(operationId, "successStatus must be 200, 201 or 202.")
  const idempotency = input.idempotency
  if (idempotency !== undefined && !IDEMPOTENCY_MODES.includes(idempotency)) fail(operationId, `idempotency must be one of ${IDEMPOTENCY_MODES.join(", ")}.`)
  if (write && idempotency === undefined) fail(operationId, `${input.method} is not a safe method: declare idempotency "required", "derived" or "forbidden".`)
  if (!write && idempotency !== undefined) fail(operationId, "GET is not idempotent by key and declares no idempotency.")
  if (input.versioned !== undefined && typeof input.versioned !== "boolean") fail(operationId, "versioned must be a boolean.")
  if (input.versioned === true && !write) fail(operationId, "only a write can require If-Match.")
  const exposure = input.exposure ?? "authenticated"
  if (exposure !== "authenticated" && exposure !== "public") fail(operationId, 'exposure must be "authenticated" or "public".')
  if (input.rateLimited !== undefined && typeof input.rateLimited !== "boolean") fail(operationId, "rateLimited must be a boolean.")
  if (input.csrf !== undefined && typeof input.csrf !== "boolean") fail(operationId, "csrf must be a boolean.")
  for (const [name, value] of [["summary", input.summary], ["description", input.description], ["routeKey", input.routeKey]] as const) {
    if (value !== undefined && (typeof value !== "string" || value.trim() === "")) fail(operationId, `${name} must be a non-empty string.`)
  }
  const tags = input.tags ?? []
  if (!Array.isArray(tags) || tags.some((tag) => typeof tag !== "string" || tag.trim() === "")) fail(operationId, "tags must be non-empty strings.")
  const contract: RouteContract = Object.freeze({
    operationId,
    method: input.method,
    path: input.path,
    summary: input.summary,
    description: input.description,
    tags: Object.freeze([...new Set(tags)].sort()),
    params,
    query,
    body: input.body,
    output: input.output,
    successStatus,
    errors: normalizeErrors(operationId, input.errors),
    idempotency,
    versioned: input.versioned === true,
    exposure,
    rateLimited: input.rateLimited === true,
    csrf: input.csrf ?? (write && exposure === "authenticated"),
    routeKey: input.routeKey,
    examples: normalizeExamples(operationId, input.examples),
  })
  contracts.add(contract)
  return contract as never
}

/** What a contract implies about its errors: the single input to the error responses the document and the client agree on. */
export function routeErrorContext(contract: RouteContract): RouteErrorContext {
  return {
    authenticated: contract.exposure === "authenticated",
    hasInput: Object.keys(contract.params).length > 0 || Object.keys(contract.query).length > 0 || contract.body !== undefined,
    hasBody: contract.body !== undefined,
    idempotencyRequired: contract.idempotency === "required",
    versioned: contract.versioned,
    rateLimited: contract.rateLimited,
    declared: contract.errors,
  }
}

/** The type a contract's output schema describes. */
export type RouteOutput<TContract> = TContract extends RouteContract<infer TTypes> ? InferContractSchema<TTypes["output"]> : never
/** The path parameters a contract takes. */
export type RouteParams<TContract> = TContract extends RouteContract<infer TTypes> ? InferContractObject<TTypes["params"]> : never
/** The query parameters a contract takes. */
export type RouteQuery<TContract> = TContract extends RouteContract<infer TTypes> ? InferContractObject<TTypes["query"]> : never
/** The request body a contract takes, or `never` for none. */
export type RouteBody<TContract> = TContract extends RouteContract<infer TTypes> ? (TTypes["body"] extends ContractSchemaLike ? InferContractSchema<TTypes["body"]> : never) : never
/** The error codes the contract declares (not the ones its flags imply). */
export type RouteCodes<TContract> = TContract extends RouteContract<infer TTypes> ? TTypes["code"] : never
