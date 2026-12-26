import type { ValidationSchemaInput } from "@xonava/core/kernel"
import { ConfigurationError, toValidationSchema, ValidationError } from "@xonava/core/domain"
import type { HttpRequestMetadata } from "./trustedClientIp"

export const DEFAULT_MAX_JSON_BODY_BYTES = 1024 * 1024
const MAX_BODY_BYTES = 1024 * 1024 * 1024
/** Of a whole server: file bodies pass through it as a stream. */
export const MAX_BODY_BYTES_RULE = Object.freeze({ default: DEFAULT_MAX_JSON_BODY_BYTES, min: 0, max: MAX_BODY_BYTES })
/** Ceiling: the JSON body of a mutation is held in memory while it is checked. */
export const MAX_MUTATION_BODY_BYTES = 64 * 1024 * 1024
/** Of one mutation. */
const DEFAULT_MUTATION_BODY_BYTES = 1024 * 1024
export const MUTATION_BODY_BYTES_RULE = Object.freeze({ default: DEFAULT_MUTATION_BODY_BYTES, min: 1, max: MAX_MUTATION_BODY_BYTES })

export class InvalidJsonError extends Error {
  readonly code = "INVALID_JSON"

  constructor() {
    super("Invalid JSON body")
    this.name = "InvalidJsonError"
  }
}

export class RequestBodyTooLargeError extends Error {
  readonly code = "REQUEST_BODY_TOO_LARGE"

  constructor(readonly maxBytes: number) {
    super("Request body is too large")
    this.name = "RequestBodyTooLargeError"
  }
}

export class UnsupportedMediaTypeError extends Error {
  readonly code = "UNSUPPORTED_MEDIA_TYPE"

  constructor(message = "Request content type must be JSON encoded as UTF-8") {
    super(message)
    this.name = "UnsupportedMediaTypeError"
  }
}

export class RequestBodyNotAcceptedError extends Error {
  readonly code = "BODY_NOT_ACCEPTED"

  constructor() {
    super("This operation does not accept a request body")
    this.name = "RequestBodyNotAcceptedError"
  }
}

function assertJsonContentType(request: Request): void {
  const contentType = request.headers.get("content-type")
  if (!contentType) throw new UnsupportedMediaTypeError()
  const [mediaType, ...parameters] = contentType.split(";").map((part) => part.trim().toLowerCase())
  if (mediaType !== "application/json" && !/^application\/[^;\s]+\+json$/.test(mediaType ?? "")) {
    throw new UnsupportedMediaTypeError()
  }
  const charset = parameters.find((parameter) => parameter.startsWith("charset="))?.slice("charset=".length)
  if (charset && charset !== "utf-8") throw new UnsupportedMediaTypeError()
}

function declaredLength(request: Request): number {
  const contentLength = request.headers.get("content-length")
  return contentLength ? Number(contentLength) : NaN
}

export function assertDeclaredLength(request: Request, maxBytes: number, tooLarge: () => Error = () => new RequestBodyTooLargeError(maxBytes)): void {
  const declared = declaredLength(request)
  if (Number.isFinite(declared) && declared > maxBytes) throw tooLarge()
}

/** Passes `source` through, failing once it exceeds `maxBytes`. Nothing is pulled from `source` until it is read. */
export function boundedStream(source: ReadableStream<Uint8Array>, maxBytes: number, tooLarge: () => Error = () => new RequestBodyTooLargeError(maxBytes)): ReadableStream<Uint8Array> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let totalBytes = 0
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      reader ??= source.getReader()
      const { done, value } = await reader.read()
      if (done) return controller.close()
      totalBytes += value.byteLength
      if (totalBytes <= maxBytes) return controller.enqueue(value)
      controller.error(tooLarge())
      void reader.cancel().catch(() => undefined)
    },
    cancel: (reason) => reader ? reader.cancel(reason) : source.cancel(reason),
  }, { highWaterMark: 0 })
}

/**
 * Holds the steps that run before the body is read to the route's limit. A declared length above it is refused from the header
 * alone. A body of undeclared length is replaced, on the same request object, by a stream that fails past the limit, so reads
 * and clones by those steps are bounded while the object keeps its identity and anything the runtime added to it. Only
 * `new Request(request)` reads past the replacement.
 */
export function limitRequestBody(request: Request, maxBytes: number): void {
  assertDeclaredLength(request, maxBytes)
  // The transport delimits a body by its declared length, so only an undeclared one can exceed what the header says.
  if (declaredLength(request) >= 0 && !request.headers.has("transfer-encoding")) return
  const source = request.body
  if (!source || request.bodyUsed) return
  const bounded = new Request(request.url, { method: request.method, headers: request.headers, signal: request.signal, body: boundedStream(source, maxBytes), duplex: "half" } as RequestInit)
  const read = (name: "arrayBuffer" | "blob" | "bytes" | "formData" | "json" | "text" | "clone") => ({
    configurable: true,
    value: () => (bounded as unknown as Record<string, () => unknown>)[name]!(),
  })
  Object.defineProperties(request, {
    body: { configurable: true, get: () => bounded.body },
    bodyUsed: { configurable: true, get: () => bounded.bodyUsed },
    arrayBuffer: read("arrayBuffer"),
    blob: read("blob"),
    bytes: read("bytes"),
    formData: read("formData"),
    json: read("json"),
    text: read("text"),
    clone: read("clone"),
  })
}

/** Every byte of `body`, failing as soon as there are more than `maxBytes`. */
export async function readStreamBytes(body: ReadableStream<Uint8Array>, maxBytes: number, tooLarge: () => Error = () => new RequestBodyTooLargeError(maxBytes)): Promise<Uint8Array> {
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      totalBytes += value.byteLength
      if (totalBytes > maxBytes) {
        throw tooLarge()
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }

  const bytes = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

/** Refuses a body that an earlier step already consumed: the handler reads it after the caller is admitted. */
export function assertBodyUnread(request: Request): void {
  if (request.bodyUsed) {
    throw new ConfigurationError("The request body was consumed before the handler read it. Fix: declare the step that reads it (normalization.readsRequestBody for session and admission resolvers, adapterDeps.csrfReadsRequestBody for assertValidCsrf) and read it through request.clone().")
  }
}

/**
 * The request body as text, read from a clone and bounded by `maxBytes`. The only reader of a client body in the HTTP layer:
 * the handler calls it after the caller is admitted, so it also refuses a request whose body an earlier step already consumed.
 */
export async function readRequestBodyText(request: Request, maxBytes: number): Promise<string> {
  assertDeclaredLength(request, maxBytes)
  assertBodyUnread(request)
  const body = request.clone().body
  if (!body) return ""

  const bytes = await readStreamBytes(body, maxBytes)
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  } catch {
    throw new InvalidJsonError()
  }
}

export async function parseJsonBodySafely<TSchema>(
  request: Request,
  schema?: ValidationSchemaInput,
  maxBytes = DEFAULT_MAX_JSON_BODY_BYTES,
): Promise<TSchema | undefined> {
  return parseJsonBodyText<TSchema>(request, await readRequestBodyText(request, maxBytes), schema)
}

/** Validates text already read with `readRequestBodyText`: media type, JSON and the declared contract. */
export async function parseJsonBodyText<TSchema>(request: Request, text: string, schema?: ValidationSchemaInput): Promise<TSchema | undefined> {
  if (!text) {
    if (!schema) return undefined
  } else {
    if (!schema) throw new RequestBodyNotAcceptedError()
    assertJsonContentType(request)
  }

  let raw: unknown
  try {
    raw = JSON.parse(text) as unknown
  } catch {
    throw new InvalidJsonError()
  }

  return toValidationSchema(schema).parseAsync(raw) as Promise<TSchema>
}

const MAX_REQUEST_METADATA_LENGTH = 256
const MAX_USER_AGENT_LENGTH = 512

function generateRequestId(): string {
  try {
    return crypto.randomUUID()
  } catch {
    return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  }
}

function boundedHeader(request: Request, name: string, maxLength: number): string {
  return (request.headers.get(name) ?? "").trim().slice(0, maxLength)
}

export type TrustedClientIpResolver = (request: Request, metadata?: HttpRequestMetadata) => string | null | undefined

export const DEFAULT_MAX_QUERY_PARAMETER_BYTES = 64 * 1024

export function parseUniqueQueryParameters(request: Request): Record<string, string> {
  return parseQueryParameters(request, new Set()) as Record<string, string>
}

/**
 * The query parameters of a request. A name in `arrays` may be repeated and is always an array, a single value being an array of
 * one; any other name that is repeated is refused. Each value is bounded.
 */
export function parseQueryParameters(request: Request, arrays: ReadonlySet<string>): Record<string, string | string[]> {
  const query = Object.create(null) as Record<string, string | string[]>
  for (const [key, value] of new URL(request.url).searchParams.entries()) {
    const array = arrays.has(key)
    if (!array && Object.hasOwn(query, key)) throw new ValidationError(`Duplicate query parameter: ${key}`)
    if (new TextEncoder().encode(value).byteLength > DEFAULT_MAX_QUERY_PARAMETER_BYTES) {
      throw new ValidationError(`Query parameter "${key}" exceeds the maximum of ${DEFAULT_MAX_QUERY_PARAMETER_BYTES} UTF-8 bytes`)
    }
    if (!array) query[key] = value
    else if (Object.hasOwn(query, key)) (query[key] as string[]).push(value)
    else query[key] = [value]
  }
  return query
}

export function resolveRequestMetadata(
  request: Request,
  resolveClientIp?: TrustedClientIpResolver,
  metadata?: HttpRequestMetadata,
): { requestId: string; correlationId: string; ipAddress: string; userAgent: string | null } {
  const resolvedIp = resolveClientIp?.(request, metadata)?.trim().slice(0, MAX_REQUEST_METADATA_LENGTH)
  const requestId = generateRequestId()
  return {
    requestId,
    correlationId: boundedHeader(request, "x-correlation-id", MAX_REQUEST_METADATA_LENGTH) || requestId,
    ipAddress: resolvedIp || "unknown",
    userAgent: boundedHeader(request, "user-agent", MAX_USER_AGENT_LENGTH) || null,
  }
}
