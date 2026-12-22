import { ConfigurationError, TimeoutError, UnavailableError } from "@xonava/core/domain"
import { abortSignalError } from "@xonava/core/resilience"
import { assertLive, positiveInteger, type SecretResolveOptions } from "./request"

export type SecretFetch = (url: string, init: RequestInit) => Promise<Response>

export interface SecretHttpOptions {
  /** Replaces the platform `fetch`, for a proxy, mutual TLS or tests. It receives the credentials. */
  readonly fetch?: SecretFetch
  /** Limit for one request, body included. Default 5000. */
  readonly timeoutMs?: number
  /** Largest response body read. Default 1 MiB. */
  readonly maxResponseBytes?: number
  /** Permits `http://` to a loopback address, for a development server. Never set it in production. */
  readonly allowInsecureLocalhost?: boolean
  readonly now?: () => number
}

export interface SecretHttp {
  /** One request within the caller's signal and deadline. Never follows a redirect. */
  send(url: string, init: RequestInit, options: SecretResolveOptions): Promise<{ readonly status: number; readonly body: unknown }>
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"])

/** A vault's base URL: HTTPS, with no user name, query or fragment. */
export function secretEndpoint(address: unknown, options: SecretHttpOptions, what: string): URL {
  let url: URL
  try { url = new URL(address as string) } catch { throw new ConfigurationError(`The ${what} address is not a URL. Fix: pass an https:// URL.`) }
  const insecureAllowed = options.allowInsecureLocalhost === true && url.protocol === "http:" && LOOPBACK.has(url.hostname)
  if (url.protocol !== "https:" && !insecureAllowed) throw new ConfigurationError(`The ${what} address must use https. Fix: use an https:// URL; only a development server on localhost may use http, with allowInsecureLocalhost.`)
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") throw new ConfigurationError(`The ${what} address must not hold a user name, password, query or fragment.`)
  return url
}

/**
 * Runs `work` under a time limit, the caller's signal and the caller's deadline. It settles on time even when the work
 * ignores the signal it is given.
 */
export async function bounded<T>(options: SecretResolveOptions, limitMs: number, now: () => number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  assertLive(options, now())
  const controller = new AbortController()
  const budget = options.deadline === undefined ? limitMs : Math.min(limitMs, options.deadline - now())
  let abort!: (error: Error) => void
  const aborted = new Promise<never>((_, reject) => { abort = (error) => { controller.abort(); reject(error) } })
  const timer = setTimeout(() => abort(new TimeoutError("The secret request timed out")), budget)
  const onAbort = (): void => abort(abortSignalError(options.signal!))
  options.signal?.addEventListener("abort", onAbort, { once: true })
  try {
    return await Promise.race([work(controller.signal), aborted])
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener("abort", onAbort)
  }
}

async function readBounded(response: Response, limit: number): Promise<string> {
  const tooLarge = (): UnavailableError => new UnavailableError("The secret store's response is larger than maxResponseBytes")
  if (Number(response.headers.get("content-length") ?? "0") > limit) { await response.body?.cancel(); throw tooLarge() }
  if (response.body === null) return ""
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ""
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return text + decoder.decode()
    size += value.byteLength
    if (size > limit) { await reader.cancel(); throw tooLarge() }
    text += decoder.decode(value, { stream: true })
  }
}

/**
 * The transport of the vault providers. Its errors carry no cause, header, URL or response text: a failing server,
 * proxy or fetch implementation may repeat a credential or a value in any of them.
 */
export function createSecretHttp(options: SecretHttpOptions): SecretHttp {
  const timeoutMs = positiveInteger(options.timeoutMs, 5_000, "timeoutMs")
  const maxResponseBytes = positiveInteger(options.maxResponseBytes, 1_048_576, "maxResponseBytes")
  // Called through a closure: a Worker rejects `fetch` invoked as another object's method.
  const send: SecretFetch = options.fetch ?? ((url, init) => fetch(url, init))
  const now = options.now ?? Date.now
  return {
    send(url, init, resolveOptions) {
      return bounded(resolveOptions, timeoutMs, now, async (signal) => {
        let status: number
        let text: string
        try {
          // "manual", not "error": Workers implement only "follow" and "manual".
          const response = await send(url, { ...init, redirect: "manual", signal })
          status = response.status
          if (response.type === "opaqueredirect" || response.redirected || (status >= 300 && status < 400)) {
            await response.body?.cancel()
            throw new ConfigurationError("The secret store answered with a redirect, which is refused so credentials are not sent elsewhere. Fix: configure the address of the active server.")
          }
          text = await readBounded(response, maxResponseBytes)
        } catch (error) {
          if (error instanceof ConfigurationError || error instanceof UnavailableError) throw error
          throw new UnavailableError("The secret store could not be reached")
        }
        let body: unknown
        try { body = JSON.parse(text) } catch { body = undefined }
        return { status, body }
      })
    },
  }
}

/** A property of parsed JSON, or `undefined` when `value` is not an object. */
export function field(value: unknown, name: string): unknown {
  return typeof value === "object" && value !== null && Object.hasOwn(value, name) ? (value as Record<string, unknown>)[name] : undefined
}

/** A header value taken from configuration or a credential source. Checked here so `fetch` never quotes it in an error. */
export function headerValue(value: unknown, what: string): string {
  if (typeof value !== "string" || !/^[\x21-\x7e]+$/.test(value)) throw new ConfigurationError(`The ${what} is empty or holds characters a header cannot carry. Fix: check where it is read from, for example for a trailing newline.`)
  return value
}

/** Awaits an application's credential function without letting its failure text through. */
export async function credential<T>(source: T | ((options: { readonly signal: AbortSignal }) => T | Promise<T>), signal: AbortSignal): Promise<T> {
  if (typeof source !== "function") return source
  try {
    return await (source as (options: { readonly signal: AbortSignal }) => T | Promise<T>)({ signal })
  } catch {
    throw new UnavailableError("The secret store credentials could not be obtained")
  }
}

/** Splits `name#field`. */
export function splitKey(key: string): { readonly name: string; readonly member: string | undefined } | undefined {
  const parts = key.split("#")
  if (parts.length > 2 || parts[0] === "" || parts[1] === "") return undefined
  return { name: parts[0]!, member: parts[1] }
}
