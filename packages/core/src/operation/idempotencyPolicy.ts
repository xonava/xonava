import { ConfigurationError, ValidationError } from "../domain/errors"
import type { OperationIdempotencyPolicy } from "./operationDefinition"

const IDEMPOTENCY_MODES = ["required", "derived", "forbidden"] as const

/**
 * 0.6.0: a mutation declares how a transport obtains its idempotency key (`required`, `derived` or `forbidden`), so a missing
 * policy can no longer silently mean "optional". A read is not idempotent by key and never declares one.
 *
 * Returns the declared policy of a mutation, `undefined` for a read. Throws `ConfigurationError` for a read that declares a
 * policy and for a mutation whose policy is missing or invalid, naming the allowed modes.
 */
export function resolveOperationIdempotencyPolicy(definition: { readonly key: string; readonly kind: "read" | "mutation" }): OperationIdempotencyPolicy | undefined {
  const policy = (definition as { idempotency?: unknown }).idempotency
  if (definition.kind === "read") {
    if ("idempotency" in definition) throw new ConfigurationError(`Read operation ${definition.key} must not declare idempotency: a read is not idempotent by key.`)
    return undefined
  }
  const allowed = IDEMPOTENCY_MODES.map(value => JSON.stringify(value)).join(", ")
  if (typeof policy !== "object" || policy === null || Array.isArray(policy)) {
    throw new ConfigurationError(`Mutation operation ${definition.key} must declare idempotency: { mode } with mode one of ${allowed}.`)
  }
  const mode = (policy as { mode?: unknown }).mode
  if (typeof mode !== "string" || !(IDEMPOTENCY_MODES as readonly string[]).includes(mode)) {
    throw new ConfigurationError(`Mutation operation ${definition.key} declares an invalid idempotency mode. Fix: use one of ${allowed}.`)
  }
  const allowedKeys = mode === "derived" ? ["mode", "key"] : ["mode"]
  for (const name of Object.keys(policy)) {
    if (!allowedKeys.includes(name)) throw new ValidationError(`Unknown property "${name}" in idempotency policy for operation ${definition.key}.`)
  }
  if (mode === "derived" && typeof (policy as { key?: unknown }).key !== "function") {
    throw new ConfigurationError(`Mutation operation ${definition.key} declares idempotency mode "derived" and requires a key function: (input) => string.`)
  }
  return policy as OperationIdempotencyPolicy
}
