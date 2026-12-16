import { ConfigurationError, ForbiddenError, UnauthorizedError } from "./errors.js"
import { encodeExecutionScopeId, executionScopesEqual, isAuthorityNarrowing, type ExecutionScope, type ExecutionScopeId } from "./executionScope.js"
import { assertPrincipal, isRfc3339UtcInstant, type ExecutionIdentity, type Principal } from "./principal.js"

export interface ScopedAuthorityTarget { readonly scope: ExecutionScope; readonly scopeId: ExecutionScopeId }
export interface PersistenceAuthorityIdentity { readonly target: ScopedAuthorityTarget }

export type AuthorityOrigin =
  | { readonly kind: "bootstrap"; readonly bootstrapKey: string }
  | { readonly kind: "route"; readonly routeKey: string }
  | { readonly kind: "authority"; readonly target: ScopedAuthorityTarget }

export interface PolicyEvidence {
  readonly policyKey: string
  readonly policyVersion: number
  readonly policyDigest: string
  readonly evaluatedAt: string
  readonly authorizationModel: "snapshot" | "continuous"
}

export interface DelegationHop {
  readonly grantId: string
  readonly issuer: Principal
  readonly source: AuthorityOrigin
  readonly target: ScopedAuthorityTarget
  readonly purpose: string
  readonly reason: string
  readonly issuedAt: string
  readonly expiresAt?: string
  readonly policy: PolicyEvidence
  readonly permittedOperationKeys?: readonly string[]
  readonly permittedActions?: readonly string[]
  readonly permittedResourceIds?: readonly string[]
  readonly revocation:
    | { readonly kind: "not-revocable-before-expiry" }
    | { readonly kind: "authoritative-store"; readonly verifierKey: string; readonly grantVersion: string }
}

export interface AuthorityGrant {
  readonly grantId: string
  readonly source: AuthorityOrigin
  readonly target: ScopedAuthorityTarget
  readonly purpose: string
  readonly reason: string
  readonly issuedAt: string
  readonly expiresAt?: string
  readonly policy: PolicyEvidence
  readonly delegationChain: readonly DelegationHop[]
  readonly impersonation:
    | { readonly kind: "none" }
    | { readonly kind: "explicit"; readonly actorId: string; readonly subjectId: string; readonly grantId: string }
}

export interface AuthorityProvenance {
  readonly identity: ExecutionIdentity
  readonly grant: AuthorityGrant
  readonly correlationId: string
  readonly causationId?: string
}

export interface DurableAuthorityProvenanceV1 {
  readonly format: "framework.authority-provenance"
  readonly formatVersion: 1
  readonly actor: Principal
  readonly subject: Principal
  readonly source: AuthorityOrigin
  readonly target: ScopedAuthorityTarget
  readonly grantId: string
  readonly purpose: string
  readonly reason: string
  readonly delegationChain: readonly DelegationHop[]
  readonly policy: PolicyEvidence
  readonly issuedAt: string
  readonly expiresAt?: string
  readonly correlationId: string
  readonly causationId?: string
}

function nonBlank(value: string, field: string): void {
  if (value.trim().length === 0) throw new ConfigurationError(`${field} must be non-empty`)
}

function assertTarget(target: ScopedAuthorityTarget, field: string): void {
  if (encodeExecutionScopeId(target.scope) !== target.scopeId) throw new ConfigurationError(`Authority refused: ${field} scope identity does not match its scope, so it may have been altered. Fix: derive the authority from the verified request context.`)
}

function assertAuthorityOrigin(origin: AuthorityOrigin, field: string): void {
  if (origin.kind === "bootstrap") {
    nonBlank(origin.bootstrapKey, `${field}.bootstrapKey`)
    return
  }
  if (origin.kind === "route") {
    nonBlank(origin.routeKey, `${field}.routeKey`)
    return
  }
  assertTarget(origin.target, `${field}.target`)
}

function targetsEqual(left: ScopedAuthorityTarget, right: ScopedAuthorityTarget): boolean {
  return left.scopeId === right.scopeId && executionScopesEqual(left.scope, right.scope)
}

function originsEqual(left: AuthorityOrigin, right: AuthorityOrigin): boolean {
  if (left.kind !== right.kind) return false
  if (left.kind === "bootstrap" && right.kind === "bootstrap") return left.bootstrapKey === right.bootstrapKey
  if (left.kind === "route" && right.kind === "route") return left.routeKey === right.routeKey
  return left.kind === "authority" && right.kind === "authority" && targetsEqual(left.target, right.target)
}

function principalsEqual(left: Principal, right: Principal): boolean {
  return left.id === right.id && left.kind === right.kind
}

function assertPolicy(policy: PolicyEvidence): void {
  nonBlank(policy.policyKey, "policy.policyKey")
  nonBlank(policy.policyDigest, "policy.policyDigest")
  if (!Number.isSafeInteger(policy.policyVersion) || policy.policyVersion < 1) throw new ConfigurationError("policy.policyVersion must be a positive safe integer")
  if (!isRfc3339UtcInstant(policy.evaluatedAt)) throw new ConfigurationError("policy.evaluatedAt must be an RFC 3339 UTC instant")
}

export interface AuthorityValidationOptions {
  readonly routeKey?: string
  /** The compiled operation identity, when validation occurs at dispatch. */
  readonly operationKey?: string
  /** The concrete action being authorized, when a delegation narrows actions. */
  readonly action?: string
  /** Every concrete resource targeted by the action, when a delegation narrows resources. */
  readonly resourceIds?: readonly string[]
  /**
   * How far in the future an `issuedAt` may be, to absorb clock drift between
   * the issuing host and this one. Expiry is never extended. Default 30 s,
   * at most 5 min.
   */
  readonly clockSkewToleranceMs?: number
}

export const DEFAULT_AUTHORITY_CLOCK_SKEW_MS = 30_000
export const MAX_AUTHORITY_CLOCK_SKEW_MS = 300_000

/*
 * Error contract: a structurally invalid authority (malformed fields, invalid
 * instants, a validation call missing required inputs) is a server-side
 * ConfigurationError. Authority that is well formed but no longer or not yet
 * valid is UnauthorizedError (re-authenticate); authority that is valid but
 * does not cover this request is ForbiddenError.
 */
function resolveSkew(options: AuthorityValidationOptions | undefined): number {
  const skew = options?.clockSkewToleranceMs ?? DEFAULT_AUTHORITY_CLOCK_SKEW_MS
  if (!Number.isSafeInteger(skew) || skew < 0 || skew > MAX_AUTHORITY_CLOCK_SKEW_MS) throw new ConfigurationError(`clockSkewToleranceMs must be an integer between 0 and ${MAX_AUTHORITY_CLOCK_SKEW_MS}`)
  return skew
}

function assertValidityWindow(issuedAt: string, expiresAt: string | undefined, now: number, skew: number, field: "grant" | "delegation"): void {
  if (!isRfc3339UtcInstant(issuedAt)) throw new ConfigurationError(`${field}.issuedAt must be an RFC 3339 UTC instant`)
  if (expiresAt !== undefined && (!isRfc3339UtcInstant(expiresAt) || Date.parse(expiresAt) <= Date.parse(issuedAt))) throw new ConfigurationError(`Authority refused: ${field} has an expiry that is not an RFC 3339 UTC instant. Fix: set expiresAt as an ISO 8601 UTC timestamp.`)
  if (Date.parse(issuedAt) > now + skew) throw new UnauthorizedError(`${field}.issuedAt is in the future`)
  if (expiresAt !== undefined && Date.parse(expiresAt) <= now) throw new UnauthorizedError(field === "grant" ? "authority grant has expired" : "delegation has expired")
}

function assertDelegationRevocation(revocation: DelegationHop["revocation"]): void {
  if (!revocation || (revocation.kind !== "authoritative-store" && revocation.kind !== "not-revocable-before-expiry")) {
    throw new ConfigurationError("Delegation refused: its revocation mode is not recognised. Fix: use the revocation modes the framework documents.")
  }
  if (revocation.kind === "authoritative-store") {
    nonBlank(revocation.verifierKey, "delegation.revocation.verifierKey")
    nonBlank(revocation.grantVersion, "delegation.revocation.grantVersion")
  }
}

function assertDelegationRestriction(
  values: readonly string[] | undefined,
  field: "permittedOperationKeys" | "permittedActions" | "permittedResourceIds",
): void {
  if (values === undefined) return
  if (!Array.isArray(values) || values.some((value) => typeof value !== "string" || value.trim().length === 0)) {
    throw new ConfigurationError(`delegation.${field} must contain only non-empty strings`)
  }
}

function assertDelegationRestrictions(hop: DelegationHop, options: AuthorityValidationOptions | undefined): void {
  assertDelegationRestriction(hop.permittedOperationKeys, "permittedOperationKeys")
  assertDelegationRestriction(hop.permittedActions, "permittedActions")
  assertDelegationRestriction(hop.permittedResourceIds, "permittedResourceIds")

  if (hop.permittedOperationKeys !== undefined) {
    if (options?.operationKey === undefined) throw new ConfigurationError("delegation operation restriction requires an operation key")
    if (!hop.permittedOperationKeys.includes(options.operationKey)) throw new ForbiddenError("delegation does not permit this operation")
  }
  if (hop.permittedActions !== undefined) {
    if (options?.action === undefined) throw new ConfigurationError("delegation action restriction requires an action")
    if (!hop.permittedActions.includes(options.action)) throw new ForbiddenError("delegation does not permit this action")
  }
  if (hop.permittedResourceIds !== undefined) {
    if (options?.resourceIds === undefined) throw new ConfigurationError("delegation resource restriction requires resource identities")
    if (options.resourceIds.length === 0) throw new ForbiddenError("delegation resource restriction does not permit an unspecified resource collection")
    if (options.resourceIds.some((resourceId) => typeof resourceId !== "string" || resourceId.trim().length === 0 || !hop.permittedResourceIds!.includes(resourceId))) {
      throw new ForbiddenError("delegation does not permit one or more resources")
    }
  }
}

export function assertAuthorityProvenance(
  provenance: AuthorityProvenance,
  scope: ExecutionScope,
  scopeId: ExecutionScopeId,
  now = new Date(),
  options?: AuthorityValidationOptions,
): void {
  assertPrincipal(provenance.identity.actor)
  assertPrincipal(provenance.identity.subject)
  nonBlank(provenance.correlationId, "authority.correlationId")
  const grant = provenance.grant
  nonBlank(grant.grantId, "grant.grantId")
  nonBlank(grant.purpose, "grant.purpose")
  nonBlank(grant.reason, "grant.reason")
  const skew = resolveSkew(options)
  const nowMs = now.getTime()
  if (!Number.isFinite(nowMs)) throw new ConfigurationError("Authority validation refused: the validation time is not a valid instant. Fix: pass the framework clock time.")
  assertValidityWindow(grant.issuedAt, grant.expiresAt, nowMs, skew, "grant")
  if (options?.routeKey !== undefined && grant.source.kind === "route" && grant.source.routeKey !== options.routeKey) {
    throw new ForbiddenError("authority grant source route does not match request route")
  }
  assertPolicy(grant.policy)
  assertAuthorityOrigin(grant.source, "grant.source")
  assertTarget(grant.target, "grant.target")
  const requestTarget = { scope, scopeId }
  if (scopeId !== encodeExecutionScopeId(scope)) throw new ConfigurationError("Request refused: its scope identity does not match its scope, so it may have been altered. Fix: resolve the scope with the framework scope resolver.")
  if (!targetsEqual(grant.target, requestTarget)) throw new ForbiddenError("request and authority target scope identity mismatch")
  if (grant.delegationChain.length > 1) throw new ForbiddenError("Delegation refused: the maximum delegation depth is one, and this chain is longer. Fix: delegate once from the original authority.")
  if (grant.delegationChain[0] && !originsEqual(grant.delegationChain[0].source, grant.source)) throw new ForbiddenError("first delegation source does not match grant source")
  let preceding: ScopedAuthorityTarget | undefined
  for (const hop of grant.delegationChain) {
    nonBlank(hop.grantId, "delegation.grantId")
    nonBlank(hop.purpose, "delegation.purpose")
    nonBlank(hop.reason, "delegation.reason")
    assertPrincipal(hop.issuer)
    assertTarget(hop.target, "delegation.target")
    assertAuthorityOrigin(hop.source, "delegation.source")
    assertPolicy(hop.policy)
    assertDelegationRevocation(hop.revocation)
    assertValidityWindow(hop.issuedAt, hop.expiresAt, nowMs, skew, "delegation")
    if (hop.expiresAt && grant.expiresAt && Date.parse(hop.expiresAt) > Date.parse(grant.expiresAt)) throw new ForbiddenError("Delegation refused: its expiry is later than the grant that allows it. Fix: set the delegation expiry at or before the grant expiry.")
    assertDelegationRestrictions(hop, options)
    if (preceding && (hop.source.kind !== "authority" || !targetsEqual(hop.source.target, preceding))) throw new ForbiddenError("Delegation refused: the chain is discontinuous, so one hop does not start where the previous ended. Fix: make each hop start at the previous hop target.")
    if (hop.source.kind === "authority" && !isAuthorityNarrowing(hop.source.target.scope, hop.target.scope)) throw new ForbiddenError("Delegation refused: it would widen or rebind the authority it derives from. Fix: delegate the same or a narrower authority.")
    preceding = hop.target
  }
  if (preceding && !targetsEqual(preceding, grant.target)) throw new ForbiddenError("delegation chain target does not match grant target")
  const { actor, subject } = provenance.identity
  if (principalsEqual(actor, subject)) {
    if (grant.impersonation.kind !== "none") throw new ForbiddenError("ordinary identity cannot contain impersonation evidence")
  } else {
    if (grant.impersonation.kind !== "explicit") throw new ForbiddenError("actor and subject differ without explicit impersonation")
    if (grant.impersonation.actorId !== actor.id || grant.impersonation.subjectId !== subject.id || grant.impersonation.grantId !== grant.grantId) throw new ForbiddenError("impersonation evidence does not match identity and grant")
    if (grant.delegationChain.some((hop) => hop.source.kind === "authority" && hop.source.target.scope.kind === "tenant")) throw new ForbiddenError("nested impersonation is forbidden")
  }
}

/**
 * Validates a persisted provenance record as a complete historical fact. Unlike
 * live authority validation, an expired grant remains valid provenance for an
 * event that was legitimately produced before expiry.
 */
export function assertDurableAuthorityProvenance(provenance: DurableAuthorityProvenanceV1): void {
  if (provenance.format !== "framework.authority-provenance" || provenance.formatVersion !== 1) {
    throw new ConfigurationError("Authority provenance refused: it is not in the durable format, so it cannot be trusted. Fix: issue the provenance from a trusted operation.")
  }
  assertPrincipal(provenance.actor)
  assertPrincipal(provenance.subject)
  nonBlank(provenance.grantId, "durable authority grantId")
  nonBlank(provenance.purpose, "durable authority purpose")
  nonBlank(provenance.reason, "durable authority reason")
  nonBlank(provenance.correlationId, "durable authority correlationId")
  if (!isRfc3339UtcInstant(provenance.issuedAt)) throw new ConfigurationError("durable authority issuedAt must be an RFC 3339 UTC instant")
  if (provenance.expiresAt && !isRfc3339UtcInstant(provenance.expiresAt)) throw new ConfigurationError("durable authority expiresAt must be an RFC 3339 UTC instant")
  if (provenance.expiresAt && Date.parse(provenance.expiresAt) <= Date.parse(provenance.issuedAt)) throw new ConfigurationError("durable authority expiresAt must be after issuedAt")
  assertTarget(provenance.target, "durable authority target")
  assertAuthorityOrigin(provenance.source, "durable authority source")
  assertPolicy(provenance.policy)
  if (provenance.delegationChain.length > 1) throw new ConfigurationError("Delegation refused: the maximum delegation depth is one, and this chain is longer. Fix: delegate once from the original authority.")
  if (provenance.delegationChain[0] && !originsEqual(provenance.delegationChain[0].source, provenance.source)) {
    throw new ConfigurationError("Delegation refused: its first source does not match the durable authority source, so it could carry another principal's authority. Fix: delegate from the identity that holds the authority.")
  }
  let preceding: ScopedAuthorityTarget | undefined
  for (const hop of provenance.delegationChain) {
    nonBlank(hop.grantId, "delegation.grantId")
    nonBlank(hop.purpose, "delegation.purpose")
    nonBlank(hop.reason, "delegation.reason")
    assertPrincipal(hop.issuer)
    assertTarget(hop.target, "delegation.target")
    assertAuthorityOrigin(hop.source, "delegation.source")
    assertPolicy(hop.policy)
    assertDelegationRevocation(hop.revocation)
    assertDelegationRestriction(hop.permittedOperationKeys, "permittedOperationKeys")
    assertDelegationRestriction(hop.permittedActions, "permittedActions")
    assertDelegationRestriction(hop.permittedResourceIds, "permittedResourceIds")
    if (!isRfc3339UtcInstant(hop.issuedAt)) throw new ConfigurationError("delegation.issuedAt must be an RFC 3339 UTC instant")
    if (hop.expiresAt && !isRfc3339UtcInstant(hop.expiresAt)) throw new ConfigurationError("delegation.expiresAt must be an RFC 3339 UTC instant")
    if (hop.expiresAt && Date.parse(hop.expiresAt) <= Date.parse(hop.issuedAt)) throw new ConfigurationError("delegation.expiresAt must be after issuedAt")
    if (hop.expiresAt && provenance.expiresAt && Date.parse(hop.expiresAt) > Date.parse(provenance.expiresAt)) {
      throw new ConfigurationError("Delegation refused: its expiry is later than the grant that allows it. Fix: set the delegation expiry at or before the grant expiry.")
    }
    if (preceding && (hop.source.kind !== "authority" || !targetsEqual(hop.source.target, preceding))) {
      throw new ConfigurationError("Delegation refused: the chain is discontinuous, so one hop does not start where the previous ended. Fix: make each hop start at the previous hop target.")
    }
    if (hop.source.kind === "authority" && !isAuthorityNarrowing(hop.source.target.scope, hop.target.scope)) {
      throw new ConfigurationError("Delegation refused: it would widen or rebind the authority it derives from. Fix: delegate the same or a narrower authority.")
    }
    preceding = hop.target
  }
  if (preceding && !targetsEqual(preceding, provenance.target)) {
    throw new ConfigurationError("Delegation refused: its chain target does not match the durable authority target. Fix: end the chain at the identity the authority names.")
  }
}

/** Freezes the whole graph, including children of an already-frozen parent. */
function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (typeof value !== "object" || value === null || seen.has(value)) return value
  seen.add(value)
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child, seen)
  return Object.freeze(value)
}

export function freezeAuthorityProvenance(provenance: AuthorityProvenance): AuthorityProvenance { return deepFreeze(provenance) }
