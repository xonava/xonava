import { MAX_IDEMPOTENCY_KEY_LENGTH } from "../http/idempotency"
import type { CrudIdempotencyMode } from "../openapi/crudRoutes"
import { READ_FALLBACK_HEADER, READ_LAG_HEADER, READ_SOURCE_HEADER } from "../http/crudHandlers/readConsistency"
import { CrudClientMisuseError, CrudClientTransportError } from "./errors"
import type { CrudClientOptions, CrudFailure, CrudReadSource, CrudResponseMeta } from "./types"

/**
 * What every request of this package's clients (`createCrudClient`, `createOperationClient`) shares: the idempotency key, the
 * headers, the Fetch call, and the decoding of a failure. Keeping it in one place is what makes a CRUD route and a declared
 * operation behave the same for a retry, a stale version or an error envelope.
 */

const PRINTABLE_ASCII = /^[\x20-\x7e]+$/

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** The `If-Match` value for a record version: a strong entity tag. */
export function strongEtag(version: unknown): string {
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 0) {
    throw new CrudClientMisuseError("version must be a non-negative safe integer: the version of the record you read")
  }
  return `"${String(version)}"`
}

export function assertIdempotencyKey(key: unknown): string {
  if (typeof key !== "string" || key.length === 0 || key.length > MAX_IDEMPOTENCY_KEY_LENGTH || key.trim() !== key || !PRINTABLE_ASCII.test(key)) {
    throw new CrudClientMisuseError(`An Idempotency-Key must be 1 to ${String(MAX_IDEMPOTENCY_KEY_LENGTH)} printable ASCII characters without surrounding spaces`)
  }
  return key
}

function generateIdempotencyKey(): string {
  const randomUUID = (globalThis.crypto as { randomUUID?: () => string } | undefined)?.randomUUID
  if (typeof randomUUID !== "function") throw new CrudClientMisuseError("crypto.randomUUID is not available here, so no idempotency key can be generated. Fix: pass the idempotencyKey option to the client.")
  return randomUUID.call(globalThis.crypto)
}

/** The key a write is sent with: only an operation whose policy is `required` sends one (the caller's, the configured generator's, or a fresh UUID). */
export function resolveIdempotencyKey(options: CrudClientOptions, mode: CrudIdempotencyMode | undefined, supplied: string | undefined): string | undefined {
  return mode === "required" ? assertIdempotencyKey(supplied ?? options.idempotencyKey?.() ?? generateIdempotencyKey()) : undefined
}

export interface HeaderPlan {
  readonly hasBody: boolean
  /** The `Content-Type` of the body when it is not JSON. */
  readonly contentType?: string | undefined
  /** The `Accept` value when the success is not JSON. */
  readonly accept?: string | undefined
  readonly key: string | undefined
  readonly versioned: boolean
  readonly version: unknown
  /** A public operation is anonymous: the client's default headers are not sent. */
  readonly anonymous?: boolean
}

export async function resolveHeaders(options: CrudClientOptions, plan: HeaderPlan): Promise<Headers> {
  const configured = plan.anonymous === true ? undefined : typeof options.headers === "function" ? await options.headers() : options.headers
  const headers = new Headers(configured)
  // The operation's policy decides this header: a default header must not send a key the operation refuses.
  headers.delete("Idempotency-Key")
  headers.set("Accept", plan.accept ?? "application/json")
  if (plan.hasBody) headers.set("Content-Type", plan.contentType ?? "application/json")
  if (plan.key !== undefined) headers.set("Idempotency-Key", plan.key)
  if (plan.versioned) headers.set("If-Match", strongEtag(plan.version))
  return headers
}

/** The base URL without trailing slashes: both clients refuse to be built without one. */
export function normalizeBaseUrl(options: CrudClientOptions, factory: string): string {
  if (typeof options.baseUrl !== "string" || options.baseUrl.trim() === "") throw new CrudClientMisuseError(`${factory} needs a baseUrl`)
  // A loop, not /\/+$/: that pattern backtracks quadratically on a long run of slashes not at the end.
  let end = options.baseUrl.length
  // charCodeAt(-1) is NaN, so the loop also stops at the start of an all-slash string.
  while (options.baseUrl.charCodeAt(end - 1) === 0x2f) end--
  return options.baseUrl.slice(0, end)
}

export function parseJson(text: string): unknown {
  if (text === "") return undefined
  try { return JSON.parse(text) } catch { return undefined }
}

function retryAfterSeconds(headers: Headers): number | undefined {
  const value = headers.get("retry-after")
  return value !== null && /^\d+$/.test(value) ? Number(value) : undefined
}

/** What the response headers say served the read; a header that is not exactly what the server sends is ignored. */
export function readSourceOf(headers: Headers): CrudReadSource | undefined {
  const source = headers.get(READ_SOURCE_HEADER)
  if (source !== "primary" && source !== "replica") return undefined
  const lag = headers.get(READ_LAG_HEADER)
  return { source, lagMs: lag !== null && /^\d+$/.test(lag) ? Number(lag) : undefined, fellBackToPrimary: headers.get(READ_FALLBACK_HEADER) === "primary" }
}

export interface Exchange {
  readonly response: Response
  readonly text: string
  readonly parsed: unknown
  readonly meta: CrudResponseMeta
}

/** Sends one request. A network failure or an abort is a {@link CrudClientTransportError} that carries the key of the attempt. */
export async function exchange(options: CrudClientOptions, args: {
  readonly url: string
  readonly init: RequestInit
  readonly label: string
  readonly key: string | undefined
  /** Reads the body as text; `""` leaves it unread. Defaults to the whole body. */
  readonly consume?: (response: Response) => Promise<string>
}): Promise<Exchange> {
  let response: Response
  let text: string
  try {
    const send = options.fetch ?? ((input: string, requestInit: RequestInit) => globalThis.fetch(input, requestInit))
    response = await send(args.url, args.init)
    text = await (args.consume === undefined ? response.text() : args.consume(response))
  } catch (cause) {
    throw new CrudClientTransportError(`${args.label} did not complete: ${cause instanceof Error ? cause.message : String(cause)}`, { cause, idempotencyKey: args.key })
  }
  const parsed = parseJson(text)
  return { response, text, parsed, meta: { status: response.status, headers: response.headers, requestId: response.headers.get("x-request-id") ?? undefined, readSource: readSourceOf(response.headers) } }
}

/** An HTTP error status as a result: the envelope's code and message, or `UNEXPECTED_RESPONSE` when the body is not the error envelope. */
export function decodeFailure(received: Exchange): CrudFailure {
  const { parsed, text, response, meta } = received
  const envelope = isObject(parsed) && typeof parsed.code === "string" && typeof parsed.error === "string" ? parsed : undefined
  return {
    ok: false,
    ...meta,
    error: envelope === undefined
      ? { code: "UNEXPECTED_RESPONSE", message: `HTTP ${String(response.status)}`, details: parsed ?? (text === "" ? undefined : text) }
      : { code: envelope.code as string, message: envelope.error as string, details: envelope.details },
    retryAfterSeconds: retryAfterSeconds(response.headers),
  }
}

export function malformedResponse(label: string, status: number, key: string | undefined, problem = "with a body that is not the expected JSON object"): never {
  throw new CrudClientTransportError(`${label} answered ${String(status)} ${problem}`, { idempotencyKey: key })
}
