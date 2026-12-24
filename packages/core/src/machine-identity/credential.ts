/*
 * The API key format `<prefix>_<keyId>_<secret>` and its stored hash. The secret is 32 random bytes, so a plain SHA-256 is
 * enough: a slow password hash defends a low-entropy secret against guessing, and there is nothing to guess here.
 */
import { ConfigurationError } from "../domain/errors"
import { hmacSha256Hex } from "../serialization/hmac"
import { sha256Hex } from "../serialization/sha256"

const KEY_ID_BYTES = 12
const SECRET_BYTES = 32
const SECRET_CHARS = 43
const PREFIX = /^[a-z][a-z0-9]{1,11}$/

export function assertKeyPrefix(prefix: string): void {
  if (typeof prefix !== "string" || !PREFIX.test(prefix)) throw new ConfigurationError("API key prefix refused: it must be 2 to 12 lower-case letters or digits, starting with a letter. Fix: choose a short prefix such as \"sk\".")
}

const bytes = (length: number): Uint8Array => globalThis.crypto.getRandomValues(new Uint8Array(length))
const hex = (value: Uint8Array): string => Array.from(value, (byte) => byte.toString(16).padStart(2, "0")).join("")
const base64url = (value: Uint8Array): string => btoa(String.fromCharCode(...value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")

export const newKeyId = (): string => hex(bytes(KEY_ID_BYTES))

const REDACTED = "[REDACTED]"

/**
 * A full API key, shown once. Printing, concatenating, serialising or inspecting it gives `[REDACTED]`; only `reveal()`
 * returns the text, so a log or an error that receives the object by accident never carries the key.
 */
export class ApiKeySecret {
  readonly #value: string
  constructor(value: string) { this.#value = value }
  reveal(): string { return this.#value }
  toString(): string { return REDACTED }
  toJSON(): string { return REDACTED }
  [Symbol.for("nodejs.util.inspect.custom")](): string { return REDACTED }
}

export interface GeneratedKey {
  readonly key: ApiKeySecret
  readonly secret: string
  readonly lastFour: string
}

export function generateKey(prefix: string, keyId: string): GeneratedKey {
  const secret = base64url(bytes(SECRET_BYTES))
  return { key: new ApiKeySecret(`${prefix}_${keyId}_${secret}`), secret, lastFour: secret.slice(-4) }
}

export interface PresentedKey { readonly keyId: string; readonly secret: string }

/** `null` for anything that is not exactly one key of this prefix; the length is bounded before the text is looked at. */
export function parseKey(prefix: string, presented: unknown): PresentedKey | null {
  const length = prefix.length + 1 + KEY_ID_BYTES * 2 + 1 + SECRET_CHARS
  if (typeof presented !== "string" || presented.length !== length || !presented.startsWith(`${prefix}_`)) return null
  const match = /^([0-9a-f]{24})_([A-Za-z0-9_-]{43})$/.exec(presented.slice(prefix.length + 1))
  return match === null ? null : { keyId: match[1]!, secret: match[2]! }
}

/** SHA-256 of the secret, or its HMAC under the pepper when one is configured. */
export function hashSecret(secret: string, pepper: Uint8Array | undefined): string {
  const data = new TextEncoder().encode(secret)
  return pepper === undefined ? sha256Hex(data) : hmacSha256Hex(pepper, data)
}

/** Compares two hashes in time that depends only on the length of the expected one. */
export function hashesEqual(expected: string, stored: string): boolean {
  let difference = expected.length ^ stored.length
  for (let index = 0; index < expected.length; index++) difference |= expected.charCodeAt(index) ^ (stored.charCodeAt(index) || 0)
  return difference === 0
}
