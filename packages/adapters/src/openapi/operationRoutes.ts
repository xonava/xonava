import { ConfigurationError } from "@xonava/core/domain"
import { compileContractSchema, isContentNode, type ContractContentNode } from "./contractSchema"
import { routeErrorShapes, successHeaders, type ErrorShape } from "./errorResponses"
import { validateJsonSchema, type JsonSchema } from "@xonava/core/serialization"
import { idempotencyParameter, ifMatchParameter, sortParameters } from "./parameters"
import { isRouteContract, pathTemplateNames, routeErrorContext, type RouteContract } from "./routeContract"
import type { OpenApiJson, OpenApiJsonObject, OpenApiOperationInput } from "./types"

type Mutable = Record<string, OpenApiJson>

/** One declared route as the generator plans it: the contract, the key of its route binding and the error responses it has. */
export interface PlannedRoute {
  readonly contract: RouteContract
  readonly routeKey: string | undefined
  readonly shapes: readonly ErrorShape[]
}

function fail(contract: RouteContract, message: string): never {
  throw new ConfigurationError(`Route contract "${contract.operationId}": ${message.replace(/\.$/, "")}. Fix: make the route binding and the route contract declare the same method, path, exposure and parameters.`)
}

/** `/orders/:id` (a route binding) as `/orders/{id}` (a document path). */
function templated(pathTemplate: string): string {
  return pathTemplate.replaceAll(/:([A-Za-z_][A-Za-z0-9_]*)/g, "{$1}")
}

/** Requires a compiled route binding to serve exactly what the contract says. */
export function assertContractBinding(contract: RouteContract, binding: NonNullable<Exclude<OpenApiOperationInput, RouteContract>["binding"]>): void {
  const { routeKey } = contract
  if (binding.transport !== "http") fail(contract, `route binding "${binding.routeKey}" is not an HTTP route.`)
  if (binding.method.toUpperCase() !== contract.method) fail(contract, `route binding "${binding.routeKey}" uses ${binding.method.toUpperCase()}, but the contract declares ${contract.method}.`)
  if (templated(binding.pathTemplate) !== contract.path) fail(contract, `route binding "${binding.routeKey}" serves "${binding.pathTemplate}", but the contract declares "${contract.path}".`)
  if (binding.exposure !== contract.exposure) fail(contract, `route binding "${binding.routeKey}" is ${binding.exposure}, but the contract declares ${contract.exposure}.`)
  if (routeKey !== undefined && routeKey !== binding.routeKey) fail(contract, `routeKey "${routeKey}" is not the key of its route binding "${binding.routeKey}".`)
}

/**
 * Plans a declared route: only a contract made by `defineRouteContract` is documented, and when the route's compiled binding is
 * given it must serve exactly what the contract says (an HTTP route with the contract's method, path and exposure).
 */
export function planRoute(input: OpenApiOperationInput): PlannedRoute {
  const contract: unknown = isRouteContract(input) ? input : (input as { contract?: unknown } | null)?.contract
  if (!isRouteContract(contract)) throw new ConfigurationError("An OpenAPI operation must be a route contract made by defineRouteContract() (a copy, a deserialized object or a cast is refused).")
  const binding = isRouteContract(input) ? undefined : input.binding
  let routeKey = contract.routeKey
  if (binding !== undefined) {
    assertContractBinding(contract, binding)
    routeKey = binding.routeKey
  }
  return { contract, routeKey, shapes: routeErrorShapes(routeErrorContext(contract)) }
}

function checked(contract: RouteContract, schema: OpenApiJsonObject, value: unknown, where: string): void {
  let problems: string[]
  try { problems = validateJsonSchema(schema as JsonSchema, value, { resolve: () => undefined }) } catch (error) { return fail(contract, `${where} cannot be checked: ${error instanceof Error ? error.message : String(error)}`) }
  if (problems.length > 0) fail(contract, `${where} does not match its schema: ${problems.join("; ")}`)
}

/** The media types of a `binary()` or `text()` body as the document carries them. Raw bytes have no schema. */
function rawContent(node: Extract<ContractContentNode, { kind: "binary" | "text" }>): Mutable {
  const media: OpenApiJsonObject = { ...(node.kind === "text" ? { schema: { type: "string" } } : {}), "x-xonava-content": node.kind, "x-xonava-max-bytes": node.maxBytes }
  return Object.fromEntries(node.mediaTypes.map((type) => [type, media]))
}

const withExampleSet = (schema: OpenApiJsonObject, examples: Mutable): Mutable => ({
  "application/json": { schema, ...(Object.keys(examples).length === 0 ? {} : { examples }) },
})

/** The query parameters of a contract; an array is sent by repeating its name (`style: form`, `explode: true`). */
export function queryParameters(contract: RouteContract, schemas: Readonly<Record<string, OpenApiJson>>): Mutable[] {
  return Object.keys(contract.query).map((name) => {
    const required = !contract.query[name]!.isOptional
    return {
      name, in: "query", required, schema: schemas[name]!,
      ...(contract.query[name]!.node.kind === "array" ? { style: "form", explode: true } : {}),
      ...(required ? { "x-xonava-missing-response": { status: 400, code: "VALIDATION_ERROR" } } : {}),
    }
  })
}

/** The request body of a contract, or `undefined`. `schema` is the compiled JSON schema of a JSON body. */
export function requestBodyObject(contract: RouteContract, schema: OpenApiJsonObject | undefined, examples: Mutable = {}): OpenApiJsonObject | undefined {
  const node = contract.body?.node
  if (node === undefined) return undefined
  if (node.kind !== "binary" && node.kind !== "text") return { required: true, content: withExampleSet(schema!, examples) }
  return {
    required: true,
    content: rawContent(node),
    ...(node.lengthRequired ? { "x-xonava-length-required": true } : {}),
    ...(node.tooLarge === 400 ? { "x-xonava-too-large-response": { status: 400, code: "VALIDATION_ERROR" } } : {}),
  }
}

/** The success response of a contract, with the headers in `baseHeaders` and the ones it declares. */
export function successResponseObject(contract: RouteContract, description: string, schema: OpenApiJsonObject | undefined, baseHeaders: OpenApiJsonObject, examples: Mutable = {}): Mutable {
  const node = contract.output.node
  const headers: Mutable = { ...baseHeaders }
  for (const name of Object.keys(contract.responseHeaders).sort()) {
    const header = contract.responseHeaders[name]!
    headers[name] = { required: !header.isOptional, schema: compileContractSchema(header, contract.operationId, `responseHeaders.${name}`) }
  }
  return {
    description,
    ...(Object.keys(headers).length === 0 ? {} : { headers }),
    ...(node.kind === "empty" ? {} : { content: node.kind === "binary" || node.kind === "text" ? rawContent(node) : withExampleSet(schema!, examples) }),
  }
}

/** The examples of a contract, checked against the schemas they illustrate: an example that does not match fails generation. */
function describeExamples(contract: RouteContract, schemas: { readonly params: Mutable; readonly query: Mutable; readonly body: OpenApiJsonObject | undefined; readonly output: OpenApiJsonObject | undefined }): {
  readonly parameters: Record<string, Mutable>
  readonly body: Mutable
  readonly response: Mutable
} {
  const parameters: Record<string, Mutable> = {}
  const body: Mutable = {}
  const response: Mutable = {}
  for (const example of contract.examples) {
    const label = (part: string): string => `example "${example.name}" ${part}`
    const meta = example.summary === undefined ? {} : { summary: example.summary }
    for (const [group, schemaOf] of [["params", schemas.params], ["query", schemas.query]] as const) {
      const values = example.request?.[group]
      if (values === undefined) continue
      for (const [name, value] of Object.entries(values)) {
        if (!Object.hasOwn(schemaOf, name)) fail(contract, `${label(group)} names "${name}", which the contract does not declare.`)
        checked(contract, schemaOf[name] as OpenApiJsonObject, value, label(`${group}.${name}`))
        ;(parameters[`${group}:${name}`] ??= {})[example.name] = { ...meta, value: value as OpenApiJson }
      }
    }
    if (example.request?.body !== undefined) {
      if (schemas.body === undefined) fail(contract, `${label("body")} is given, but the contract takes no ${contract.body === undefined ? "" : "JSON "}body.`)
      checked(contract, schemas.body, example.request.body, label("body"))
      body[example.name] = { ...meta, value: example.request.body as OpenApiJson }
    }
    if (example.response !== undefined) {
      if (schemas.output === undefined) fail(contract, `${label("response")} is given, but the contract answers no JSON body.`)
      checked(contract, schemas.output, example.response, label("response"))
      response[example.name] = { ...meta, value: example.response as OpenApiJson }
    }
  }
  return { parameters, body, response }
}

/** The operation of a planned route, as the document carries it. `security` is the document's requirement for authenticated routes. */
export function buildRouteOperation(planned: PlannedRoute, security: readonly OpenApiJson[], seenOperations: Set<string>): OpenApiJsonObject {
  const { contract } = planned
  const { operationId } = contract
  if (seenOperations.has(operationId)) fail(contract, `the operation id is used by two routes.`)
  seenOperations.add(operationId)
  const params: Mutable = {}
  for (const name of pathTemplateNames(operationId, contract.path)) params[name] = compileContractSchema(contract.params[name]!, operationId, `params.${name}`)
  const query: Mutable = {}
  for (const name of Object.keys(contract.query)) query[name] = compileContractSchema(contract.query[name]!, operationId, `query.${name}`)
  const body = contract.body === undefined || isContentNode(contract.body.node) ? undefined : compileContractSchema(contract.body, operationId, "body")
  const output = isContentNode(contract.output.node) ? undefined : compileContractSchema(contract.output, operationId, "output")
  const examples = describeExamples(contract, { params, query, body, output })
  const withExamples = (key: string): Mutable => (examples.parameters[key] === undefined ? {} : { examples: examples.parameters[key]! })

  const parameters: OpenApiJson[] = []
  for (const name of Object.keys(params)) parameters.push({ name, in: "path", required: true, schema: params[name]!, ...withExamples(`params:${name}`) })
  for (const parameter of queryParameters(contract, query)) parameters.push({ ...parameter, ...withExamples(`query:${String(parameter.name)}`) })
  if (contract.idempotency === "required") parameters.push(idempotencyParameter(true))
  if (contract.versioned) parameters.push(ifMatchParameter())
  sortParameters(parameters)

  const responses: Mutable = {
    [String(contract.successStatus)]: successResponseObject(contract, "The operation succeeded.", output, successHeaders(), examples.response),
  }
  for (const shape of planned.shapes) responses[String(shape.status)] = { $ref: `#/components/responses/${shape.name}` }
  const requestBody = requestBodyObject(contract, body, examples.body)
  const csrf = contract.csrf ? "Requires a valid CSRF token, as the application's `assertValidCsrf` defines it." : undefined
  const description = [contract.description, csrf].filter((part): part is string => part !== undefined).join(" ")
  return {
    operationId,
    summary: contract.summary ?? operationId,
    ...(description === "" ? {} : { description }),
    tags: [...contract.tags],
    parameters,
    ...(requestBody === undefined ? {} : { requestBody }),
    responses,
    security: contract.exposure === "public" ? [] : security,
    ...(planned.routeKey === undefined ? {} : { "x-xonava-route": planned.routeKey }),
  }
}
