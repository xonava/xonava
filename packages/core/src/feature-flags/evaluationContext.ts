import { decodeExecutionScopeId, encodeExecutionScopeId, validateExecutionScope, type ExecutionScope } from "../domain/executionScope"
import type { PrincipalKind } from "../domain/principal"
import type { RequestContext } from "../domain/requestContext"
import { ValidationError } from "../domain/errors"
import type { FeatureFlagContext } from "./featureFlags"

/**
 * The flat, vendor-neutral form of a `FeatureFlagContext`: string keys with string, number or boolean values. It is the shape
 * OpenFeature (and most flag vendors) take as an evaluation context. The mapping is specified in `docs/spec/feature-flags.md`.
 */
export type FlatFeatureFlagContext = Readonly<Record<string, string | number | boolean>>

/** Reserved keys of the flat form. `targetingKey` is OpenFeature's; `xonava.*` keys are written by core and rejected as attributes. */
export const FEATURE_FLAG_CONTEXT_KEYS = Object.freeze({
  targetingKey: "targetingKey",
  scopeId: "xonava.scope.id",
  scopeKind: "xonava.scope.kind",
  scopeKey: "xonava.scope.key",
  principalKind: "xonava.principal.kind",
} as const)

export const FEATURE_FLAG_RESERVED_KEY_PREFIX = "xonava."
export const MAX_FEATURE_FLAG_ATTRIBUTES = 64
export const MAX_FEATURE_FLAG_KEY_LENGTH = 256
export const MAX_FEATURE_FLAG_STRING_BYTES = 1024

const PRINCIPAL_KINDS: readonly PrincipalKind[] = ["human", "service", "system", "anonymous"]
const encoder = new TextEncoder()

const invalid = (reason: string): ValidationError => new ValidationError(`Feature flag context is invalid: ${reason}.`)

function scopeKey(scope: ExecutionScope): string {
  switch (scope.kind) {
    case "application": return scope.applicationKey
    case "tenant": return scope.tenantId
    case "platform": return scope.platformKey
    case "system": return scope.systemKey
  }
}

function isReservedKey(key: string): boolean {
  return key === FEATURE_FLAG_CONTEXT_KEYS.targetingKey || key.startsWith(FEATURE_FLAG_RESERVED_KEY_PREFIX)
}

function validatedAttributes(attributes: unknown): Readonly<Record<string, string | number | boolean>> | undefined {
  if (attributes === undefined) return undefined
  if (typeof attributes !== "object" || attributes === null || Array.isArray(attributes)) throw invalid("attributes must be an object")
  const entries = Object.entries(attributes)
  if (entries.length > MAX_FEATURE_FLAG_ATTRIBUTES) throw invalid(`at most ${MAX_FEATURE_FLAG_ATTRIBUTES} attributes are allowed`)
  const output: Record<string, string | number | boolean> = {}
  for (const [key, value] of entries) {
    if (!key.trim() || key.length > MAX_FEATURE_FLAG_KEY_LENGTH) throw invalid("an attribute key is blank or too long")
    if (isReservedKey(key)) throw invalid("an attribute key is reserved")
    const scalar = typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value)) || (typeof value === "string" && encoder.encode(value).byteLength <= MAX_FEATURE_FLAG_STRING_BYTES)
    if (!scalar) throw invalid("an attribute value must be a boolean, a finite number or a bounded string")
    Object.defineProperty(output, key, { value, enumerable: true, writable: true, configurable: true })
  }
  return Object.freeze(output)
}

/**
 * Validates a flag evaluation context and returns a frozen copy that holds only the contract's own fields (a spread copy,
 * a JSON round trip or a cast cannot smuggle extra fields through). Invalid scope, principal or attributes throw `ValidationError`.
 */
export function validateFeatureFlagContext(context: FeatureFlagContext): FeatureFlagContext {
  const value: unknown = context
  if (typeof value !== "object" || value === null) throw invalid("context must be an object")
  const candidate = value as { scope?: unknown; principal?: { id?: unknown; kind?: unknown } | null; attributes?: unknown }
  let scope: ExecutionScope
  try { scope = validateExecutionScope(candidate.scope) } catch { throw invalid("scope is not a valid execution scope") }
  let principal: FeatureFlagContext["principal"]
  if (candidate.principal !== undefined) {
    const p = candidate.principal
    if (typeof p !== "object" || p === null || typeof p.id !== "string" || !p.id.trim() || typeof p.kind !== "string" || !PRINCIPAL_KINDS.includes(p.kind as PrincipalKind)) throw invalid("principal must carry a non-empty id and a valid kind")
    if (encoder.encode(p.id).byteLength > MAX_FEATURE_FLAG_STRING_BYTES) throw invalid("principal id is too long")
    principal = Object.freeze({ id: p.id, kind: p.kind as PrincipalKind })
  }
  const attributes = validatedAttributes(candidate.attributes)
  return Object.freeze({ scope: Object.freeze({ ...scope }), ...(principal !== undefined ? { principal } : {}), ...(attributes !== undefined ? { attributes } : {}) })
}

/**
 * Derives the evaluation context from a running operation: the scope is the request's execution scope and the principal is the
 * request's `identity.subject` (whose behaviour is being decided, not the actor that carries it out). Attributes are the caller's
 * own scalar facts. An operation without a request has no trusted scope, so this fails closed.
 */
export function featureFlagContextFromOperation(
  operation: { readonly request?: Pick<RequestContext, "scope" | "identity"> },
  attributes?: Readonly<Record<string, string | number | boolean>>,
): FeatureFlagContext {
  const request = operation.request
  if (!request) throw invalid("the operation has no request context")
  return validateFeatureFlagContext({ scope: request.scope, principal: { id: request.identity.subject.id, kind: request.identity.subject.kind }, ...(attributes !== undefined ? { attributes } : {}) })
}

/**
 * Maps a context to its flat form: `targetingKey` is the principal id (absent without a principal); `xonava.scope.id` is the
 * canonical `ExecutionScopeId`, `xonava.scope.kind` and `xonava.scope.key` the scope's kind and identifying value;
 * `xonava.principal.kind` the principal kind; every attribute keeps its own key. Reserved keys never come from attributes.
 */
export function toFlatFeatureFlagContext(context: FeatureFlagContext): FlatFeatureFlagContext {
  const valid = validateFeatureFlagContext(context)
  const flat: Record<string, string | number | boolean> = {}
  for (const [key, value] of Object.entries(valid.attributes ?? {})) Object.defineProperty(flat, key, { value, enumerable: true, writable: true, configurable: true })
  flat[FEATURE_FLAG_CONTEXT_KEYS.scopeId] = encodeExecutionScopeId(valid.scope)
  flat[FEATURE_FLAG_CONTEXT_KEYS.scopeKind] = valid.scope.kind
  flat[FEATURE_FLAG_CONTEXT_KEYS.scopeKey] = scopeKey(valid.scope)
  if (valid.principal) {
    flat[FEATURE_FLAG_CONTEXT_KEYS.targetingKey] = valid.principal.id
    flat[FEATURE_FLAG_CONTEXT_KEYS.principalKind] = valid.principal.kind
  }
  return Object.freeze(flat)
}

/**
 * The inverse of `toFlatFeatureFlagContext` for a flat context a vendor-neutral caller supplies. The scope is read only from
 * `xonava.scope.id` and must decode to a canonical scope whose `kind` and `key` agree with the other `xonava.scope.*` keys when
 * present; `targetingKey` and `xonava.principal.kind` come together or not at all. Any other key must hold a scalar and becomes an
 * attribute; an unsupported value, a missing scope or an inconsistent context throws `ValidationError`. The flat context is
 * trusted exactly as far as the server code that built it: never copy request input into `xonava.*` keys.
 */
export function fromFlatFeatureFlagContext(flat: Readonly<Record<string, unknown>>): FeatureFlagContext {
  if (typeof flat !== "object" || flat === null || Array.isArray(flat)) throw invalid("the flat context must be an object")
  const read = (key: string): unknown => (Object.hasOwn(flat, key) ? flat[key] : undefined)
  const scopeId = read(FEATURE_FLAG_CONTEXT_KEYS.scopeId)
  if (typeof scopeId !== "string") throw invalid(`${FEATURE_FLAG_CONTEXT_KEYS.scopeId} is required`)
  let scope: ExecutionScope
  try { scope = decodeExecutionScopeId(scopeId) } catch { throw invalid(`${FEATURE_FLAG_CONTEXT_KEYS.scopeId} is not a canonical scope id`) }
  const kind = read(FEATURE_FLAG_CONTEXT_KEYS.scopeKind)
  const key = read(FEATURE_FLAG_CONTEXT_KEYS.scopeKey)
  if ((kind !== undefined && kind !== scope.kind) || (key !== undefined && key !== scopeKey(scope))) throw invalid("the scope keys disagree with the scope id")
  const targeting = read(FEATURE_FLAG_CONTEXT_KEYS.targetingKey)
  const principalKind = read(FEATURE_FLAG_CONTEXT_KEYS.principalKind)
  if ((targeting === undefined) !== (principalKind === undefined)) throw invalid("targetingKey and the principal kind must be given together")
  const attributes: Record<string, string | number | boolean> = {}
  for (const [name, value] of Object.entries(flat)) {
    if (isReservedKey(name)) {
      if (name !== FEATURE_FLAG_CONTEXT_KEYS.targetingKey && !Object.values(FEATURE_FLAG_CONTEXT_KEYS).includes(name as never)) throw invalid("an unknown reserved key was supplied")
      continue
    }
    if (value === undefined) continue
    Object.defineProperty(attributes, name, { value, enumerable: true, writable: true, configurable: true })
  }
  return validateFeatureFlagContext({
    scope,
    ...(targeting !== undefined ? { principal: { id: targeting as string, kind: principalKind as PrincipalKind } } : {}),
    attributes,
  })
}
