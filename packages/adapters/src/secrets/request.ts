import { ConfigurationError, TimeoutError, ValidationError } from "@xonava/core/domain"
import { abortSignalError } from "@xonava/core/resilience"
import { isSecretReference, type SecretReference } from "@xonava/core/secrets"

export interface SecretResolveOptions {
  readonly signal?: AbortSignal
  /** Absolute time in epoch milliseconds. */
  readonly deadline?: number
}

/** Refuses a request that is cancelled or past its deadline, before any provider work. */
export function assertLive(options: SecretResolveOptions | undefined, now: number): void {
  if (options?.signal?.aborted) throw abortSignalError(options.signal)
  if (options?.deadline === undefined) return
  if (!Number.isFinite(options.deadline)) throw new ValidationError("A secret deadline must be a finite epoch-millisecond number.")
  if (options.deadline <= now) throw new TimeoutError("The secret request's deadline has passed")
}

/**
 * The reference checks every provider makes. A provider answers only references that name it, so a reference meant for
 * one store is never looked up in another. Messages never repeat any part of the reference.
 */
export function assertReference(reference: unknown, providerName?: string): asserts reference is SecretReference {
  if (!isSecretReference(reference)) throw new ValidationError("Not a secret reference. Fix: create it with secretReference(provider, key, version).")
  const version: unknown = reference.version
  if (version !== undefined && (typeof version !== "string" || version.trim() === "")) throw new ValidationError("A secret reference's version must be a non-empty string.")
  if (providerName !== undefined && reference.provider !== providerName) throw new ValidationError(`This secret provider is named "${providerName}" and the reference names another. Fix: use secretReference("${providerName}", key).`)
}

export function providerName(name: unknown, fallback: string): string {
  if (name === undefined) return fallback
  if (typeof name !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(name)) throw new ConfigurationError("A secret provider name must be 1 to 64 letters, digits, dot, dash or underscore.")
  return name
}

export function positiveInteger(value: unknown, fallback: number, option: string, minimum = 1): number {
  if (value === undefined) return fallback
  // setTimeout cannot hold more than 2^31 - 1 milliseconds; a larger delay would fire at once.
  if (!Number.isSafeInteger(value) || (value as number) < minimum || (value as number) > 2_147_483_647) throw new ConfigurationError(`${option} must be an integer from ${minimum} to 2147483647.`)
  return value as number
}

/** How a text value from a store becomes a secret: as it is, or base64-decoded to bytes. */
export type SecretEncoding = "text" | "base64"

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

/** Strict standard base64. Surrounding white space is ignored; anything else is refused without echoing the input. */
export function decodeBase64(text: string): Uint8Array {
  const compact = text.trim()
  if (compact === "" || !BASE64.test(compact)) throw new ConfigurationError("A secret declared as base64 is not valid base64. Fix: store it with standard padded base64, or declare it as text.")
  const binary = atob(compact)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
  return bytes
}
