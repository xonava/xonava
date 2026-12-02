/**
 * The client was used wrongly: a missing or malformed version, id or idempotency key, a route the entity disables, or a client
 * built without a base URL. Thrown before any request is sent, so nothing reached the server.
 */
export class CrudClientMisuseError extends Error {
  readonly code = "CRUD_CLIENT_MISUSE"
  constructor(message: string) {
    super(message)
    this.name = "CrudClientMisuseError"
  }
}

/**
 * The request did not complete (the network failed, the call was aborted) or the server's success response could not be read.
 * An HTTP error status is never thrown: it is a result with `ok: false`. For a write, `idempotencyKey` is the key the failed
 * attempt used; pass it as `idempotencyKey` to retry, so a write that did reach the server is replayed, not repeated.
 */
export class CrudClientTransportError extends Error {
  readonly code = "CRUD_CLIENT_TRANSPORT"
  readonly idempotencyKey: string | undefined
  constructor(message: string, options: { readonly cause?: unknown; readonly idempotencyKey?: string | undefined } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = "CrudClientTransportError"
    this.idempotencyKey = options.idempotencyKey
  }
}
