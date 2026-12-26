import { z } from "zod"
import { ConfigurationError, ValidationError } from "@xonava/core/domain"
import type { ValidationSchema } from "@xonava/core/kernel"
import { mediaTypeAllowed, scalarFromText, validateJsonSchema, type JsonSchema } from "@xonava/core/serialization"
import { compileContractSchema, type InferContractSchema } from "../openapi/contractSchema"
import { isRouteContract, type ContentOutput, type RouteContract, type RouteParams, type RouteQuery } from "../openapi/routeContract"
import {
  assertBodyUnread,
  assertDeclaredLength,
  boundedStream,
  DEFAULT_MAX_JSON_BODY_BYTES,
  parseJsonBodyText,
  parseQueryParameters,
  readRequestBodyText,
  readStreamBytes,
  RequestBodyTooLargeError,
  UnsupportedMediaTypeError,
} from "./requestBody"

/**
 * How a hand-written handler reads a request by its route contract: the same declaration the document, the typed client and the
 * behaviour check use, so what the handler accepts is what they say. Call these after the caller is admitted.
 */

const NO_REFS = { resolve: (): undefined => undefined }

/** What `readRouteBody` returns: the validated JSON value, the text, or the bytes as a bounded stream. */
export type RouteRequestBody<TContract> = TContract extends RouteContract<infer TTypes>
  ? (TTypes["body"] extends undefined ? never : ContentOutput<InferContractSchema<TTypes["body"]>>)
  : never

function assertContract(contract: unknown): asserts contract is RouteContract {
  if (!isRouteContract(contract)) throw new ConfigurationError("A route request is read by a contract made by defineRouteContract() (a copy, a deserialized object or a cast is refused). Fix: pass the contract object that defineRouteContract returned.")
}

function assertMatches(schema: JsonSchema, value: unknown, at: string): void {
  const problems = validateJsonSchema(schema, value, NO_REFS, at)
  if (problems.length === 0) return
  const issues = problems.map((problem) => {
    const split = problem.indexOf(": ")
    return { code: "invalid", path: problem.slice(0, split), message: problem.slice(split + 2) }
  })
  throw new ValidationError("The request does not match the route contract", issues)
}

/**
 * The query parameters a contract declares, typed and validated: a number or boolean is read from its text, an array parameter
 * is its repeated values, an absent optional one is absent. A repeated scalar, a missing required parameter and a value that does
 * not satisfy its schema are a `ValidationError` (400). Parameters the contract does not declare are left out.
 */
export function readRouteQuery<TContract extends RouteContract>(contract: TContract, request: Request): RouteQuery<TContract> {
  assertContract(contract)
  const arrays = new Set(Object.keys(contract.query).filter((name) => contract.query[name]!.node.kind === "array"))
  const given = parseQueryParameters(request, arrays)
  const result: Record<string, unknown> = {}
  for (const [name, schema] of Object.entries(contract.query)) {
    if (!Object.hasOwn(given, name)) {
      if (!schema.isOptional) throw new ValidationError(`The query parameter "${name}" is required`)
      continue
    }
    const compiled = compileContractSchema(schema, contract.operationId, `query.${name}`) as { items?: JsonSchema }
    const raw = given[name]!
    const value = Array.isArray(raw) ? raw.map((item) => scalarFromText(compiled.items!, item)) : scalarFromText(compiled as JsonSchema, raw)
    assertMatches(compiled as JsonSchema, value, name)
    result[name] = value
  }
  return result as RouteQuery<TContract>
}

/** The path parameters a contract declares, typed and validated as {@link readRouteQuery} does it. Every one is required. */
export function readRouteParams<TContract extends RouteContract>(contract: TContract, params: unknown): RouteParams<TContract> {
  assertContract(contract)
  const given = typeof params === "object" && params !== null ? params as Record<string, unknown> : {}
  const result: Record<string, unknown> = {}
  for (const [name, schema] of Object.entries(contract.params)) {
    const raw = Object.hasOwn(given, name) ? given[name] : undefined
    if (typeof raw !== "string") throw new ValidationError(`The path parameter "${name}" is required`)
    const compiled = compileContractSchema(schema, contract.operationId, `params.${name}`) as JsonSchema
    const value = scalarFromText(compiled, raw)
    assertMatches(compiled, value, name)
    result[name] = value
  }
  return result as RouteParams<TContract>
}

/** The path and the query of a declared route, checked before the caller is known. `pathParameters` are the checked values as sent. */
export function readRouteTarget<TContract extends RouteContract>(contract: TContract, request: Request, rawParams: unknown): { readonly params: RouteParams<TContract>; readonly query: RouteQuery<TContract>; readonly pathParameters: Record<string, string> } {
  // Left out silently, a misspelled parameter would do something other than the caller asked for.
  if ([...new URL(request.url).searchParams.keys()].some((name) => !Object.hasOwn(contract.query, name))) throw new ValidationError("The request has a query parameter this route does not take")
  const params = readRouteParams(contract, rawParams)
  const query = readRouteQuery(contract, request)
  return { params, query, pathParameters: Object.fromEntries(Object.keys(contract.params).map((name) => [name, (rawParams as Record<string, string>)[name]!])) }
}

/** The JSON body of a declared route as a schema: it accepts what {@link readRouteBody} accepts. `undefined` when the route takes none. */
export function routeBodySchema(contract: RouteContract): ValidationSchema | undefined {
  if (contract.body === undefined) return undefined
  const compiled = compileContractSchema(contract.body, contract.operationId, "body") as JsonSchema
  const parse = (value: unknown): unknown => { assertMatches(compiled, value, "$"); return value }
  return { parse, parseAsync: (value) => Promise.resolve().then(() => parse(value)) }
}

/**
 * The request body a contract declares. A JSON body is checked for its media type, size and schema (a `oneOf` by its
 * discriminator); `text()` for its media type, size and UTF-8; `binary()` for its media type, and its size while the returned
 * stream is read. A body is never sniffed: only the declared `Content-Type` is compared.
 */
export async function readRouteBody<TContract extends RouteContract>(contract: TContract, request: Request, options: { readonly maxJsonBytes?: number } = {}): Promise<RouteRequestBody<TContract>> {
  assertContract(contract)
  const { body } = contract
  if (body === undefined) throw new ConfigurationError(`Route contract "${contract.operationId}" takes no body. Fix: declare one, or do not read it.`)
  const { node } = body
  if (node.kind !== "binary" && node.kind !== "text") {
    const text = await readRequestBodyText(request, options.maxJsonBytes ?? DEFAULT_MAX_JSON_BODY_BYTES)
    if (text === "") throw new ValidationError("A request body is required")
    const value = await parseJsonBodyText(request, text, z.unknown())
    assertMatches(compileContractSchema(body, contract.operationId, "body") as JsonSchema, value, "$")
    return value as RouteRequestBody<TContract>
  }
  const contentType = request.headers.get("content-type")
  if (!mediaTypeAllowed(node.mediaTypes, contentType)) throw new UnsupportedMediaTypeError(`Request content type must be ${node.mediaTypes.join(" or ")}`)
  if (node.kind === "text") {
    const charset = /;\s*charset="?([^";\s]*)/i.exec(contentType ?? "")?.[1]
    if (charset !== undefined && charset.toLowerCase() !== "utf-8") throw new UnsupportedMediaTypeError("Request text must be UTF-8")
  }
  const tooLarge = (): Error => node.tooLarge === 400 ? new ValidationError(`The body is larger than ${String(node.maxBytes)} bytes`) : new RequestBodyTooLargeError(node.maxBytes)
  if (node.lengthRequired && !/^\d+$/.test(request.headers.get("content-length") ?? "")) throw new ValidationError("Content-Length is required")
  assertDeclaredLength(request, node.maxBytes, tooLarge)
  assertBodyUnread(request)
  const source = request.body ?? new Blob([]).stream()
  if (node.kind === "binary") return boundedStream(source, node.maxBytes, tooLarge) as RouteRequestBody<TContract>
  const bytes = await readStreamBytes(source, node.maxBytes, tooLarge)
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes) as RouteRequestBody<TContract>
  } catch {
    throw new ValidationError("The body is not valid UTF-8")
  }
}
