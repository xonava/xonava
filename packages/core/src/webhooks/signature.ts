/**
 * Standard Webhooks signatures (https://www.standardwebhooks.com): headers `webhook-id`, `webhook-timestamp` and
 * `webhook-signature`, where each signature is `v1,<base64 HMAC-SHA256 of "id.timestamp.body">`.
 */
import { ConfigurationError } from "../domain/errors"
import { hmacSha256 } from "../serialization/hmac"

export const WEBHOOK_ID_HEADER = "webhook-id"
export const WEBHOOK_TIMESTAMP_HEADER = "webhook-timestamp"
export const WEBHOOK_SIGNATURE_HEADER = "webhook-signature"
export const WEBHOOK_SECRET_PREFIX = "whsec_"
export const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300
/** Signatures one request may carry, and secrets one check may try. */
const MAX_SIGNATURES = 16
const MAX_ID_LENGTH = 255

const encoder = new TextEncoder()

function toBase64(bytes: Uint8Array): string {
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

/** The HMAC key of a `whsec_<base64>` secret (16 to 64 bytes). Throws without naming the value. */
function secretKey(secret: string): Uint8Array {
  const body = typeof secret === "string" && secret.startsWith(WEBHOOK_SECRET_PREFIX) ? secret.slice(WEBHOOK_SECRET_PREFIX.length) : ""
  let binary = ""
  try {
    binary = /^[A-Za-z0-9+/]+={0,2}$/.test(body) ? atob(body) : ""
  } catch {
    binary = ""
  }
  if (binary.length < 16 || binary.length > 64) throw new ConfigurationError("A webhook secret is not usable. Fix: use `whsec_` followed by 16 to 64 base64 encoded random bytes, as generateWebhookSecret returns.")
  return Uint8Array.from(binary, (character) => character.charCodeAt(0))
}

/** A new signing secret: 32 random bytes. */
export function generateWebhookSecret(): string {
  return `${WEBHOOK_SECRET_PREFIX}${toBase64(crypto.getRandomValues(new Uint8Array(32)))}`
}

function signedContent(id: string, timestamp: string, body: Uint8Array): Uint8Array {
  const prefix = encoder.encode(`${id}.${timestamp}.`)
  const content = new Uint8Array(prefix.length + body.length)
  content.set(prefix, 0)
  content.set(body, prefix.length)
  return content
}

const validId = (id: string): boolean => id.length > 0 && id.length <= MAX_ID_LENGTH && /^[\x21-\x7e]+$/.test(id)

/** The three headers of one attempt. Every secret signs, so a receiver accepts either one during a rotation. */
export function signWebhook(args: { readonly id: string; readonly timestamp: number; readonly body: string | Uint8Array; readonly secrets: readonly string[] }): Record<string, string> {
  if (!validId(args.id) || args.id.includes(".")) throw new ConfigurationError("A webhook message id must be 1 to 255 visible ASCII characters without a dot.")
  if (!Number.isSafeInteger(args.timestamp) || args.timestamp < 0) throw new ConfigurationError("A webhook timestamp must be whole seconds since the epoch.")
  if (args.secrets.length === 0 || args.secrets.length > MAX_SIGNATURES) throw new ConfigurationError("A webhook needs 1 to 16 signing secrets.")
  const body = typeof args.body === "string" ? encoder.encode(args.body) : args.body
  const content = signedContent(args.id, String(args.timestamp), body)
  return {
    [WEBHOOK_ID_HEADER]: args.id,
    [WEBHOOK_TIMESTAMP_HEADER]: String(args.timestamp),
    [WEBHOOK_SIGNATURE_HEADER]: args.secrets.map((secret) => `v1,${toBase64(hmacSha256(secretKey(secret), content))}`).join(" "),
  }
}

/** Compares without stopping at the first different character. The lengths of two signatures are public. */
function equalConstantTime(left: string, right: string): boolean {
  let difference = left.length ^ right.length
  for (let index = 0; index < left.length; index++) difference |= left.charCodeAt(index) ^ (right.charCodeAt(index) || 0)
  return difference === 0
}

export interface WebhookVerificationRequest {
  readonly headers: Headers
  /** The bytes as received: a parsed and re-serialised body does not verify. */
  readonly body: Uint8Array
  readonly secrets: readonly string[]
  readonly now: Date
  readonly toleranceSeconds: number
}

/** Another provider's signature scheme. Return null for every failure, without saying why. */
export interface WebhookVerifier {
  verify(request: WebhookVerificationRequest): { readonly messageId: string } | null | Promise<{ readonly messageId: string } | null>
}

/**
 * The built-in Standard Webhooks check. A repeated header reaches `Headers` as one comma-joined value: a repeated id or
 * timestamp then fails its own format, and a repeated signature header matches no signature.
 */
export const standardWebhookVerifier: WebhookVerifier = {
  verify({ headers, body, secrets, now, toleranceSeconds }) {
    const id = headers.get(WEBHOOK_ID_HEADER) ?? ""
    const timestamp = headers.get(WEBHOOK_TIMESTAMP_HEADER) ?? ""
    const signatures = (headers.get(WEBHOOK_SIGNATURE_HEADER) ?? "").split(" ")
    if (!validId(id) || id.includes(",") || id.includes(".") || !/^\d{1,12}$/.test(timestamp) || signatures.length > MAX_SIGNATURES) return null
    // Every entry must be `version,base64`: a second signature header arrives comma-joined and fails here.
    if (!signatures.every((signature) => /^[a-z0-9]{1,8},[A-Za-z0-9+/]+={0,2}$/.test(signature))) return null
    if (Math.abs(Math.floor(now.getTime() / 1000) - Number(timestamp)) > toleranceSeconds) return null
    const content = signedContent(id, timestamp, body)
    let matched = false
    for (const secret of secrets) {
      const expected = `v1,${toBase64(hmacSha256(secretKey(secret), content))}`
      for (const signature of signatures) matched = equalConstantTime(expected, signature) || matched
    }
    return matched ? { messageId: id } : null
  },
}
