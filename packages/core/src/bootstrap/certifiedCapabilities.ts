import { ConfigurationError } from "../domain/errors.js"
import { cloneAndFreezeDefinition } from "../kernel/definitionIntegrity.js"
import { compileInvariantManifest, type AnyOperationRunner, type InvariantManifestEntry } from "../operation/invariantManifest.js"
import { canonicalSha256Hex } from "../serialization/canonicalJson.js"
import { GUARANTEE_CERTIFICATION_SCHEMA, GUARANTEE_CERTIFICATION_SCHEMA_VERSION, GUARANTEE_IDS, type GuaranteeId } from "../spec/guarantees.js"

/** The guarantee vocabulary, exported so that release tooling and conformance suites share one list with the verifier. */
export { GUARANTEE_IDS, V1_REQUIRED_GUARANTEES, type GuaranteeId, type V1AdapterKey } from "../spec/guarantees.js"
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
 * The one checker of a single guarantee certification. Used by {@link verifyCertificateSet}, bound to the set's framework
 * version and revision. It does not compare evidence with the application revision: the caller says which framework build the
 * evidence must bind to.
 * Returns the index key `<package>:<buildId>:<guarantee>`.
 */
export function assertGuaranteeCertification(cert: GuaranteeCertificationV1, binding: { readonly frameworkVersion: string; readonly sourceRevision: string }): string {
  if (cert.schema !== GUARANTEE_CERTIFICATION_SCHEMA || cert.schemaVersion !== GUARANTEE_CERTIFICATION_SCHEMA_VERSION) fail("invalid guarantee certification schema, so the certification is not a version this framework reads. Fix: regenerate the certification with this framework version's certification tooling.")
  if (!GUARANTEE_IDS.includes(cert.guarantee)) fail(`invalid guarantee ${String(cert.guarantee)}, which names no guarantee the framework defines. Fix: certify only guarantees listed in GUARANTEE_IDS.`)
  nonEmpty(cert.adapter?.packageName, "adapter.packageName"); nonEmpty(cert.adapter?.packageVersion, "adapter.packageVersion"); nonEmpty(cert.adapter?.adapterBuildId, "adapter.adapterBuildId")
  if (!(["proven", "unsupported", "experimental"] as const).includes(cert.status)) fail(`invalid guarantee status ${String(cert.status)}: it must be proven, unsupported or experimental. Fix: set the certification status to one of those.`)
  if (cert.status === "proven") {
    const evidence = cert.evidence
    if (!evidence) fail(`proven certification ${cert.guarantee} has no evidence, so nothing backs the claim. Fix: attach the conformance evidence of the run, or set the status to unsupported or experimental.`)
    if (!Number.isSafeInteger(evidence.suiteVersion) || evidence.suiteVersion < 1 || typeof evidence.artifactSha256 !== "string" || !HEX_256.test(evidence.artifactSha256)) fail(`invalid evidence for ${cert.guarantee}: suiteVersion must be a positive integer and artifactSha256 a sha256 hex digest. Fix: regenerate the evidence with the conformance runner.`)
    nonEmpty(evidence.suiteId, "evidence.suiteId"); nonEmpty(evidence.artifactPath, "evidence.artifactPath")
    if (evidence.sourceRevision !== binding.sourceRevision || evidence.frameworkVersion !== binding.frameworkVersion) fail(`stale evidence for ${cert.guarantee}, because it was produced for another framework version or source revision. Fix: rerun the conformance suite against this framework build and regenerate the certification.`)
    if (!Number.isFinite(Date.parse(evidence.executedAt))) fail(`invalid evidence timestamp for ${cert.guarantee}: executedAt is not a parseable date. Fix: regenerate the evidence with the conformance runner.`)
    if (cert.migration.state === "required-not-applied") fail(`required migration not applied for ${cert.guarantee}, so the proven guarantee does not hold on this schema. Fix: apply the adapter's required migration, then regenerate the certification.`)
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
  const bad = (what: string): never => fail(`certificate set for ${pkg}: ${what}. Fix: pass the certificate set generated for this adapter build and framework version, and the exact sha256 of it as pinnedSha256.`)
  if (typeof options.pinnedSha256 !== "string" || !HEX_256.test(options.pinnedSha256)) bad("pinned digest is not a sha256 hex string")
  // Snapshot first, then digest, check and brand that one snapshot: a getter, a Proxy or a mutable caller object cannot show the
  // digest one document and the checks another. The data-only clone refuses accessors and non-plain prototypes.
  let doc: GuaranteeCertificateSetV1
  let digest: string
  try {
    doc = cloneAndFreezeDefinition(set, true) as GuaranteeCertificateSetV1
    digest = canonicalSha256Hex(doc)
  } catch { return bad("certificate digest mismatch") }
  if (digest !== options.pinnedSha256) bad("certificate digest mismatch")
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
    try { key = assertGuaranteeCertification(cert, { frameworkVersion: doc.frameworkVersion, sourceRevision: doc.frameworkSourceRevision }) } catch (error) { return bad((error instanceof Error ? error.message : "invalid certification").replace(/\.?\s*Fix: [^]*$/, "")) }
    if (seen.has(key)) bad(`duplicate certification ${cert.guarantee}`)
    seen.add(key)
  }
  verifiedSets.add(doc)
  return doc as VerifiedCertificateSet
}

/** True when the verified set proves `guarantee`. Experimental and unsupported entries never satisfy a requirement. */
export function certificateSetProves(set: VerifiedCertificateSet, guarantee: GuaranteeId): boolean {
  if (!isVerifiedCertificateSet(set)) fail("certificate set is not verified, so its certifications cannot be trusted. Fix: pass the result of verifyCertificateSet.")
  return set.certifications.some(cert => cert.guarantee === guarantee && cert.status === "proven")
}

/**
 * A requirement is satisfied by any one of its guarantees (`anyOf`). Almost always one; an operation whose atomic-batch
 * fallback is declared accepts either transaction guarantee. `datasourceKey` names the datasource that must prove it;
 * absent means the operation's own `dataAccess.datasourceKey`.
 */
export interface GuaranteeRequirement { readonly anyOf: readonly GuaranteeId[]; readonly datasourceKey?: string }

/** The part of a runtime entity descriptor (`EntityDescriptor`) that certification reads. */
export interface CertifiableEntity { readonly name: string; readonly versionField?: string }

export interface GuaranteeDerivationContext {
  /** Entity descriptors by name; an `entity` write resource is matched to one by `resource.key`. */
  readonly entities: ReadonlyMap<string, CertifiableEntity>
}

/**
 * The table from invariant-manifest facts to required guarantees. One row per rule; `derive` reads one manifest entry
 * and returns the guarantee alternatives it needs. Exported so docs and tests show the exact mapping.
 *
 * | Manifest fact                                                              | Required guarantee                              | Datasource |
 * | -------------------------------------------------------------------------- | ----------------------------------------------- | ---------- |
 * | atomicity `required` (a retry policy or an execution mode only validate with it) | `transaction.interactive` (or `transaction.atomicBatch` when an atomic-batch fallback is declared) | operation |
 * | atomicity `atomic-batch`                                                   | `transaction.atomicBatch`                       | operation |
 * | `atomicity.savepoints: true`                                               | `transaction.savepoint`                         | operation |
 * | audit enabled with `auditGuarantee: "atomic"`                              | `audit.atomic`                                  | operation |
 * | audit enabled with `auditGuarantee: "durable"`                             | `audit.durableEventual`                         | operation |
 * | `outbox.required`                                                          | `outbox.atomic`                                 | operation |
 * | route idempotency applicable, `required` or `derived`                             | `idempotency.atomicCommitReceipt`               | operation |
 * | tenant-scoped route, or an operation no route binds, and a `write` resource | `persistence.conditionalAuthorizedMutation`     | the resource's (`source ?? operation`) |
 * | tenant-scoped route, an operation no route binds, or any route with an authorization policy key, and a `read` or `write` resource | `predicate.pushdownEquivalence` | the resource's (`source ?? operation`) |
 * | `write` resource of kind `entity` whose descriptor has a `versionField`    | `persistence.conditionalVersionedMutation`      | the resource's (`source ?? operation`) |
 *
 * An `entity` write resource that no descriptor in `entities` names is a configuration error (fail closed).
 */
export const GUARANTEE_DERIVATION_RULES: readonly { readonly id: string; readonly derive: (entry: InvariantManifestEntry, context: GuaranteeDerivationContext) => readonly GuaranteeRequirement[] }[] = Object.freeze([
  { id: "transaction.interactive", derive: (entry: InvariantManifestEntry): readonly GuaranteeRequirement[] => {
    const t = entry.operation.transaction
    // A retry policy and an execution mode are only valid with required atomicity (validateOperationDefinition), so this one test covers them.
    if (t.atomicity === "required") {
      return [{ anyOf: t.atomicBatchFallback ? ["transaction.interactive", "transaction.atomicBatch"] : ["transaction.interactive"] }]
    }
    return []
  } },
  { id: "transaction.savepoint", derive: (entry: InvariantManifestEntry): readonly GuaranteeRequirement[] => entry.operation.transaction.savepoints ? [{ anyOf: ["transaction.savepoint"] }] : [] },
  { id: "transaction.atomicBatch", derive: (entry: InvariantManifestEntry): readonly GuaranteeRequirement[] => entry.operation.transaction.atomicity === "atomic-batch" ? [{ anyOf: ["transaction.atomicBatch"] }] : [] },
  { id: "audit.atomic", derive: (entry: InvariantManifestEntry): readonly GuaranteeRequirement[] => entry.operation.audit.enabled && entry.operation.audit.auditGuarantee === "atomic" ? [{ anyOf: ["audit.atomic"] }] : [] },
  { id: "audit.durableEventual", derive: (entry: InvariantManifestEntry): readonly GuaranteeRequirement[] => entry.operation.audit.enabled && entry.operation.audit.auditGuarantee === "durable" ? [{ anyOf: ["audit.durableEventual"] }] : [] },
  { id: "outbox.atomic", derive: (entry: InvariantManifestEntry): readonly GuaranteeRequirement[] => entry.operation.effects.outboxRequired ? [{ anyOf: ["outbox.atomic"] }] : [] },
  { id: "idempotency.atomicCommitReceipt", derive: (entry: InvariantManifestEntry): readonly GuaranteeRequirement[] => entry.entryPoint.boundByRoute && entry.entryPoint.idempotency.applicable && entry.entryPoint.idempotency.requirement !== "forbidden" ? [{ anyOf: ["idempotency.atomicCommitReceipt"] }] : [] },
  { id: "persistence.conditionalAuthorizedMutation", derive: (entry: InvariantManifestEntry): readonly GuaranteeRequirement[] => {
    // An operation no route binds (a job, workflow or consumer calls it) has no scope known at compile time: fail closed.
    const entryPoint = entry.entryPoint
    const tenant = !entryPoint.boundByRoute || (entryPoint.scope.kind === "fixed" ? entryPoint.scope.scopeKind === "tenant" : entryPoint.scope.allowedTargetKinds.includes("tenant"))
    if (!tenant) return []
    return (entry.operation.dataAccess?.resources ?? []).filter(resource => resource.access === "write").map(resource => ({ anyOf: ["persistence.conditionalAuthorizedMutation"], ...(resource.source === null ? {} : { datasourceKey: resource.source }) }))
  } },
  { id: "predicate.pushdownEquivalence", derive: (entry: InvariantManifestEntry): readonly GuaranteeRequirement[] => {
    // A mandatory tenant scope or an authorization predicate is pushed down to the database for every read and write, and
    // `countUpTo` and cursor pages cannot be rechecked in memory. Fail closed: a bound route is covered by its authorization
    // policy key (which every route carries), by a tenant scope, or both; an operation no route binds has no scope known at compile
    // time. So every entry with data access qualifies and no entry point test is needed.
    return (entry.operation.dataAccess?.resources ?? []).map(resource => ({ anyOf: ["predicate.pushdownEquivalence"], ...(resource.source === null ? {} : { datasourceKey: resource.source }) }))
  } },
  { id: "persistence.conditionalVersionedMutation", derive: (entry: InvariantManifestEntry, context: GuaranteeDerivationContext): readonly GuaranteeRequirement[] => {
    const out: GuaranteeRequirement[] = []
    for (const resource of entry.operation.dataAccess?.resources ?? []) {
      if (resource.kind !== "entity" || resource.access !== "write") continue
      const entity = context.entities.get(resource.key)
      if (entity === undefined) fail(`${entry.operationKey}: write resource ${resource.key} has no entity descriptor, so its versioning cannot be determined. Fix: pass the entity descriptor of ${resource.key} in the entities list.`)
      if (entity.versionField !== undefined) out.push({ anyOf: ["persistence.conditionalVersionedMutation"], ...(resource.source === null ? {} : { datasourceKey: resource.source }) })
    }
    return out
  } },
])

export interface DerivedOperationRequirements { readonly datasourceKey: string | null; readonly requirements: readonly GuaranteeRequirement[] }

/** Guarantee requirements per operation key, derived from the invariant manifest (not from the definitions). */
export function deriveGuaranteeRequirements(plan: CompiledFrameworkPlan, operations: readonly AnyOperationRunner[], entities: readonly CertifiableEntity[]): ReadonlyMap<string, DerivedOperationRequirements> {
  const byName = new Map<string, CertifiableEntity>()
  for (const entity of entities) {
    if (byName.has(entity.name)) fail(`duplicate entity descriptor ${entity.name}, so its versioning would be ambiguous. Fix: pass each entity descriptor once.`)
    byName.set(entity.name, entity)
  }
  const manifest = compileInvariantManifest({ plan, operations })
  const byOperation = new Map<string, { datasourceKey: string | null; requirements: Map<string, GuaranteeRequirement> }>()
  for (const entry of manifest.entries) {
    let slot = byOperation.get(entry.operationKey)
    if (!slot) { slot = { datasourceKey: entry.operation.dataAccess?.datasourceKey ?? null, requirements: new Map() }; byOperation.set(entry.operationKey, slot) }
    for (const rule of GUARANTEE_DERIVATION_RULES) for (const requirement of rule.derive(entry, { entities: byName })) slot.requirements.set(`${requirement.datasourceKey ?? slot.datasourceKey ?? ""}\u0000${[...requirement.anyOf].sort().join("|")}`, requirement)
  }
  return new Map([...byOperation].map(([key, slot]) => [key, { datasourceKey: slot.datasourceKey, requirements: [...slot.requirements.values()] }] as const))
}

export interface AssertCertifiedOperationsInput {
  readonly plan: CompiledFrameworkPlan
  readonly operations: readonly AnyOperationRunner[]
  /** Runtime entity descriptors (the same ones the repositories are built from). Needed to see which written entities are versioned. */
  readonly entities: readonly CertifiableEntity[]
  readonly certificateSets: readonly VerifiedCertificateSet[]
}

/**
 * Startup gate. Every operation whose manifest implies guarantees must be bound (`dataAccess.datasourceKey`, or a resource's
 * own `source`) to a plan datasource whose adapter has a VERIFIED certificate set proving each of them. Throws one
 * `ConfigurationError` listing `operationKey: missing proven <guarantee> on <adapter package>`; messages carry keys only, never values.
 */
export function assertCertifiedOperations(input: AssertCertifiedOperationsInput): void {
  if (!Array.isArray(input.certificateSets)) fail("certificateSets must be an array of verified certificate sets")
  if (!Array.isArray(input.entities)) fail("entities must be an array of entity descriptors")
  for (const set of input.certificateSets) if (!isVerifiedCertificateSet(set)) fail("certificate set is not verified, so its certifications cannot be trusted. Fix: pass the result of verifyCertificateSet.")
  const problems: string[] = []
  const derived = deriveGuaranteeRequirements(input.plan, input.operations, input.entities)
  for (const [operationKey, { datasourceKey: operationDatasource, requirements }] of [...derived].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    for (const requirement of requirements) {
      const datasourceKey = requirement.datasourceKey ?? operationDatasource
      const wanted = requirement.anyOf.join(" or ")
      if (datasourceKey === null) { problems.push(`${operationKey}: requires ${wanted} but declares no datasource, so it cannot be certified`); continue }
      const datasource = input.plan.datasources.get(datasourceKey)
      if (!datasource) { problems.push(`${operationKey}: datasource is not in the compiled plan`); continue }
      const sets = input.certificateSets.filter(set => set.adapter.packageName === datasource.adapter && (datasource.adapterBuildId === undefined || set.adapter.adapterBuildId === datasource.adapterBuildId))
      if (!sets.some(set => requirement.anyOf.some(guarantee => certificateSetProves(set, guarantee)))) problems.push(`${operationKey}: missing proven ${wanted} on ${datasource.adapter}`)
    }
  }
  const unique = [...new Set(problems)]
  if (unique.length > 0) fail(`operations are not certified (${unique.length}):\n${unique.map(p => `- ${p}`).join("\n")}\nFix: pass verified certificate sets whose adapter proves each listed guarantee, or bind the operation to a datasource whose adapter does.`)
}

/**
 * A startup check for `FrameworkRuntimeRegistry.readyAfterStartupChecks`. A plan compiled with `production: true` requires
 * {@link CERTIFIED_OPERATIONS_CHECK_KEY}, and only a passed check from here satisfies it.
 */
export function createCertifiedOperationsStartupCheck(input: AssertCertifiedOperationsInput): FrameworkStartupCheck {
  return { key: CERTIFIED_OPERATIONS_CHECK_KEY, check: async () => assertCertifiedOperations(input) }
}
