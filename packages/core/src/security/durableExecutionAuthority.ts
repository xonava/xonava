import { ConfigurationError, FrameworkCoreError } from "../domain/errors"
import { assertDurableAuthorityProvenance, type DurableAuthorityProvenanceV1 } from "../domain/authority"
import { encodeExecutionScopeId, executionScopesEqual, isAuthorityNarrowing, validateExecutionScope, type ExecutionScope, type ExecutionScopeId } from "../domain/executionScope"
import { isRfc3339UtcInstant, type ExecutionIdentity } from "../domain/principal"
import type { RequestContext } from "../domain/requestContext"
import { cloneAndFreezeDefinition } from "../kernel/definitionIntegrity"
import { canonicalJsonString, decodeCanonicalJson } from "../serialization/canonicalJson"
import { FORMAT_DEFAULT_MAX_CANONICAL_BYTES } from "../spec/formatVersions"
import { principalRestriction, type PrincipalRestriction } from "../domain/principalRestriction"
import { markIssuedApiKeyPrincipal } from "../domain/issuedApiKeyPrincipal"
import { assertDynamicFactEvidence, createAuthorizedExecutionPlan, type AuthorizedExecutionPlan, type DynamicFactEvidence } from "./authorizedExecutionPlan"
import type { AuthorizationFactRevalidator } from "./authorizationFacts"
import type { PersistenceProvider } from "../persistence/provider"

/*
 * Durable execution authority (docs/spec/execution.md, "Durable execution authority").
 *
 * Deferred work (a job, a workflow instance, a schedule occurrence, an inbox replay) runs later, on a worker that has no request.
 * The authority it runs under is captured once, from the trusted operation that created the work, stored with the record, and is
 * the only source of the identity and scope a worker uses. There is no ambient or system identity fallback.
 */

export const DURABLE_EXECUTION_AUTHORITY_FORMAT = "framework.execution-authority" as const
export const DURABLE_EXECUTION_AUTHORITY_FORMAT_VERSION = 1 as const
/** Canonical-JSON byte ceiling of one encoded authority (a registered format limit). */
export const MAX_DURABLE_EXECUTION_AUTHORITY_BYTES: number = FORMAT_DEFAULT_MAX_CANONICAL_BYTES.durableExecutionAuthority
const MAX_IDENTIFIER_BYTES = 512
const MAX_DYNAMIC_FACTS = 64

/** What enqueued the work. */
export type ExecutionAuthorityCausation =
  | { readonly kind: "operation"; readonly operationId: string; readonly operationKey?: string }
  | { readonly kind: "job"; readonly jobId: string }
  | { readonly kind: "schedule"; readonly scheduleId: string }
  | { readonly kind: "workflow"; readonly workflowId: string }
  | { readonly kind: "replay"; readonly consumerKey: string; readonly messageId: string }

/** Why the authority held when it was issued. */
export type ExecutionAuthorityBasis =
  /** An authorization plan allowed the originating operation; its policy evidence and recheckable facts are recorded. */
  | {
    readonly kind: "authorization-plan"
    readonly action: string
    readonly policy: { readonly key: string; readonly version: number; readonly digest: string }
    readonly dynamicFacts: readonly DynamicFactEvidence[]
  }
  /** The originating request's grant (recorded in the provenance) is the whole basis; the operation had no plan. */
  | { readonly kind: "grant" }
  /** Framework- or host-initiated work with no end-user request. `reason` names why. */
  | { readonly kind: "system"; readonly reason: string }

/** How a worker rechecks the authority before it runs the handler. */
export type ExecutionAuthorityRevalidationMethod =
  /** Recheck the plan's recorded dynamic facts through the existing `AuthorizationFactRevalidator`. */
  | "authorization-facts"
  /** Ask the host to re-run its authorizer for the recorded identity, scope and action. */
  | "authorizer"
  /** Ask the host whether the actor and subject are still active. */
  | "identity-active"

export type ExecutionAuthorityRevalidation =
  | { readonly kind: "none" }
  | { readonly kind: "revalidate-on-run"; readonly method: ExecutionAuthorityRevalidationMethod }

/**
 * `exact` (default): the definition that runs must be the version the authority was issued for. `at-least`: a newer version
 * of the same definition (an upcast job, a newer workflow definition) may run it; an older one never may.
 */
export type ExecutionAuthorityDefinitionVersionRule = "exact" | "at-least"

export interface DurableExecutionAuthorityV1 {
  readonly format: typeof DURABLE_EXECUTION_AUTHORITY_FORMAT
  readonly formatVersion: typeof DURABLE_EXECUTION_AUTHORITY_FORMAT_VERSION
  /** The identity and grant evidence of the originating request, in the shape events already carry. */
  readonly provenance: DurableAuthorityProvenanceV1
  /** The scope the deferred work runs in. It equals the provenance target or narrows it (platform or system to a tenant). */
  readonly scope: ExecutionScope
  readonly scopeId: ExecutionScopeId
  readonly causation: ExecutionAuthorityCausation
  readonly basis: ExecutionAuthorityBasis
  readonly issuedAt: string
  readonly revalidation: ExecutionAuthorityRevalidation
  /** The job or workflow definition version the authority was issued for. */
  readonly definitionVersion: number
  readonly definitionVersionRule: ExecutionAuthorityDefinitionVersionRule
}

// Only `createDurableExecutionAuthority` and `deriveDurableExecutionAuthority` register issued objects, and only the decoder
// registers decoded ones, so a structurally identical object (literal, spread, JSON round trip, cast) is never accepted
// where an issued authority is required.
const issuedAuthorities = new WeakSet<object>()
const decodedAuthorities = new WeakSet<object>()

/** True for an authority issued by core or decoded from a stored record by core (frozen, validated). */
export function isDurableExecutionAuthority(value: unknown): value is DurableExecutionAuthorityV1 {
  return typeof value === "object" && value !== null && Object.isFrozen(value) && (issuedAuthorities.has(value) || decodedAuthorities.has(value))
}

/** True only for an authority issued in this process by `createDurableExecutionAuthority` / `deriveDurableExecutionAuthority`. */
export function isIssuedDurableExecutionAuthority(value: unknown): value is DurableExecutionAuthorityV1 {
  return typeof value === "object" && value !== null && Object.isFrozen(value) && issuedAuthorities.has(value)
}

/** Stores call this on enqueue/start: only issued authorities (never caller data) are persisted. */
export function assertIssuedDurableExecutionAuthority(value: unknown, label = "execution authority"): asserts value is DurableExecutionAuthorityV1 {
  if (!isIssuedDurableExecutionAuthority(value)) {
    throw new ConfigurationError(`${label} must be issued by createDurableExecutionAuthority; caller-supplied authority data is never trusted`)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function bytesOf(value: string): number { return new TextEncoder().encode(value).byteLength }

function identifier(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) throw new ConfigurationError(`${field} must be a non-empty string`)
  if (bytesOf(value) > MAX_IDENTIFIER_BYTES) throw new ConfigurationError(`Execution authority refused: ${field} exceeds ${MAX_IDENTIFIER_BYTES} bytes. Fix: shorten ${field}.`)
  return value
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], field: string): void {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new ConfigurationError(`Execution authority refused: ${field} has unknown field "${key}". Fix: remove it; only the documented fields are stored.`)
}

function assertCausation(value: unknown): asserts value is ExecutionAuthorityCausation {
  if (!isRecord(value)) throw new ConfigurationError("execution authority causation must be an object")
  switch (value.kind) {
    case "operation":
      exactKeys(value, ["kind", "operationId", "operationKey"], "causation")
      identifier(value.operationId, "causation.operationId")
      if (value.operationKey !== undefined) identifier(value.operationKey, "causation.operationKey")
      return
    case "job": exactKeys(value, ["kind", "jobId"], "causation"); identifier(value.jobId, "causation.jobId"); return
    case "schedule": exactKeys(value, ["kind", "scheduleId"], "causation"); identifier(value.scheduleId, "causation.scheduleId"); return
    case "workflow": exactKeys(value, ["kind", "workflowId"], "causation"); identifier(value.workflowId, "causation.workflowId"); return
    case "replay":
      exactKeys(value, ["kind", "consumerKey", "messageId"], "causation")
      identifier(value.consumerKey, "causation.consumerKey"); identifier(value.messageId, "causation.messageId")
      return
    default: throw new ConfigurationError("Execution authority refused: its causation kind is not recognised. Fix: issue the authority from a trusted operation instead of building it by hand.")
  }
}

function assertBasis(value: unknown): asserts value is ExecutionAuthorityBasis {
  if (!isRecord(value)) throw new ConfigurationError("execution authority basis must be an object")
  switch (value.kind) {
    case "grant": exactKeys(value, ["kind"], "basis"); return
    case "system": exactKeys(value, ["kind", "reason"], "basis"); identifier(value.reason, "basis.reason"); return
    case "authorization-plan": {
      exactKeys(value, ["kind", "action", "policy", "dynamicFacts"], "basis")
      identifier(value.action, "basis.action")
      const policy = value.policy
      if (!isRecord(policy)) throw new ConfigurationError("basis.policy must be an object")
      exactKeys(policy, ["key", "version", "digest"], "basis.policy")
      identifier(policy.key, "basis.policy.key"); identifier(policy.digest, "basis.policy.digest")
      if (!Number.isSafeInteger(policy.version) || (policy.version as number) < 1) throw new ConfigurationError("basis.policy.version must be a positive safe integer")
      if (!Array.isArray(value.dynamicFacts) || value.dynamicFacts.length > MAX_DYNAMIC_FACTS) throw new ConfigurationError(`basis.dynamicFacts must be an array of at most ${MAX_DYNAMIC_FACTS} facts`)
      for (const fact of value.dynamicFacts as DynamicFactEvidence[]) assertDynamicFactEvidence(fact, "mutation")
      return
    }
    default: throw new ConfigurationError("Execution authority refused: its basis kind is not recognised. Fix: issue the authority from a trusted operation instead of building it by hand.")
  }
}

const REVALIDATION_METHODS: readonly string[] = ["authorization-facts", "authorizer", "identity-active"]

function assertRevalidation(value: unknown, basis: ExecutionAuthorityBasis): asserts value is ExecutionAuthorityRevalidation {
  if (!isRecord(value)) throw new ConfigurationError("execution authority revalidation must be an object")
  if (value.kind === "none") { exactKeys(value, ["kind"], "revalidation"); return }
  if (value.kind !== "revalidate-on-run") throw new ConfigurationError("Execution authority refused: its revalidation kind is not recognised. Fix: use the revalidation policy builders the framework exports.")
  exactKeys(value, ["kind", "method"], "revalidation")
  if (typeof value.method !== "string" || !REVALIDATION_METHODS.includes(value.method)) throw new ConfigurationError("Execution authority refused: its revalidation method is not recognised. Fix: use the revalidation policy builders the framework exports.")
  if (value.method === "authorization-facts" && basis.kind !== "authorization-plan") {
    throw new ConfigurationError("authorization-facts revalidation requires an authorization-plan basis")
  }
}

const AUTHORITY_KEYS = ["format", "formatVersion", "provenance", "scope", "scopeId", "causation", "basis", "issuedAt", "revalidation", "definitionVersion", "definitionVersionRule"] as const

/**
 * Validates a complete authority as a historical fact (an expired grant stays valid provenance). Throws `ConfigurationError`
 * for a malformed value, an unknown format version, or an oversized encoding. Unknown fields are rejected, not ignored.
 */
export function validateDurableExecutionAuthority(value: unknown): asserts value is DurableExecutionAuthorityV1 {
  if (!isRecord(value)) throw new ConfigurationError("execution authority must be an object")
  if (value.format !== DURABLE_EXECUTION_AUTHORITY_FORMAT) throw new ConfigurationError("Execution authority refused: the stored value is not in the authority format, so it cannot be trusted. Fix: re-enqueue the record from a trusted operation so it gets fresh authority.")
  if (value.formatVersion !== DURABLE_EXECUTION_AUTHORITY_FORMAT_VERSION) {
    throw new ConfigurationError(`execution authority format version ${String(value.formatVersion)} is not supported, because this build reads version ${DURABLE_EXECUTION_AUTHORITY_FORMAT_VERSION}. Fix: run the build that wrote it, or re-enqueue the record from a trusted operation.`)
  }
  exactKeys(value, AUTHORITY_KEYS, "execution authority")
  const provenance = value.provenance as DurableAuthorityProvenanceV1
  if (!isRecord(provenance)) throw new ConfigurationError("execution authority provenance must be an object")
  assertDurableAuthorityProvenance(provenance)
  const scope = validateExecutionScope(value.scope)
  if (value.scopeId !== encodeExecutionScopeId(scope)) throw new ConfigurationError("Execution authority refused: its scope identity does not match its scope, so it may have been altered. Fix: re-enqueue the record from a trusted operation so it gets fresh authority.")
  if (!isAuthorityNarrowing(provenance.target.scope, scope)) throw new ConfigurationError("Execution authority refused: its scope would widen or rebind the provenance target, which could raise privileges. Fix: derive the authority for the same target scope as its provenance.")
  assertCausation(value.causation)
  assertBasis(value.basis)
  if (typeof value.issuedAt !== "string" || !isRfc3339UtcInstant(value.issuedAt)) throw new ConfigurationError("execution authority issuedAt must be an RFC 3339 UTC instant")
  assertRevalidation(value.revalidation, value.basis)
  if (!Number.isSafeInteger(value.definitionVersion) || (value.definitionVersion as number) < 1) throw new ConfigurationError("execution authority definitionVersion must be a positive safe integer")
  if (value.definitionVersionRule !== "exact" && value.definitionVersionRule !== "at-least") throw new ConfigurationError("Execution authority refused: its definitionVersionRule is not recognised. Fix: use \"exact\" or a rule the framework documents.")
  const size = bytesOf(canonicalJsonString(value))
  if (size > MAX_DURABLE_EXECUTION_AUTHORITY_BYTES) throw new ConfigurationError(`Execution authority refused: it is ${size} bytes and the maximum is ${MAX_DURABLE_EXECUTION_AUTHORITY_BYTES}. Fix: shorten the identity and delegation data it carries.`)
}

/** The one canonical encoder: validated, canonical JSON (RFC 8785 style), bounded by the registered format limit. */
export function encodeDurableExecutionAuthority(authority: DurableExecutionAuthorityV1): string {
  validateDurableExecutionAuthority(authority)
  return canonicalJsonString(authority)
}

function freezeData<T>(value: T): T { return cloneAndFreezeDefinition(value, true) }

/**
 * Decodes a stored authority (JSON text, or the parsed object a driver returns for a JSON column) and validates it. The result
 * is frozen and recognised by `isDurableExecutionAuthority`, but it is not an issued authority: a store never accepts it on enqueue.
 * Use it for values read from your own authority column, never for caller input.
 */
export function decodeDurableExecutionAuthority(stored: unknown): DurableExecutionAuthorityV1 {
  let candidate: unknown
  if (typeof stored === "string") {
    if (bytesOf(stored) > MAX_DURABLE_EXECUTION_AUTHORITY_BYTES) throw new ConfigurationError(`Execution authority refused: it is larger than ${MAX_DURABLE_EXECUTION_AUTHORITY_BYTES} bytes. Fix: shorten the identity and delegation data it carries.`)
    candidate = decodeCanonicalJson(stored)
  } else {
    // A driver-parsed JSON column: normalise through the canonical encoder so it is plain JSON of bounded size.
    candidate = decodeCanonicalJson(canonicalJsonString(stored))
  }
  validateDurableExecutionAuthority(candidate)
  const frozen = freezeData(candidate)
  decodedAuthorities.add(frozen)
  return frozen
}

/** Decodes a nullable column: null, undefined and the empty string are "no authority" (a row written before this format). */
export function decodeStoredExecutionAuthority(stored: unknown): DurableExecutionAuthorityV1 | null {
  if (stored === null || stored === undefined || stored === "") return null
  return decodeDurableExecutionAuthority(stored)
}

/** Maps a live, frozen request context's grant to the durable provenance shape events carry. */
export function durableProvenanceFromRequest(request: RequestContext): DurableAuthorityProvenanceV1 {
  if (!request || typeof request !== "object" || !Object.isFrozen(request) || !request.authority || !Object.isFrozen(request.authority)) {
    throw new ConfigurationError("Execution authority refused: it can only be captured from a frozen, validated request context, which this value is not. Fix: capture it from the request context the framework passes to the operation.")
  }
  const { authority } = request
  const { grant } = authority
  return {
    format: "framework.authority-provenance",
    formatVersion: 1,
    actor: authority.identity.actor,
    subject: authority.identity.subject,
    source: grant.source,
    target: grant.target,
    grantId: grant.grantId,
    purpose: grant.purpose,
    reason: grant.reason,
    delegationChain: grant.delegationChain,
    policy: grant.policy,
    issuedAt: grant.issuedAt,
    ...(grant.expiresAt !== undefined ? { expiresAt: grant.expiresAt } : {}),
    correlationId: authority.correlationId,
    ...(authority.causationId !== undefined ? { causationId: authority.causationId } : {}),
  }
}

export interface CreateDurableExecutionAuthorityArgs {
  /**
   * The trusted source of the identity: the frozen request context of the running operation (the usual case), or an
   * explicit provenance built by the host for work that has no request (bootstrapped or system work). Never caller input.
   */
  readonly from: { readonly request: RequestContext } | { readonly provenance: DurableAuthorityProvenanceV1 }
  readonly causation: ExecutionAuthorityCausation
  readonly basis: ExecutionAuthorityBasis
  readonly definitionVersion: number
  /** Default `exact`. */
  readonly definitionVersionRule?: ExecutionAuthorityDefinitionVersionRule
  /** Default `{ kind: "none" }`. */
  readonly revalidation?: ExecutionAuthorityRevalidation
  /** The scope the work runs in; defaults to the provenance target scope and may only narrow it. */
  readonly scope?: ExecutionScope
  readonly now?: Date
}

function assertIssuable(authority: DurableExecutionAuthorityV1, now: Date): void {
  const expiresAt = authority.provenance.expiresAt
  // Issuing is a live act: a grant that has expired cannot found new deferred work. (A stored authority later running past the
  // grant's expiry is a different question, answered by its revalidation policy.)
  if (expiresAt !== undefined && Date.parse(expiresAt) <= now.getTime()) throw new ConfigurationError("The originating authority grant has expired, so it cannot issue deferred execution authority. Fix: enqueue the work from a request whose grant is still valid.")
}

/** A recorded fact the worker can recheck. `mutation-predicate` facts constrain writes inside the originating transaction only. */
function isRecheckableFact(fact: DynamicFactEvidence): boolean {
  return fact.revalidation?.kind !== "mutation-predicate"
}

function issue(candidate: DurableExecutionAuthorityV1, now: Date | "inherited"): DurableExecutionAuthorityV1 {
  validateDurableExecutionAuthority(candidate)
  // An authority derived from stored work inherits a grant that was live when its parent was issued. It is not a new
  // act by the grant holder, so the grant's expiry is not re-checked (see deriveDurableExecutionAuthority).
  if (now !== "inherited") {
    assertIssuable(candidate, now)
    // Asking for authorization-facts revalidation when the plan recorded no fact that can be rechecked later would be a
    // check that checks nothing. Refuse it where the developer sees it, at capture.
    if (candidate.revalidation.kind === "revalidate-on-run" && candidate.revalidation.method === "authorization-facts"
      && candidate.basis.kind === "authorization-plan" && !candidate.basis.dynamicFacts.some(isRecheckableFact)) {
      throw new ConfigurationError("authorization-facts revalidation requires a dynamic fact that can be rechecked at run time; the plan recorded none (mutation-predicate facts only constrain the originating transaction)")
    }
  }
  // Re-materialise as plain frozen JSON so later mutation of the caller's inputs cannot change an issued authority.
  const frozen = freezeData(decodeCanonicalJson(canonicalJsonString(candidate)) as DurableExecutionAuthorityV1)
  issuedAuthorities.add(frozen)
  return frozen
}

/** Captures a new authority from a trusted context. The result is the only value stores accept as an authority to persist. */
export function createDurableExecutionAuthority(args: CreateDurableExecutionAuthorityArgs): DurableExecutionAuthorityV1 {
  const now = args.now ?? new Date()
  if (!Number.isFinite(now.getTime())) throw new ConfigurationError("Execution authority refused: its issue time is not a valid instant. Fix: issue the authority with the framework clock.")
  const provenance = "request" in args.from ? durableProvenanceFromRequest(args.from.request) : args.from.provenance
  assertDurableAuthorityProvenance(provenance)
  const scope = validateExecutionScope(args.scope ?? provenance.target.scope)
  return issue({
    format: DURABLE_EXECUTION_AUTHORITY_FORMAT,
    formatVersion: DURABLE_EXECUTION_AUTHORITY_FORMAT_VERSION,
    provenance,
    scope,
    scopeId: encodeExecutionScopeId(scope),
    causation: args.causation,
    basis: args.basis,
    issuedAt: now.toISOString(),
    revalidation: args.revalidation ?? { kind: "none" },
    definitionVersion: args.definitionVersion,
    definitionVersionRule: args.definitionVersionRule ?? "exact",
  }, now)
}

export interface DeriveDurableExecutionAuthorityArgs {
  readonly causation: ExecutionAuthorityCausation
  readonly definitionVersion: number
  readonly definitionVersionRule?: ExecutionAuthorityDefinitionVersionRule
  readonly revalidation?: ExecutionAuthorityRevalidation
  readonly now?: Date
}

/**
 * Authority for work that stored work spawns (a schedule's occurrence job, a job's follow-up job): the same identity, scope,
 * provenance and basis, a new causation and definition version.
 *
 * Authority never widens. The scope is the parent's; a parent that must be revalidated on run cannot spawn work that
 * skips or changes that revalidation; and an `exact` definition-version rule cannot be relaxed to `at-least`. A parent
 * without revalidation may gain it.
 *
 * The parent's grant is not required to be live. The parent was issued while it was, and a stored authority is a
 * historical fact: a schedule keeps materializing its occurrences after the grant that created it expires. Whether the
 * work may still run is answered at run time by the revalidation policy, which every derived authority inherits.
 */
export function deriveDurableExecutionAuthority(parent: DurableExecutionAuthorityV1, args: DeriveDurableExecutionAuthorityArgs): DurableExecutionAuthorityV1 {
  validateDurableExecutionAuthority(parent)
  const now = args.now ?? new Date()
  if (!Number.isFinite(now.getTime())) throw new ConfigurationError("Execution authority refused: its issue time is not a valid instant. Fix: issue the authority with the framework clock.")
  if (parent.revalidation.kind === "revalidate-on-run" && args.revalidation !== undefined
    && (args.revalidation.kind !== "revalidate-on-run" || args.revalidation.method !== parent.revalidation.method)) {
    throw new ConfigurationError("A derived execution authority cannot drop or change its parent's revalidation, because that would weaken it. Fix: derive it with the same revalidation policy, or a stricter one.")
  }
  if (parent.definitionVersionRule === "exact" && args.definitionVersionRule === "at-least") {
    throw new ConfigurationError("A derived execution authority cannot relax its parent's exact definition version rule, because that would widen what may run it. Fix: derive it with the same exact rule.")
  }
  return issue({
    format: DURABLE_EXECUTION_AUTHORITY_FORMAT,
    formatVersion: DURABLE_EXECUTION_AUTHORITY_FORMAT_VERSION,
    provenance: parent.provenance,
    scope: parent.scope,
    scopeId: parent.scopeId,
    causation: args.causation,
    basis: parent.basis,
    issuedAt: now.toISOString(),
    revalidation: args.revalidation ?? parent.revalidation,
    definitionVersion: args.definitionVersion,
    definitionVersionRule: args.definitionVersionRule ?? parent.definitionVersionRule,
  }, "inherited")
}

/** Builds the basis recorded for a mutation that an authorization plan allowed. */
export function executionAuthorityBasisFromPlan(plan: AuthorizedExecutionPlan | undefined): ExecutionAuthorityBasis {
  if (!plan) return { kind: "grant" }
  return {
    kind: "authorization-plan",
    action: plan.action,
    policy: { key: plan.policy.key, version: plan.policy.version, digest: plan.policy.digest },
    dynamicFacts: plan.dynamicFacts.map((fact) => ({
      factKey: fact.factKey,
      version: fact.version,
      observedAt: fact.observedAt,
      ...(fact.revalidation !== undefined ? { revalidation: { ...fact.revalidation } } : {}),
    })),
  }
}

/* -------------------------------------------------------------------------- */
/* Worker side: the run context comes only from stored authority.             */
/* -------------------------------------------------------------------------- */

export type DurableExecutionAuthorityErrorCode =
  | "AUTHORITY_MISSING"
  | "AUTHORITY_INVALID"
  | "AUTHORITY_SCOPE_MISMATCH"
  | "AUTHORITY_DEFINITION_VERSION_MISMATCH"
  | "AUTHORITY_REVALIDATION_DENIED"
  | "AUTHORITY_REVALIDATION_UNAVAILABLE"
  | "AUTHORITY_REVALIDATOR_MISSING"

/**
 * A deferred-work authority failure. The work never runs under it. Every code is permanent (the work is dead-lettered or
 * failed, never retried into a different identity) except `AUTHORITY_REVALIDATION_UNAVAILABLE`: the revalidation could
 * not be carried out (a retryable infrastructure error, or it did not answer in time), so nothing is known about the
 * authority and the work is retried within its retry policy.
 */
export class DurableExecutionAuthorityError extends Error {
  /** How the dispatchers classify it. */
  readonly kind: "permanent" | "retryable"
  constructor(readonly code: DurableExecutionAuthorityErrorCode, message: string, options?: ErrorOptions) {
    super(`${code}: ${message}`, options)
    this.name = "DurableExecutionAuthorityError"
    this.kind = code === "AUTHORITY_REVALIDATION_UNAVAILABLE" ? "retryable" : "permanent"
  }
}

/** The authority a worker runs one record under. */
export interface ExecutionAuthorityContext {
  /** Always `stored`: the run context is derived from the record's own authority and from nothing else. */
  readonly source: "stored"
  readonly identity: ExecutionIdentity
  readonly scope: ExecutionScope
  readonly scopeId: ExecutionScopeId
  /** The stored authority the context was derived from. */
  readonly authority: DurableExecutionAuthorityV1
}

export interface ResolveRunAuthorityArgs {
  /** The authority column of the record: a decoded authority, or null/undefined for a record that has none. */
  readonly stored: DurableExecutionAuthorityV1 | null | undefined
  /** The execution scope of the record itself. The authority must match it exactly. */
  readonly recordScope: ExecutionScope
  /**
   * The definition version recorded on a record whose version never changes (a job). It must equal the version the authority was
   * issued for. Omit it for a record whose version moves with upcasts (a workflow instance): only the run version is checked.
   */
  readonly recordDefinitionVersion?: number
  /** The version of the definition that will run (after any upcast). */
  readonly runDefinitionVersion: number
}

/**
 * Derives the run context from stored authority only. Fails closed (`DurableExecutionAuthorityError`) when the record has no
 * authority, when the authority is not a decoded one, when its scope differs from the
 * record's, or when the definition version rule is not met. It never reads an ambient identity.
 */
export function resolveRunAuthority(args: ResolveRunAuthorityArgs): ExecutionAuthorityContext {
  const recordScope = validateExecutionScope(args.recordScope)
  const recordScopeId = encodeExecutionScopeId(recordScope)
  const stored = args.stored
  if (stored === null || stored === undefined) {
    throw new DurableExecutionAuthorityError("AUTHORITY_MISSING", "the record has no stored execution authority (written before 0.4.3 or enqueued without one); it is never run. Fix: backfill its authority column, or re-enqueue it from a trusted operation")
  }
  // A stored authority is read from the record's own column, so it is validated structurally (a store or a snapshot may have
  // copied it, which would lose a decode-time brand) rather than trusted by identity.
  try { validateDurableExecutionAuthority(stored) } catch (error) {
    throw new DurableExecutionAuthorityError("AUTHORITY_INVALID", `the stored execution authority is invalid (${(error instanceof Error ? error.message : String(error)).replace(/\.?\s*Fix: [^]*$/, "")}), so the record is never run. Fix: re-enqueue the record from a trusted operation so it gets fresh authority`, { cause: error })
  }
  if (stored.scopeId !== recordScopeId || !executionScopesEqual(stored.scope, recordScope)) {
    throw new DurableExecutionAuthorityError("AUTHORITY_SCOPE_MISMATCH", "the stored execution authority belongs to a different scope than the record, so it is never run. Fix: re-enqueue the record from an operation in the record's own scope")
  }
  if (args.recordDefinitionVersion !== undefined && stored.definitionVersion !== args.recordDefinitionVersion) {
    throw new DurableExecutionAuthorityError("AUTHORITY_DEFINITION_VERSION_MISMATCH", `the authority was issued for definition version ${stored.definitionVersion}, but the record is version ${args.recordDefinitionVersion}, so it is never run. Fix: re-enqueue the record under the current definition version`)
  }
  const allowed = stored.definitionVersionRule === "exact" ? args.runDefinitionVersion === stored.definitionVersion : args.runDefinitionVersion >= stored.definitionVersion
  if (!allowed) {
    throw new DurableExecutionAuthorityError("AUTHORITY_DEFINITION_VERSION_MISMATCH", `the authority was issued for definition version ${stored.definitionVersion} (${stored.definitionVersionRule}); definition version ${args.runDefinitionVersion} may not run it, so the record is never run. Fix: register a definition version the authority allows, or re-enqueue the record`)
  }
  return Object.freeze({
    source: "stored" as const,
    identity: Object.freeze({ actor: stored.provenance.actor, subject: stored.provenance.subject }),
    scope: stored.scope,
    scopeId: stored.scopeId,
    authority: stored,
  })
}

/** What a revalidation is about. */
export interface ExecutionAuthorityWork {
  readonly kind: "job" | "workflow" | "schedule"
  readonly id: string
  readonly type: string
  readonly version: number
}

/** Host port that rechecks stored authority before deferred work runs. */
export interface ExecutionAuthorityRevalidator {
  /**
   * Rechecks the API key of work a key enqueued: false when the key is revoked, expired or gone, its service account is not
   * active, or it no longer holds the recorded restriction. Required for such work whatever its revalidation policy says; a
   * revalidator without it cannot run it (`createMachineIdentity(...).authorityRevalidator()` provides it).
   */
  verifyApiKey?(args: { readonly authority: DurableExecutionAuthorityV1; readonly restriction: PrincipalRestriction; readonly signal?: AbortSignal }): Promise<boolean>
  /**
   * True when the authority still holds. False denies, and the work fails closed for good. A throw also fails closed:
   * permanently, unless the error is a retryable framework error (`FrameworkCoreError.retryable`, such as a
   * `RetryablePersistenceError` or `UnavailableError`), which means "could not check" and has the work retried.
   */
  revalidate(args: { readonly authority: DurableExecutionAuthorityV1; readonly method: ExecutionAuthorityRevalidationMethod; readonly work: ExecutionAuthorityWork; readonly signal?: AbortSignal }): Promise<boolean>
}

/** Whether running under this context calls the revalidator at all (a stored authority with `revalidate-on-run`). */
export function requiresExecutionAuthorityRevalidation(context: ExecutionAuthorityContext): boolean {
  return context.authority.revalidation.kind !== "none" || keyRestrictionOf(context.authority) !== undefined
}

function keyRestrictionOf(authority: DurableExecutionAuthorityV1): PrincipalRestriction | undefined {
  return principalRestriction(authority.provenance.actor) ?? principalRestriction(authority.provenance.subject)
}

/**
 * Applies the authority's revalidation policy. `none` returns; `revalidate-on-run` calls the revalidator and denies (throws a
 * permanent `DurableExecutionAuthorityError`) on a false answer, a thrown error, or a missing revalidator. The one
 * exception is a revalidator that could not answer: a retryable framework error, or an aborted `signal`, throws the
 * retryable `AUTHORITY_REVALIDATION_UNAVAILABLE`. The handler runs in neither case.
 */
export async function revalidateStoredExecutionAuthority(context: ExecutionAuthorityContext, work: ExecutionAuthorityWork, revalidator: ExecutionAuthorityRevalidator | undefined, signal?: AbortSignal): Promise<void> {
  const authority = context.authority
  const restriction = keyRestrictionOf(authority)
  if (restriction !== undefined) {
    if (!revalidator?.verifyApiKey) throw new DurableExecutionAuthorityError("AUTHORITY_REVALIDATOR_MISSING", "an API key enqueued this work, but no revalidator that checks API keys is configured, so the work cannot start. Fix: set authorityRevalidator to createMachineIdentity(...).authorityRevalidator()")
    await answer("api-key", () => revalidator.verifyApiKey!({ authority, restriction, ...(signal ? { signal } : {}) }), signal)
  }
  // Only after every check: the host may then answer a request boundary with these two objects, and with no copy of them.
  const admit = (): void => {
    if (restriction === undefined) return
    for (const principal of [authority.provenance.actor, authority.provenance.subject]) markIssuedApiKeyPrincipal(principal)
  }
  if (authority.revalidation.kind === "none") return admit()
  const method = authority.revalidation.method
  if (!revalidator) throw new DurableExecutionAuthorityError("AUTHORITY_REVALIDATOR_MISSING", `the authority requires ${method} revalidation but no authorityRevalidator is configured, so the work cannot start. Fix: configure an authorityRevalidator for this runtime`)
  await answer(method, () => revalidator.revalidate({ authority, method, work, ...(signal ? { signal } : {}) }), signal)
  admit()
}

/** One revalidation call: anything but `true` denies; only "could not check" is retryable. */
async function answer(method: string, call: () => Promise<boolean>, signal: AbortSignal | undefined): Promise<void> {
  let allowed: boolean
  try {
    allowed = await call()
  } catch (error) {
    const unavailable = signal?.aborted === true || (error instanceof FrameworkCoreError && error.retryable === true)
    throw new DurableExecutionAuthorityError(unavailable ? "AUTHORITY_REVALIDATION_UNAVAILABLE" : "AUTHORITY_REVALIDATION_DENIED", `revalidation (${method}) failed: ${error instanceof Error ? error.message : String(error)}. Fix: check that the authorityRevalidator can reach its source and answers for this authority`, { cause: error })
  }
  if (allowed !== true) throw new DurableExecutionAuthorityError("AUTHORITY_REVALIDATION_DENIED", `revalidation (${method}) denied the authority, so the work is not run. Fix: restore the access that the authority needs, or enqueue the work again under current authority`)
}

/**
 * The revalidator for `authorization-facts`: it replays the plan's recorded dynamic facts through the existing
 * `AuthorizationFactRevalidator` (the same one that rechecks them at mutation commit), so there is no second authorization
 * path. `mutation-predicate` facts constrain writes inside the originating transaction and cannot be rechecked here; they are
 * skipped, and an authority with no other fact is denied, since nothing was rechecked. The `authorizer` and `identity-active` methods are answered by `hostRevalidator`, or denied when it is absent.
 */
export function createFactBackedAuthorityRevalidator(args: {
  readonly facts: AuthorizationFactRevalidator
  readonly persistence: PersistenceProvider
  readonly hostRevalidator?: ExecutionAuthorityRevalidator
}): ExecutionAuthorityRevalidator {
  return {
    async revalidate(request) {
      if (request.method !== "authorization-facts") {
        return args.hostRevalidator ? args.hostRevalidator.revalidate(request) : false
      }
      const { authority } = request
      if (authority.basis.kind !== "authorization-plan") return false
      const basis = authority.basis
      const plan = createAuthorizedExecutionPlan({
        identity: { actor: authority.provenance.actor, subject: authority.provenance.subject },
        scope: authority.scope,
        action: basis.action,
        operationKind: "mutation",
        readableFields: new Set(),
        writableFields: new Set(),
        obligations: [],
        dynamicFacts: basis.dynamicFacts,
        policy: basis.policy,
      })
      const operationId = authority.causation.kind === "operation" ? authority.causation.operationId : `${request.work.kind}:${request.work.id}`
      let checked = 0
      for (const fact of plan.dynamicFacts) {
        if (!isRecheckableFact(fact)) continue
        const valid = await args.facts.revalidate({ fact, plan, persistence: args.persistence, operationId, signal: request.signal ?? new AbortController().signal })
        if (valid !== true) return false
        checked++
      }
      // "The authority still holds" must rest on at least one fact that was actually rechecked. With none there is
      // nothing to vouch for it, and the answer is no.
      return checked > 0
    },
  }
}
