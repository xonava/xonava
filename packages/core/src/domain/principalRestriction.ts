/*
 * What an API-key principal may do (docs/spec/machine-identity.md). A restriction only narrows: the service account's own
 * authorization still decides, and the restriction refuses everything it does not list. It travels inside the principal, so
 * it reaches request contexts, authorization plans and stored execution authority without a second channel.
 */
import { CapabilityError, ConfigurationError } from "./errors.js"
import type { ExecutionIdentity, Principal } from "./principal.js"

/** The `authentication.method` of a principal that authenticated with a framework API key. */
export const API_KEY_AUTHENTICATION_METHOD = "xonava-api-key" as const

/** The most entries each list of a restriction may hold. */
export const MAX_RESTRICTION_ENTRIES = 128

export interface PrincipalRestriction {
  /** The key the principal authenticated with. */
  readonly keyId: string
  /** Exact operation keys the key may run. */
  readonly operations: readonly string[]
  /** Entity or module actions the key may use, as `module:action`. */
  readonly actions: readonly string[]
}

function isStringList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.length <= MAX_RESTRICTION_ENTRIES && value.every((entry) => typeof entry === "string" && entry.length > 0 && entry.length <= 512)
}

function isRestriction(value: unknown): value is PrincipalRestriction {
  if (typeof value !== "object" || value === null) return false
  const candidate = value as Record<string, unknown>
  return Object.keys(candidate).every((key) => key === "keyId" || key === "operations" || key === "actions")
    && typeof candidate.keyId === "string" && candidate.keyId.length > 0 && isStringList(candidate.operations) && isStringList(candidate.actions)
}

/**
 * Fails closed on a half-built key principal: the API-key method requires a `service` principal with a well-formed
 * restriction, and a restriction is only ever carried by that method. So a copy that drops the restriction is invalid.
 */
export function assertPrincipalRestriction(principal: Principal): void {
  // A principal with no authentication carries no restriction; assertPrincipal refuses it where identities are admitted.
  const authentication = (principal.authentication ?? {}) as { readonly method?: unknown; readonly restriction?: unknown }
  const byKey = authentication.method === API_KEY_AUTHENTICATION_METHOD
  if (!byKey && authentication.restriction === undefined) return
  if (!byKey || principal.kind !== "service" || !isRestriction(authentication.restriction)) {
    throw new ConfigurationError("Principal refused: an API-key principal must be a service principal with a well-formed restriction. Fix: use the principal that authenticate() returned, unchanged.")
  }
}

/** The restriction of an API-key principal; `undefined` for every other principal. A malformed one throws. */
export function principalRestriction(principal: Principal): PrincipalRestriction | undefined {
  assertPrincipalRestriction(principal)
  return principal.authentication?.kind === "authenticated" ? principal.authentication.restriction : undefined
}

function restrictionsOf(identity: ExecutionIdentity): PrincipalRestriction[] {
  return [identity.actor, identity.subject].map((principal) => principalRestriction(principal)).filter((value) => value !== undefined)
}

/** Refuses an operation that a restricted identity's scopes do not list. No effect on unrestricted identities. */
export function assertIdentityAllowsOperation(identity: ExecutionIdentity, operationKey: string): void {
  for (const restriction of restrictionsOf(identity)) {
    if (!restriction.operations.includes(operationKey)) throw new CapabilityError(`operation:${operationKey}`)
  }
}

/** Refuses a module action that a restricted identity's scopes do not list. No effect on unrestricted identities. */
export function assertIdentityAllowsAction(identity: ExecutionIdentity, moduleKey: string, action: string): void {
  for (const restriction of restrictionsOf(identity)) {
    if (!restriction.actions.includes(`${moduleKey}:${action}`)) throw new CapabilityError(`${moduleKey}:${action}`)
  }
}

/**
 * A restricted identity acts only as itself: the actor and the subject are the same key, so a key can never act for, or be
 * narrowed less than, another principal. Both copies of an identity must carry the same restriction.
 */
export function assertRestrictedIdentity(identity: ExecutionIdentity, authorityIdentity: ExecutionIdentity): void {
  const found = [identity.actor, identity.subject, authorityIdentity.actor, authorityIdentity.subject].map((principal) => principalRestriction(principal))
  if (found.every((restriction) => restriction === undefined)) return
  const ids = [identity.subject, authorityIdentity.actor, authorityIdentity.subject].every((principal) => principal.id === identity.actor.id && principal.kind === identity.actor.kind)
  const same = new Set(found.map((restriction) => JSON.stringify(restriction === undefined ? null : [restriction.keyId, restriction.operations, restriction.actions]))).size === 1
  if (!ids || !same) throw new ConfigurationError("Request context refused: an API-key principal acts only as itself, with one restriction. Fix: use the identity that authenticate() returned as both actor and subject.")
}
