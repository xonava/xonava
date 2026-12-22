import { ValidationError } from "@xonava/core/domain"
import type { SecretValue } from "@xonava/core/secrets"

export interface SecretValueInput {
  readonly value: string | Uint8Array
  readonly expiresAt?: Date
  readonly version?: string
}

/**
 * A resolved secret whose value lives in a private field, so JSON, `console.log`, `util.inspect`, spread copies and
 * structured logging never carry it. Binary input is copied; `dispose` overwrites that copy and is safe to repeat.
 * Text cannot be overwritten in JavaScript; `dispose` only drops the reference to it.
 */
class GuardedSecretValue implements SecretValue {
  #value: string | Uint8Array | undefined
  declare readonly expiresAt?: Date
  declare readonly version?: string

  constructor(input: SecretValueInput) {
    this.#value = typeof input.value === "string" ? input.value : new Uint8Array(input.value)
    if (input.expiresAt !== undefined) Object.assign(this, { expiresAt: new Date(input.expiresAt.getTime()) })
    if (input.version !== undefined) Object.assign(this, { version: input.version })
    Object.freeze(this)
  }

  get value(): string | Uint8Array {
    if (this.#value === undefined) throw new ValidationError("This secret value was disposed. Fix: resolve the secret again.")
    return this.#value
  }

  dispose(): void {
    if (this.#value instanceof Uint8Array) this.#value.fill(0)
    this.#value = undefined
  }
}

/** Builds the value a provider returns. Use it in your own providers to get the same non-disclosure behaviour. */
export function createSecretValue(input: SecretValueInput): SecretValue {
  if (!input || (typeof input.value !== "string" && !(input.value instanceof Uint8Array))) throw new ValidationError("A secret value must be a string or a Uint8Array.")
  if (input.expiresAt !== undefined && !(input.expiresAt instanceof Date && Number.isFinite(input.expiresAt.getTime()))) throw new ValidationError("A secret expiry must be a valid Date.")
  if (input.version !== undefined && (typeof input.version !== "string" || input.version.trim() === "")) throw new ValidationError("A secret version must be a non-empty string.")
  return new GuardedSecretValue(input)
}
