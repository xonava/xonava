/**
 * Inbound webhooks. The signature is checked over the raw bytes before anything reads them; the message id then goes
 * through the application's idempotency store, whose commit receipt is written in the handling operation's transaction (or
 * atomic batch), so a redelivery never runs a committed handling again and a failed one can be retried.
 */
import { ConfigurationError } from "../domain/errors"
import type { RequestContext } from "../domain/requestContext"
import { isAtomicBatchIdempotencyPort, isDurableIdempotencyPort, isTransactionalIdempotencyPort, type IdempotencyCommitItem, type IdempotencyPort } from "../events/durability/idempotency"
import { createOperation } from "../operation/createOperation"
import type { OperationDefinition } from "../operation/operationDefinition"
import type { CommitMarkerEntry } from "../operation/operationEffectCollector"
import type { OperationEnvironment } from "../operation/operationRunContext"
import { sha256Hex } from "../serialization/sha256"
import { assertOptionNames, resolveNumberSetting } from "../domain/settings"
import { DEFAULT_WEBHOOK_TOLERANCE_MS, standardWebhookVerifier, type WebhookVerifier } from "./signature"

export const DEFAULT_MAX_WEBHOOK_RECEIVE_BYTES = 256 * 1024
const MAX_WEBHOOK_RECEIVE_BYTES = 64 * 1024 * 1024
/** An old message is a replay: no sender needs more than a day. */
const MAX_WEBHOOK_TOLERANCE_MS = 86_400_000
const OPTIONS = { source: true, secrets: true, verifier: true, toleranceMs: true, maxBodyBytes: true, operation: true, environment: true, identity: true, idempotency: true, now: true, onError: true } as const
const RECEIPT = Object.freeze({ status: 200 })

/** What the declared operation receives. */
export interface ReceivedWebhook {
  readonly source: string
  readonly messageId: string
  /** The parsed JSON body. It is the sender's data: validate it. */
  readonly payload: unknown
}

export interface CreateWebhookReceiverOptions<TResult> {
  /** Names the sender. Message ids are deduplicated per source and tenant. */
  readonly source: string
  /** The secrets that may have signed: several during a rotation. */
  readonly secrets: () => readonly string[] | Promise<readonly string[]>
  readonly verifier?: WebhookVerifier
  /** How far the time of a message may be from now. An older message may be a replay and is refused. */
  readonly toleranceMs?: number
  readonly maxBodyBytes?: number
  /** The declared mutation that handles a message. On a store without interactive transactions it declares `atomicBatch`. */
  readonly operation: OperationDefinition<ReceivedWebhook, TResult>
  /** The application's operation environment, without a request. */
  readonly environment: OperationEnvironment
  /** The declared system identity the operation runs as: a frozen request context whose route is bound to the operation. */
  readonly identity: (message: ReceivedWebhook & { readonly operationKey: string }) => RequestContext | Promise<RequestContext>
  /** The application's idempotency store. It must be able to commit its receipt with the business write. */
  readonly idempotency: IdempotencyPort<unknown>
  readonly now?: () => Date
  /** Called with a failed handling. The response never carries it. */
  readonly onError?: (error: unknown) => void
}

export interface WebhookReceiver {
  /** 200 handled or duplicate; 401 not verified; 405, 413 and 400 malformed; 409 and 500 retry later. */
  receive(request: Request): Promise<Response>
}

const answer = (status: number, body: string, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify({ [status < 300 ? "status" : "error"]: body }), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } })

/** The raw body, or null once it passes `limit`: a declared length is not trusted. */
async function readRaw(request: Request, limit: number): Promise<Uint8Array | null> {
  if (Number(request.headers.get("content-length") ?? 0) > limit) return null
  if (request.body === null) return new Uint8Array()
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      await reader.cancel().catch(() => {})
      return null
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
  return bytes
}

export function createWebhookReceiver<TResult>(options: CreateWebhookReceiverOptions<TResult>): WebhookReceiver {
  assertOptionNames<CreateWebhookReceiverOptions<TResult>>("createWebhookReceiver", OPTIONS, options)
  if (typeof options.source !== "string" || !/^[\x21-\x7e]{1,100}$/.test(options.source)) throw new ConfigurationError("A webhook receiver needs a source name of 1 to 100 visible ASCII characters.")
  if (options.operation.kind !== "mutation") throw new ConfigurationError("A webhook receiver dispatches to a mutation operation, not a read. Fix: declare the operation with kind mutation.")
  if (!isDurableIdempotencyPort(options.idempotency)) throw new ConfigurationError("The idempotency store cannot commit a receipt with the business write, so a duplicate could run twice. Fix: use a transactional or atomic-batch idempotency store.")
  // Each pipeline writes only its own kind of receipt: a transactional one in a required transaction, a batch item in an atomic batch.
  const definition = options.operation as { readonly atomicity?: { readonly mode?: string }; readonly atomicBatch?: unknown }
  const capabilities = (options.environment as { readonly persistence?: { readonly capabilities?: { readonly atomicBatchIdempotency?: boolean } } }).persistence?.capabilities
  const paired = definition.atomicity?.mode === "required" && (isTransactionalIdempotencyPort(options.idempotency)
    || (definition.atomicBatch !== undefined && capabilities?.atomicBatchIdempotency === true))
  if (!paired) throw new ConfigurationError("The webhook operation does not commit the receipt with the write. Fix: declare required atomicity, and for an atomic-batch idempotency store also atomicBatch on a persistence provider that commits receipts in the batch.")
  if (typeof options.identity !== "function" || typeof options.secrets !== "function") throw new ConfigurationError("A webhook receiver needs its secrets and a system identity.")
  if ((options.environment as { request?: unknown }).request !== undefined) throw new ConfigurationError("The webhook environment must not carry a request.")
  const tolerance = resolveNumberSetting("Webhook receiver toleranceMs", { default: DEFAULT_WEBHOOK_TOLERANCE_MS, min: 1_000, max: MAX_WEBHOOK_TOLERANCE_MS }, options.toleranceMs)
  const limit = resolveNumberSetting("Webhook receiver maxBodyBytes", { default: DEFAULT_MAX_WEBHOOK_RECEIVE_BYTES, min: 1, max: MAX_WEBHOOK_RECEIVE_BYTES }, options.maxBodyBytes)
  const verifier = options.verifier ?? standardWebhookVerifier
  const operation = createOperation(options.operation)
  const idempotency = options.idempotency
  const now = options.now ?? ((): Date => new Date())

  async function handle(request: Request, body: Uint8Array, messageId: string): Promise<Response> {
    let payload: unknown
    try {
      payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body))
    } catch {
      return answer(400, "the body is not JSON")
    }
    const message: ReceivedWebhook = Object.freeze({ source: options.source, messageId, payload })
    const context = await options.identity({ ...message, operationKey: operation.key })
    const encoder = new TextEncoder()
    const identity = {
      scope: `xonava.webhook:${sha256Hex(encoder.encode(JSON.stringify([context.scopeId, options.source])))}`,
      key: messageId,
      fingerprint: sha256Hex(body),
    }
    const acquired = await idempotency.acquire(identity)
    if (acquired.outcome === "replay" || acquired.outcome === "business-committed") return answer(200, "duplicate")
    if (acquired.outcome === "in-progress") return answer(409, "the message is being handled", { "retry-after": "5" })
    if (acquired.outcome !== "acquired") return answer(409, "the message id was used for a different body")

    const receipt: IdempotencyCommitItem = { ...identity, token: acquired.token }
    const marker: CommitMarkerEntry = { name: "idempotency-commit" }
    if (isTransactionalIdempotencyPort(idempotency)) marker.commit = async (_result, persistence) => { await idempotency.markCommittedInTransaction(receipt, persistence) }
    else if (isAtomicBatchIdempotencyPort(idempotency)) marker.batchItem = () => idempotency.createCommitBatchItem(receipt)
    let committed = false
    try {
      await operation.run({ operation: { ...options.environment, request: context, signal: request.signal, commitMarkers: [marker] } as OperationEnvironment, input: message })
      committed = true
      await idempotency.complete({ ...identity, token: acquired.token, result: RECEIPT })
    } catch (error) {
      options.onError?.(error)
      // The receipt says whether the business write committed; abandon leaves a committed reservation alone.
      if (!committed && !(error !== null && typeof error === "object" && (error as { committed?: unknown }).committed === true)) {
        await idempotency.abandon?.({ ...identity, token: acquired.token }).catch((abandonError: unknown) => options.onError?.(abandonError))
        return answer(500, "the message was not handled")
      }
    }
    return answer(200, "accepted")
  }

  return {
    async receive(request) {
      if (request.method !== "POST") return answer(405, "method not allowed", { allow: "POST" })
      try {
        const body = await readRaw(request, limit)
        if (body === null) return answer(413, "the body is too large")
        const secrets = await options.secrets()
        let verified: { readonly messageId: string } | null = null
        try {
          verified = await verifier.verify({ headers: request.headers, body, secrets, now: now(), toleranceMs: tolerance })
        } catch (error) {
          options.onError?.(error)
        }
        if (verified === null || verified.messageId.length === 0 || verified.messageId.length > 255) return answer(401, "unauthorized")
        return await handle(request, body, verified.messageId)
      } catch (error) {
        options.onError?.(error)
        return answer(500, "the message was not handled")
      }
    },
  }
}
