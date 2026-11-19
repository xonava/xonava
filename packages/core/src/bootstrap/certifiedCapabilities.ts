import { ConfigurationError } from "../domain/errors.js"
import { cloneAndFreezeDefinition } from "../kernel/definitionIntegrity.js"
import { compileInvariantManifest, type AnyOperationRunner, type InvariantManifestEntry } from "../operation/invariantManifest.js"
import { canonicalSha256Hex } from "../serialization/canonicalJson.js"
import { GUARANTEE_CERTIFICATION_SCHEMA, GUARANTEE_CERTIFICATION_SCHEMA_VERSION, GUARANTEE_IDS, type GuaranteeId } from "../spec/guarantees.js"
import type { CompiledFrameworkPlan, GuaranteeCertificationV1 } from "./compiledPlan.js"
import type { FrameworkStartupCheck } from "./readiness.js"

/**
 * Certified capabilities (0.4.4).
 *
 * An operation that relies on a guarantee (a transaction, an outbox, tenant predicates, ...) must run on an adapter
 * that PROVED that guarantee. Proof is a certificate set: one JSON document per adapter build, produced by the
 * conformance suites. The trust root is the digest the deployer pins; the set carries no trusted digest of its own.
 */

export const GUARANTEE_CERTIFICATE_SET_SCHEMA = "framework.guarantee-certificate-set" as const
export const GUARANTEE_CERTIFICATE_SET_SCHEMA_VERSION = 1 as const

/** Readiness key satisfied only by the startup check of {@link createCertifiedOperationsStartupCheck}. Reserved: definitions cannot declare it. */
export const CERTIFIED_OPERATIONS_CHECK_KEY = "framework-certified-operations"

export interface GuaranteeCertificateSetV1 {
  readonly schema: typeof GUARANTEE_CERTIFICATE_SET_SCHEMA
  readonly schemaVersion: typeof GUARANTEE_CERTIFICATE_SET_SCHEMA_VERSION
  readonly adapter: { readonly packageName: string; readonly packageVersion: string; readonly adapterBuildId: string }
  readonly frameworkVersion: string
  readonly frameworkSourceRevision: string
  readonly certifications: readonly GuaranteeCertificationV1[]
}

declare const verifiedCertificateSetBrand: unique symbol
/** A certificate set that {@link verifyCertificateSet} accepted. A copy, a JSON round trip or a cast is not one. */
export type VerifiedCertificateSet = GuaranteeCertificateSetV1 & { readonly [verifiedCertificateSetBrand]: true }

const verifiedSets = new WeakSet<object>()

/** True only for the object `verifyCertificateSet` returned. */
export function isVerifiedCertificateSet(value: unknown): value is VerifiedCertificateSet {
  return typeof value === "object" && value !== null && verifiedSets.has(value)
}

const HEX_256 = /^[a-f0-9]{64}$/
function fail(message: string): never { throw new ConfigurationError(message) }
function nonEmpty(value: unknown, name: string): asserts value is string { if (typeof value !== "string" || value.trim() === "") fail(`${name} must be a non-empty string`) }

/**
 * The one checker of a single guarantee certification. Used by `compileFramework` (`options.certifications`, bound to the
 * compile options) and by {@link verifyCertificateSet} (bound to the set's framework version and revision). It does not
 * compare evidence with the application revision: the caller says which framework build the evidence must bind to.
 * Returns the index key `<package>:<buildId>:<guarantee>`.
 */
export function assertGuaranteeCertification(cert: GuaranteeCertificationV1, binding: { readonly frameworkVersion: string; readonly sourceRevision: string }): string {
  if (cert.schema !== GUARANTEE_CERTIFICATION_SCHEMA || cert.schemaVersion !== GUARANTEE_CERTIFICATION_SCHEMA_VERSION) fail("invalid guarantee certification schema")
  if (!GUARANTEE_IDS.includes(cert.guarantee)) fail(`invalid guarantee ${String(cert.guarantee)}`)
  nonEmpty(cert.adapter?.packageName, "adapter.packageName"); nonEmpty(cert.adapter?.packageVersion, "adapter.packageVersion"); nonEmpty(cert.adapter?.adapterBuildId, "adapter.adapterBuildId")
  if (!(["proven", "unsupported", "experimental"] as const).includes(cert.status)) fail(`invalid guarantee status ${String(cert.status)}`)
  if (cert.status === "proven") {
    const evidence = cert.evidence
    if (!evidence) fail(`proven certification ${cert.guarantee} has no evidence`)
    if (!Number.isSafeInteger(evidence.suiteVersion) || evidence.suiteVersion < 1 || typeof evidence.artifactSha256 !== "string" || !HEX_256.test(evidence.artifactSha256)) fail(`invalid evidence for ${cert.guarantee}`)
    nonEmpty(evidence.suiteId, "evidence.suiteId"); nonEmpty(evidence.artifactPath, "evidence.artifactPath")
    if (evidence.sourceRevision !== binding.sourceRevision || evidence.frameworkVersion !== binding.frameworkVersion) fail(`stale evidence for ${cert.guarantee}`)
    if (!Number.isFinite(Date.parse(evidence.executedAt))) fail(`invalid evidence timestamp for ${cert.guarantee}`)
    if (cert.migration.state === "required-not-applied") fail(`required migration not applied for ${cert.guarantee}`)
  }
  return `${cert.adapter.packageName}:${cert.adapter.adapterBuildId}:${cert.guarantee}`
}

export interface VerifyCertificateSetOptions {
  /** The deployer's pinned `canonicalSha256Hex(set)`. The only trust root. */
  readonly pinnedSha256: string
  readonly expectedAdapter: { readonly packageName: string; readonly adapterBuildId: string }
  /** The running framework version; the set must have been produced for exactly this version. */
  readonly frameworkVersion: string
}

/**
 * Verifies a certificate set against a pinned digest and returns a deep-frozen, branded copy.
 * Errors are `ConfigurationError`s that name the adapter package and the failed check, never document values.
 */
export function verifyCertificateSet(set: unknown, options: VerifyCertificateSetOptions): VerifiedCertificateSet {
  const pkg = options?.expectedAdapter?.packageName
  nonEmpty(pkg, "expectedAdapter.packageName"); nonEmpty(options.expectedAdapter.adapterBuildId, "expectedAdapter.adapterBuildId"); nonEmpty(options.frameworkVersion, "frameworkVersion")
  const bad = (what: string): never => fail(`certificate set for ${pkg}: ${what}`)
  if (typeof options.pinnedSha256 !== "string" || !HEX_256.test(options.pinnedSha256)) bad("pinned digest is not a sha256 hex string")
  let digest: string
  try { digest = canonicalSha256Hex(set) } catch { return bad("certificate digest mismatch") }
  if (digest !== options.pinnedSha256) bad("certificate digest mismatch")
  const doc = set as GuaranteeCertificateSetV1
  if (doc.schema !== GUARANTEE_CERTIFICATE_SET_SCHEMA || doc.schemaVersion !== GUARANTEE_CERTIFICATE_SET_SCHEMA_VERSION) bad("invalid schema")
  const adapter = doc.adapter
  if (typeof adapter !== "object" || adapter === null) bad("adapter missing")
  for (const field of ["packageName", "packageVersion", "adapterBuildId"] as const) if (typeof adapter[field] !== "string" || adapter[field].trim() === "") bad(`adapter.${field} must be a non-empty string`)
  if (adapter.packageName !== pkg) bad("adapter package mismatch")
  if (adapter.adapterBuildId !== options.expectedAdapter.adapterBuildId) bad("adapter build id mismatch")
  if (doc.frameworkVersion !== options.frameworkVersion) bad("framework version mismatch")
  if (typeof doc.frameworkSourceRevision !== "string" || doc.frameworkSourceRevision.trim() === "") bad("frameworkSourceRevision must be a non-empty string")
  if (!Array.isArray(doc.certifications)) bad("certifications must be an array")
  const seen = new Set<string>()
  for (const cert of doc.certifications) {
    if (typeof cert !== "object" || cert === null) bad("certification must be an object")
    const certAdapter = cert.adapter
    if (certAdapter?.packageName !== adapter.packageName || certAdapter.packageVersion !== adapter.packageVersion || certAdapter.adapterBuildId !== adapter.adapterBuildId) bad("certification adapter differs from the set adapter")
    let key: string
    try { key = assertGuaranteeCertification(cert, { frameworkVersion: doc.frameworkVersion, sourceRevision: doc.frameworkSourceRevision }) } catch (error) { return bad(error instanceof Error ? error.message : "invalid certification") }
    if (seen.has(key)) bad(`duplicate certification ${cert.guarantee}`)
    seen.add(key)
  }
  const frozen = cloneAndFreezeDefinition(doc, true)
  verifiedSets.add(frozen)
  return frozen as VerifiedCertificateSet
}

/** True when the verified set proves `guarantee`. Experimental and unsupported entries never satisfy a requirement. */
export function certificateSetProves(set: VerifiedCertificateSet, guarantee: GuaranteeId): boolean {
  if (!isVerifiedCertificateSet(set)) fail("certificate set is not verified")
  return set.certifications.some(cert => cert.guarantee === guarantee && cert.status === "proven")
}

/**
 * A requirement is satisfied by any one of its guarantees (`anyOf`). Almost always one; an operation whose atomic-batch
 * fallback is declared accepts either transaction guarantee.
 */
export interface GuaranteeRequirement { readonly anyOf: readonly GuaranteeId[] }

/**
 * The table from invariant-manifest facts to required guarantees. One row per rule; `derive` reads one manifest entry
 * and returns the guarantee alternatives it needs. Exported so docs and tests show the exact mapping.
 *
 * | Manifest fact                                                              | Required guarantee                              |
 * | -------------------------------------------------------------------------- | ----------------------------------------------- |
 * | atomicity `required`, a retry policy, or execution `transaction`/`retryable-transaction` | `transaction.interactive` (or `transaction.atomicBatch` when an atomic-batch fallback is declared) |
 * | atomicity `atomic-batch`                                                   | `transaction.atomicBatch`                       |
 * | audit enabled with `auditGuarantee: "atomic"`                              | `audit.atomic`                                  |
 * | audit enabled with `auditGuarantee: "durable"`                             | `audit.durableEventual`                         |
 * | `outbox.required`                                                          | `outbox.atomic`                                 |
 * | route idempotency applicable and `required`                                | `idempotency.atomicCommitReceipt`               |
 * | tenant-scoped entry point and a `write` resource                           | `persistence.conditionalAuthorizedMutation`     |
 *
 * Not derived: `persistence.conditionalVersionedMutation`. Versioned entities (`versionField`) are not part of the
 * compiled plan or the manifest, and optimistic concurrency is enforced per write call, so no operation fact says it.
 */
export const GUARANTEE_DERIVATION_RULES: readonly { readonly id: string; readonly derive: (entry: InvariantManifestEntry) => readonly GuaranteeRequirement[] }[] = Object.freeze([
  { id: "transaction.interactive", derive: (entry: InvariantManifestEntry): readonly GuaranteeRequirement[] => {
    const t = entry.operation.transaction
    if (t.atomicity === "required" || t.retry !== null || t.execution !== "none") {
      return [{ anyOf: t.atomicBatchFallback ? ["transaction.interactive", "transaction.atomicBatch"] : ["transaction.interactive"] }]
    }
    return []
  } },
  { id: "transaction.atomicBatch", derive: (entry: InvariantManifestEntry): readonly GuaranteeRequirement[] => entry.operation.transaction.atomicity === "atomic-batch" ? [{ anyOf: ["transaction.atomicBatch"] }] : [] },
  { id: "audit.atomic", derive: (entry: InvariantManifestEntry): readonly GuaranteeRequirement[] => entry.operation.audit.enabled && entry.operation.audit.auditGuarantee === "atomic" ? [{ anyOf: ["audit.atomic"] }] : [] },
  { id: "audit.durableEventual", derive: (entry: InvariantManifestEntry): readonly GuaranteeRequirement[] => entry.operation.audit.enabled && entry.operation.audit.auditGuarantee === "durable" ? [{ anyOf: ["audit.durableEventual"] }] : [] },
  { id: "outbox.atomic", derive: (entry: InvariantManifestEntry): readonly GuaranteeRequirement[] => entry.operation.effects.outboxRequired ? [{ anyOf: ["outbox.atomic"] }] : [] },
  { id: "idempotency.atomicCommitReceipt", derive: (entry: InvariantManifestEntry): readonly GuaranteeRequirement[] => entry.entryPoint.boundByRoute && entry.entryPoint.idempotency.applicable && entry.entryPoint.idempotency.requirement === "required" ? [{ anyOf: ["idempotency.atomicCommitReceipt"] }] : [] },
  { id: "persistence.conditionalAuthorizedMutation", derive: (entry: InvariantManifestEntry): readonly GuaranteeRequirement[] => {
    if (!entry.entryPoint.boundByRoute) return []
    const scope = entry.entryPoint.scope
    const tenant = scope.kind === "fixed" ? scope.scopeKind === "tenant" : scope.allowedTargetKinds.includes("tenant")
    const writes = entry.operation.dataAccess?.resources.some(resource => resource.access === "write") === true
    return tenant && writes ? [{ anyOf: ["persistence.conditionalAuthorizedMutation"] }] : []
  } },
])

/** Guarantee requirements per operation key, derived from the invariant manifest (not from the definitions). */
export function deriveGuaranteeRequirements(plan: CompiledFrameworkPlan, operations: readonly AnyOperationRunner[]): ReadonlyMap<string, { readonly datasourceKey: string | null; readonly requirements: readonly GuaranteeRequirement[] }> {
  const manifest = compileInvariantManifest({ plan, operations })
  const byOperation = new Map<string, { datasourceKey: string | null; requirements: Map<string, GuaranteeRequirement> }>()
  for (const entry of manifest.entries) {
    let slot = byOperation.get(entry.operationKey)
    if (!slot) { slot = { datasourceKey: entry.operation.dataAccess?.datasourceKey ?? null, requirements: new Map() }; byOperation.set(entry.operationKey, slot) }
    for (const rule of GUARANTEE_DERIVATION_RULES) for (const requirement of rule.derive(entry)) slot.requirements.set([...requirement.anyOf].sort().join("|"), requirement)
  }
  return new Map([...byOperation].map(([key, slot]) => [key, { datasourceKey: slot.datasourceKey, requirements: [...slot.requirements.values()] }] as const))
}

export interface AssertCertifiedOperationsInput {
  readonly plan: CompiledFrameworkPlan
  readonly operations: readonly AnyOperationRunner[]
  readonly certificateSets: readonly VerifiedCertificateSet[]
}

/**
 * Startup gate. Every operation whose manifest implies guarantees must be bound (`dataAccess.datasourceKey`) to a plan datasource
 * whose adapter has a VERIFIED certificate set proving each of them. Throws one `ConfigurationError` listing
 * `operationKey: missing proven <guarantee> on <adapter package>`; messages carry keys only, never values.
 */
export function assertCertifiedOperations(input: AssertCertifiedOperationsInput): void {
  if (!Array.isArray(input.certificateSets)) fail("certificateSets must be an array of verified certificate sets")
  for (const set of input.certificateSets) if (!isVerifiedCertificateSet(set)) fail("certificate set is not verified; pass the result of verifyCertificateSet")
  const problems: string[] = []
  const derived = deriveGuaranteeRequirements(input.plan, input.operations)
  for (const [operationKey, { datasourceKey, requirements }] of [...derived].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (requirements.length === 0) continue
    if (datasourceKey === null) { problems.push(`${operationKey}: requires ${requirements.map(r => r.anyOf.join(" or ")).join(", ")} but declares no datasource, so it cannot be certified`); continue }
    const datasource = input.plan.datasources.get(datasourceKey)
    if (!datasource) { problems.push(`${operationKey}: datasource is not in the compiled plan`); continue }
    const sets = input.certificateSets.filter(set => set.adapter.packageName === datasource.adapter && (datasource.adapterBuildId === undefined || set.adapter.adapterBuildId === datasource.adapterBuildId))
    for (const requirement of requirements) {
      if (!sets.some(set => requirement.anyOf.some(guarantee => certificateSetProves(set, guarantee)))) problems.push(`${operationKey}: missing proven ${requirement.anyOf.join(" or ")} on ${datasource.adapter}`)
    }
  }
  if (problems.length > 0) fail(`operations are not certified (${problems.length}):\n${problems.map(p => `- ${p}`).join("\n")}`)
}

/**
 * A startup check for `FrameworkRuntimeRegistry.readyAfterStartupChecks`. A plan compiled with `production: true` requires
 * {@link CERTIFIED_OPERATIONS_CHECK_KEY}, and only a passed check from here satisfies it.
 */
export function createCertifiedOperationsStartupCheck(input: AssertCertifiedOperationsInput): FrameworkStartupCheck {
  return { key: CERTIFIED_OPERATIONS_CHECK_KEY, check: async () => assertCertifiedOperations(input) }
}
