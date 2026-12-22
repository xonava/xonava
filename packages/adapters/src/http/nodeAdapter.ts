import type { IncomingMessage, ServerResponse } from "node:http"
import { ConfigurationError, ValidationError } from "@xonava/core/domain"
import { DEFAULT_MAX_JSON_BODY_BYTES, RequestBodyTooLargeError } from "./requestBody"
import { setAdapterHttpMetadata, type HttpAdapterOptions } from "./frameworkAdapter"

export interface NodeHttpAdapterOptions extends HttpAdapterOptions {
  /** Public HTTP(S) origin. Host and forwarded headers are never trusted to construct URLs. */
  origin: string
  maxBodyBytes?: number
}

export function validateNodeOptions(options: NodeHttpAdapterOptions): { origin: string; maxBodyBytes: number } {
  const url = new URL(options.origin)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new ConfigurationError("HTTP adapter origin must be an HTTP(S) origin without credentials, path, query, or fragment")
  }
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_JSON_BODY_BYTES
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 0) throw new ConfigurationError("maxBodyBytes must be a non-negative safe integer")
  return { origin: url.origin, maxBodyBytes }
}

/**
 * The body as the handler will see it: the original bytes, read from the connection only when the handler asks for them, so a
 * refused request is never buffered. Reconstructing parsed JSON would change validation and fingerprints, so it is refused.
 */
export function nodeRequestBody(request: IncomingMessage, parsedBody: unknown, maxBytes: number): Uint8Array | ReadableStream<Uint8Array> | undefined {
  if (parsedBody !== undefined) {
    if (!(parsedBody instanceof Uint8Array)) throw new ConfigurationError("HTTP adapters require an unparsed body or a raw Buffer; mount before JSON/text body parsers")
    if (parsedBody.byteLength > maxBytes) throw new RequestBodyTooLargeError(maxBytes)
    return parsedBody
  }
  const declared = Number(request.headers['content-length'] ?? 0)
  const hasBody = declared > 0 || request.headers['transfer-encoding'] !== undefined
  if (request.readableEnded) {
    if (hasBody) throw new ConfigurationError("HTTP request body was consumed before the adapter, so it cannot be read again. Fix: remove body-parsing middleware before the framework handler, or pass the parsed body explicitly.")
    return undefined
  }
  if (request.destroyed) throw new Error("HTTP request aborted")
  // A declared length above the limit needs no read to be refused.
  if (declared > maxBytes) throw new RequestBodyTooLargeError(maxBytes)
  return hasBody ? nodeBodyStream(request, maxBytes) : undefined
}

function nodeBodyStream(request: IncomingMessage, maxBytes: number): ReadableStream<Uint8Array> {
  let size = 0
  let attached = false
  let cleanup = () => {}
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!attached) {
        attached = true
        if (request.destroyed && !request.readableEnded) {
          controller.error(new Error("HTTP request aborted"))
          return
        }
        const fail = (error: Error) => { cleanup(); controller.error(error) }
        const onAborted = () => fail(new Error("HTTP request aborted"))
        const onEnd = () => { cleanup(); controller.close() }
        const onData = (chunk: Buffer) => {
          size += chunk.byteLength
          if (size > maxBytes) {
            fail(new RequestBodyTooLargeError(maxBytes))
            request.resume()
            return
          }
          // Pause first: enqueue can call pull again before it returns, and that resume must win.
          request.pause()
          controller.enqueue(new Uint8Array(chunk))
        }
        cleanup = () => {
          request.off('data', onData)
          request.off('end', onEnd)
          request.off('error', fail)
          request.off('aborted', onAborted)
        }
        request.on('data', onData)
        request.once('end', onEnd)
        request.once('error', fail)
        request.once('aborted', onAborted)
      }
      request.resume()
    },
    cancel() { cleanup(); request.resume() },
  }, { highWaterMark: 0 })
}

/** Unread bytes above this are not drained to keep a connection open: the connection is closed after the response. */
const MAX_DRAINED_BODY_BYTES = 64 * 1024

/**
 * Whether to close the connection after answering a request whose body was not consumed. Node discards a small remainder and
 * reuses the connection; a large or unbounded one would keep it busy receiving bytes nothing reads.
 */
export function mustCloseConnection(request: IncomingMessage): boolean {
  if (request.complete || request.readableEnded) return false
  return request.headers['transfer-encoding'] !== undefined || Number(request.headers['content-length'] ?? 0) > MAX_DRAINED_BODY_BYTES
}

export function nodeAbortSignal(request: IncomingMessage, response: ServerResponse): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController()
  const abort = () => controller.abort()
  const close = () => { if (!response.writableFinished) abort() }
  request.once('aborted', abort)
  response.once('close', close)
  request.socket.once('close', close)
  if (request.aborted || response.destroyed) abort()
  return { signal: controller.signal, cleanup: () => { request.off('aborted', abort); response.off('close', close); request.socket.off('close', close) } }
}

const hopByHop = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'])

export function responseHeaders(headers: Headers): Array<[string, string | string[]]> {
  const excluded = new Set([...hopByHop, ...(headers.get('connection') ?? '').toLowerCase().split(',').map(value => value.trim())])
  const result: Array<[string, string | string[]]> = []
  headers.forEach((value, key) => { if (!excluded.has(key) && key !== 'set-cookie') result.push([key, value]) })
  if (!excluded.has('set-cookie') && headers.getSetCookie().length) result.push(['set-cookie', headers.getSetCookie()])
  return result
}

export function nodeRequest(raw: IncomingMessage, target: string, origin: string, body: Uint8Array | ReadableStream<Uint8Array> | undefined, signal: AbortSignal): Request {
  if (!target.startsWith('/') || target.includes('#')) throw new ValidationError("Expected an origin-relative HTTP request target")
  const headers = new Headers()
  for (let index = 0; index < raw.rawHeaders.length; index += 2) headers.append(raw.rawHeaders[index]!, raw.rawHeaders[index + 1]!)
  // Concatenation keeps a leading // in the path from overriding the configured origin.
  const request = new Request(origin + target, {
    method: raw.method ?? 'GET', headers, signal,
    ...(body === undefined || raw.method === 'GET' || raw.method === 'HEAD' ? {}
      : body instanceof Uint8Array ? (body.byteLength ? { body: new Uint8Array(body) } : {})
        : { body, duplex: 'half' }),
  } as RequestInit)
  setAdapterHttpMetadata(request, { peerAddress: raw.socket.remoteAddress ?? null })
  return request
}
