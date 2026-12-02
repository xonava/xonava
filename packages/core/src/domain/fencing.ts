import { ConfigurationError, StaleClaimError } from "./errors"

/**
 * One fencing token for every component that grants a lease: jobs, workflows, schedules, inbox and outbox deliveries and the
 * generic lease port. The store that grants a lease creates the token (the owner is the worker that holds it, the token is the
 * opaque value that changes for every grant) and the holder hands it back, unchanged, to every later call. Nothing but the
 * store looks inside `token`; the store compares it in the same atomic statement that mutates the row.
 *
 * `resource` names what the token fences, built with `fencingResource`. A token only ever fences the one resource it was granted
 * for: a store refuses a token whose `resource` is not the resource the call addresses, so a token from one job never fences
 * another job, and a token from one component kind never fences another.
 */
export interface FencingToken {
  readonly resource: string
  readonly owner: string
  readonly token: string
}

/** The component kinds that grant fencing tokens. The kind is the prefix of every `FencingToken.resource`. */
export type FencingKind = "job" | "workflow" | "schedule" | "inbox" | "outbox" | "lease"

export const FENCING_KINDS: readonly FencingKind[] = Object.freeze(["job", "workflow", "schedule", "inbox", "outbox", "lease"])

/**
 * The reason every `{ applied: false }` result carries when the supplied fence is not the live one: a stale token, another
 * owner's token, a lapsed lease, or a token granted for another resource.
 */
export const FENCED_OUT = "fenced-out" as const
export type FencedOutReason = typeof FENCED_OUT

const MAX_FENCING_FIELD_LENGTH = 2048

/**
 * The resource name of a fenced thing: its kind and its identifying parts, each part percent-encoded so a part can never forge
 * another kind or another part (`fencingResource("job", "a:b")` differs from `fencingResource("job", "a", "b")`).
 */
export function fencingResource(kind: FencingKind, ...parts: readonly string[]): string {
  if (parts.length === 0) throw new ConfigurationError("A fencing resource needs at least one identifying part")
  return `${kind}:${parts.map(encodeURIComponent).join(":")}`
}

/** The kind a resource name was built for, or null when it was not built by `fencingResource`. */
export function fencingResourceKind(resource: string): FencingKind | null {
  const kind = resource.slice(0, resource.indexOf(":"))
  return (FENCING_KINDS as readonly string[]).includes(kind) ? kind as FencingKind : null
}

/**
 * Creates a fencing token. Only a store that grants a lease calls this; everything else receives tokens from a store and passes
 * them back untouched. Every field must be a non-empty string.
 */
export function createFencingToken(resource: string, owner: string, token: string): FencingToken {
  for (const [name, value] of [["resource", resource], ["owner", owner], ["token", token]] as const) {
    if (typeof value !== "string" || value.length === 0 || value.length > MAX_FENCING_FIELD_LENGTH) throw new ConfigurationError(`Fencing token ${name} must be a string of 1 to ${MAX_FENCING_FIELD_LENGTH} characters`)
  }
  return Object.freeze({ resource, owner, token })
}

/** Whether `value` has the shape of a fencing token (three non-empty strings). It does not say the token is live. */
export function isFencingToken(value: unknown): value is FencingToken {
  if (typeof value !== "object" || value === null) return false
  const candidate = value as Record<string, unknown>
  return [candidate.resource, candidate.owner, candidate.token].every((field) => typeof field === "string" && field.length > 0)
}

/** Compares two strings in time that depends on the longer length only, never on where they first differ. */
function sameString(left: string, right: string): boolean {
  let difference = left.length ^ right.length
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index += 1) difference |= (left.charCodeAt(index) || 0) ^ (right.charCodeAt(index) || 0)
  return difference === 0
}

/**
 * Exact comparison of two fencing tokens: all three fields are equal, byte for byte. No prefix, case or normalisation matching,
 * and every field is compared even after one differs.
 */
export function fencingTokensEqual(left: FencingToken, right: FencingToken): boolean {
  const resource = sameString(left.resource, right.resource)
  const owner = sameString(left.owner, right.owner)
  const token = sameString(left.token, right.token)
  return resource && owner && token
}

/** Whether `fence` was granted for exactly the resource `kind` + `parts` names. Stores check this before they touch a row. */
export function fenceCovers(fence: FencingToken, kind: FencingKind, ...parts: readonly string[]): boolean {
  return isFencingToken(fence) && sameString(fence.resource, fencingResource(kind, ...parts))
}

/**
 * The error every stale-fence refusal throws: a store, a lease or a delivery runner that refuses a fence which is not the live
 * one. It is a `StaleClaimError` (code `STALE_CLAIM`), so existing handlers keep working. Operations that report a refusal as a
 * result instead of throwing return `{ applied: false, reason: "fenced-out" }` (see `FENCED_OUT`).
 */
export class FencedOutError extends StaleClaimError {
  readonly resource: string | undefined
  constructor(message: string = "Fencing token is stale, belongs to another owner or resource, or its lease has expired", resource?: string, details?: unknown) {
    super(message, details ?? (resource === undefined ? undefined : { resource }))
    this.name = "FencedOutError"
    this.resource = resource
  }
}
