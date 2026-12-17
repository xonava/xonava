import { describe, expect, it } from "vitest"
import { ConfigurationError } from "../../domain/errors"
import { createOperation, type OperationRunner } from "../../operation/createOperation"
import { createVerifiedScopeResolution } from "../../security/scopeResolver"
import { canonicalSha256Hex } from "../../serialization/canonicalJson"
import { operationRegistration } from "../definition"
import { FrameworkDefinitionRegistry } from "../definitionRegistry"
import { compileFramework } from "../compiler"
import { FrameworkRuntimeRegistry } from "../runtimeRegistry"
import type { GuaranteeCertificationV1 } from "../compiledPlan"
import {
  CERTIFIED_OPERATIONS_CHECK_KEY,
  GUARANTEE_DERIVATION_RULES,
  assertCertifiedOperations,
  createCertifiedOperationsStartupCheck,
  deriveGuaranteeRequirements,
  certificateSetProves,
  isVerifiedCertificateSet,
  verifyCertificateSet,
  type GuaranteeCertificateSetV1,
} from "../certifiedCapabilities"
import { GUARANTEE_IDS, V1_REQUIRED_GUARANTEES, type GuaranteeId } from "../../spec/guarantees"

const FW = "0.4.4"
const REV = "fw-rev-1"
const PG = { packageName: "@x/pg", packageVersion: "1.0.0", adapterBuildId: "pg-b1" }
const ENT = [{ name: "orders" }, { name: "orders2" }, { name: "o" }]
const allow = { authorize: async () => ({ allowed: true }) }

function cert(guarantee: GuaranteeId, status: "proven" | "experimental" | "unsupported" = "proven", adapter = PG, over: Record<string, unknown> = {}): GuaranteeCertificationV1 {
  return {
    schema: "framework.guarantee-certification", schemaVersion: 1, guarantee, adapter, status,
    evidence: status === "proven" ? { suiteId: "pg", suiteVersion: 1, artifactPath: "ev.json", artifactSha256: "a".repeat(64), sourceRevision: REV, frameworkVersion: FW, executedAt: "2026-11-19T00:00:00.000Z", environment: { runtime: "node", runtimeVersion: "22", databaseEngine: "pg", databaseVersion: "17" } } : null,
    topology: { mode: "single", limits: {}, assumptions: [] },
    failureBehavior: { startupWhenRequired: "reject-configuration", runtimeIfTopologyChanges: "fail-closed" },
    migration: { state: "not-required", migrationIds: [] },
    ...over,
  } as GuaranteeCertificationV1
}
/** Sets prove `predicate.pushdownEquivalence` by default: every datasource-bound entry now requires it (see the dedicated describe block). */
function makeSet(guarantees: readonly GuaranteeId[], adapter = PG, over: Partial<GuaranteeCertificateSetV1> = {}, withPushdown = guarantees.length > 0): GuaranteeCertificateSetV1 {
  return { schema: "framework.guarantee-certificate-set", schemaVersion: 1, adapter, frameworkVersion: FW, frameworkSourceRevision: REV, certifications: [...new Set<GuaranteeId>([...guarantees, ...(withPushdown ? ["predicate.pushdownEquivalence" as const] : [])])].map(g => cert(g, "proven", adapter)), ...over }
}
function verify(set: unknown, over: Record<string, unknown> = {}) {
  return verifyCertificateSet(set, { pinnedSha256: over.pinnedSha256 ?? canonicalSha256Hex(set), expectedAdapter: { packageName: PG.packageName, adapterBuildId: PG.adapterBuildId }, frameworkVersion: FW, ...over } as never)
}
function message(fn: () => unknown): string {
  try { fn() } catch (error) { expect(error).toBeInstanceOf(ConfigurationError); return (error as Error).message }
  throw new Error("expected throw")
}

interface Shape { atomicity?: "atomic-batch"; retry?: boolean; savepoints?: boolean; audit?: "atomic" | "durable" | "best-effort"; outbox?: boolean; datasource?: string | null; write?: boolean; source?: string; entity?: string; resourceKind?: "read-model"; extraSource?: string; idempotency?: "required" | "derived" }
function runner(key: string, shape: Shape): OperationRunner<any, any> {
  const idempotency = shape.idempotency === "derived" ? { mode: "derived", key: () => key } : { mode: shape.idempotency ?? "forbidden" }
  const dataAccess = shape.datasource === null ? {} : { dataAccess: { kind: "declared" as const, datasourceKey: shape.datasource ?? "primary", resources: [...(shape.extraSource ? [{ kind: "entity" as const, key: "orders2", access: "write" as const, source: shape.extraSource }] : []), { kind: (shape.resourceKind ?? "entity") as "entity", key: shape.entity ?? "orders", access: shape.write === false ? "read" as const : "write" as const, ...(shape.source ? { source: shape.source } : {}) }] } }
  const audit = shape.audit ? { audit: { action: "a", resourceType: "r", required: shape.audit !== "best-effort", auditGuarantee: shape.audit, resolveResourceId: () => "1" } } : {}
  const outbox = shape.outbox ? { outbox: { required: true } } : {}
  if (shape.atomicity === "atomic-batch") {
    return createOperation<any, any>({ key, kind: "mutation", idempotency, authorization: allow, atomicity: { kind: "atomic-batch" }, prepare: () => ({ commands: [], result: {} }), ...dataAccess, ...audit, ...outbox } as never)
  }
  return createOperation<any, any>({
    key, kind: "mutation", idempotency, authorization: allow,
    atomicity: { kind: "standard", mode: "required", ...(shape.retry ? { retry: { maxAttempts: 2, on: ["deadlock"] } } : {}), ...(shape.savepoints ? { savepoints: true } : {}) },
    ...audit, ...outbox, ...dataAccess,
    execute: async () => ({}),
  } as never)
}
function read(key: string, atomicity?: "preferred"): OperationRunner<any, any> {
  return createOperation<any, any>({ key, kind: "read", exposure: "public", ...(atomicity ? { atomicity: { kind: "standard", mode: atomicity } } : {}), dataAccess: { kind: "declared", datasourceKey: "primary", resources: [{ kind: "entity", key: "orders", access: "read" }] }, execute: async () => ({}) } as never)
}

interface RouteSpec { operation: string; suffix?: string; scope?: "tenant" | "application" | "fixedTenant"; /** Whether the route allows mutations; the requirement itself comes from the operation policy. */ idempotency?: "mutates" | "none" }
function fixture(runners: OperationRunner<any, any>[], options: { routes?: RouteSpec[]; datasources?: { key: string; adapter: string; adapterBuildId?: string }[]; production?: boolean; unbound?: readonly string[] } = {}) {
  // Unless a test says an operation is unbound, bind it to a non-tenant route: an unbound write is tenant data (fail closed).
  const listed = new Set((options.routes ?? []).map(r => r.operation))
  const routes: RouteSpec[] = [...(options.routes ?? []), ...runners.filter(r => !listed.has(r.key) && !(options.unbound ?? []).includes(r.key)).map(r => ({ operation: r.key }))]
  const registry = new FrameworkDefinitionRegistry()
  registry.register({ kind: "policy", key: "p", definitionVersion: 1, config: {} })
  registry.register({ kind: "scopeResolver", key: "host-tenant", definitionVersion: 1, allowedTargetKinds: ["tenant"] })
  for (const ds of options.datasources ?? [{ key: "primary", adapter: PG.packageName, adapterBuildId: PG.adapterBuildId }]) registry.register({ kind: "datasource", key: ds.key, definitionVersion: 1, adapter: ds.adapter, ...(ds.adapterBuildId ? { adapterBuildId: ds.adapterBuildId } : {}), capabilities: [] } as never)
  for (const r of runners) registry.register(operationRegistration(r.definition, { definitionVersion: 1 }))
  for (const route of routes) {
    const tenant = route.scope === "tenant"
    registry.register({
      kind: "route", key: `${route.operation}-route${route.suffix ?? ""}`, definitionVersion: 1, method: "post", path: `/${route.operation}${route.suffix ?? ""}`, operationKey: route.operation, exposure: "authenticated",
      scopeResolution: tenant ? { kind: "resolver", resolverKey: "host-tenant", allowedTargetKinds: ["tenant"] } : route.scope === "fixedTenant" ? { kind: "fixed", scope: { kind: "tenant", tenantId: "t" } } : { kind: "fixed", scope: { kind: "application", applicationKey: "app" } },
      authorizationPlanKey: "p",
      mutation: route.idempotency === "none" || route.idempotency === undefined ? { allowed: false } : { allowed: true },
    } as never)
  }
  const resolver = { key: "host-tenant", resolve: async () => createVerifiedScopeResolution("host-tenant", { kind: "tenant", tenantId: "t" }) }
  const plan = compileFramework(registry, { frameworkVersion: FW, sourceRevision: "app-rev", scopeResolvers: [resolver], compiledAt: "2026-11-19T00:00:00.000Z", ...(options.production ? { production: true } : {}) })
  return { plan, runners, registry }
}
const PUSHDOWN = "predicate.pushdownEquivalence"
const flatAll = (derived: ReturnType<typeof deriveGuaranteeRequirements>, key: string) => derived.get(key)!.requirements.map(r => r.anyOf.join("|")).sort()
/** The pre-existing guarantees only; the pushdown requirement has its own tests. */
const flat = (derived: ReturnType<typeof deriveGuaranteeRequirements>, key: string) => flatAll(derived, key).filter(id => id !== PUSHDOWN)
const nonPush = <T extends { anyOf: readonly string[] }>(requirements: readonly T[]) => requirements.filter(r => r.anyOf[0] !== PUSHDOWN)

describe("verifyCertificateSet", () => {
  it("verifies a pinned set, freezes it deeply and brands it", () => {
    const set = makeSet(["transaction.interactive"])
    const verified = verify(set)
    expect(isVerifiedCertificateSet(verified)).toBe(true)
    expect(Object.isFrozen(verified)).toBe(true)
    expect(Object.isFrozen(verified.certifications[0]!.adapter)).toBe(true)
    expect(verified).not.toBe(set)
  })

  it("binds evidence to the set's framework revision, not to an application revision", () => {
    expect(() => verify(makeSet(["audit.atomic"], PG, { frameworkSourceRevision: "other" }))).toThrow(/stale evidence/)
  })

  it("rejects any tampered field as a digest mismatch, naming only the package", () => {
    const base = () => makeSet(["transaction.interactive", "outbox.atomic"])
    const pinned = canonicalSha256Hex(base())
    const mutations: ((s: any) => void)[] = [
      s => { s.frameworkVersion = "9" }, s => { s.frameworkSourceRevision = "x" }, s => { s.adapter.packageVersion = "2" }, s => { s.adapter.adapterBuildId = "z" },
      s => { s.certifications[0].status = "experimental" }, s => { s.certifications[0].evidence.artifactSha256 = "b".repeat(64) },
      s => { s.certifications[1].topology.mode = "cluster" }, s => { s.certifications.pop() }, s => { s.extra = 1 },
    ]
    for (const mutate of mutations) {
      const copy = JSON.parse(JSON.stringify(base()))
      mutate(copy)
      const text = message(() => verifyCertificateSet(copy, { pinnedSha256: pinned, expectedAdapter: { packageName: PG.packageName, adapterBuildId: PG.adapterBuildId }, frameworkVersion: FW }))
      expect(text).toContain("certificate set for @x/pg: certificate digest mismatch")
    }
  })

  it("rejects non-document input and a malformed pin without leaking values", () => {
    for (const bogus of [null, undefined, 5, "x", [], () => 1]) expect(message(() => verifyCertificateSet(bogus, { pinnedSha256: "0".repeat(64), expectedAdapter: { packageName: "@x/pg", adapterBuildId: "b" }, frameworkVersion: FW }))).toContain("certificate set for @x/pg: certificate digest mismatch")
    expect(() => verify(makeSet([]), { pinnedSha256: "ABC" })).toThrow(/pinned digest/)
  })

  it("never trusts a digest stored inside the document", () => {
    const inner = canonicalSha256Hex(makeSet(["audit.atomic"]))
    const set = { ...makeSet(["audit.atomic"]), sha256: inner }
    expect(() => verifyCertificateSet(set, { pinnedSha256: inner, expectedAdapter: { packageName: PG.packageName, adapterBuildId: PG.adapterBuildId }, frameworkVersion: FW })).toThrow(/digest mismatch/)
  })

  it("rejects a wrong adapter package, build id and framework version", () => {
    expect(message(() => verify(makeSet([]), { expectedAdapter: { packageName: "@x/other", adapterBuildId: PG.adapterBuildId } }))).toContain("certificate set for @x/other: adapter package mismatch")
    expect(message(() => verify(makeSet([]), { expectedAdapter: { packageName: PG.packageName, adapterBuildId: "other" } }))).toContain("certificate set for @x/pg: adapter build id mismatch")
    expect(message(() => verify(makeSet([]), { frameworkVersion: "0.4.5" }))).toContain("certificate set for @x/pg: framework version mismatch")
  })

  it("rejects malformed certification fields and evidence (the checks the compiler once ran on loose certifications)", () => {
    const withCert = (over: Record<string, unknown>, evidence: Record<string, unknown> | null | undefined = undefined) => {
      const base = cert("audit.atomic", "proven", PG, over)
      return { ...makeSet([]), certifications: [evidence === undefined ? base : { ...base, evidence: evidence === null ? null : { ...base.evidence, ...evidence } }] }
    }
    const bad = (set: unknown, text: string) => expect(message(() => verify(set))).toContain(`certificate set for @x/pg: ${text}`)
    bad(withCert({ schema: "other" }), "invalid guarantee certification schema")
    bad(withCert({ schemaVersion: 2 }), "invalid guarantee certification schema")
    bad(withCert({ status: "bad" }), "invalid guarantee status bad")
    // Non-finite and unsafe integers have no canonical JSON form, so the set cannot even be digested.
    for (const suiteVersion of [Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) expect(message(() => verify(withCert({}, { suiteVersion }), { pinnedSha256: "a".repeat(64) }))).toContain("certificate set for @x/pg: certificate digest mismatch")
    for (const suiteVersion of [0, -1, 1.5, "1"]) bad(withCert({}, { suiteVersion }), "invalid evidence for audit.atomic")
    for (const artifactSha256 of ["a".repeat(63), "a".repeat(65), "A".repeat(64), "g".repeat(64), "", 5, null, [("a".repeat(64))], `${"a".repeat(64)}\n`, ` ${"a".repeat(64)}`]) bad(withCert({}, { artifactSha256 }), "invalid evidence for audit.atomic")
    bad(withCert({}, { suiteId: "  " }), "evidence.suiteId must be a non-empty string")
    bad(withCert({}, { artifactPath: "" }), "evidence.artifactPath must be a non-empty string")
    bad(withCert({}, { sourceRevision: "old" }), "stale evidence for audit.atomic")
    bad(withCert({}, { executedAt: "yesterday" }), "invalid evidence timestamp for audit.atomic")
    bad(withCert({}, { executedAt: "" }), "invalid evidence timestamp for audit.atomic")
    for (const suiteVersion of [1, 2, Number.MAX_SAFE_INTEGER]) expect(() => verify(withCert({}, { suiteVersion }))).not.toThrow()
    for (const state of ["not-required", "required-and-applied"]) expect(() => verify(withCert({ migration: { state, migrationIds: [] } }))).not.toThrow()
    for (const status of ["unsupported", "experimental"]) expect(() => verify(withCert({ status, migration: { state: "required-not-applied", migrationIds: [] } }, null))).not.toThrow()
  })

  it("rejects stale evidence, unknown guarantee ids, a foreign certification adapter and duplicates", () => {
    const stale = makeSet(["audit.atomic"]); (stale.certifications[0] as any).evidence.frameworkVersion = "0.4.3"
    expect(() => verify(stale)).toThrow(/stale evidence for audit.atomic/)
    expect(() => verify({ ...makeSet([]), certifications: [cert("nope" as GuaranteeId)] })).toThrow(/invalid guarantee/)
    expect(() => verify({ ...makeSet([]), certifications: [cert("audit.atomic", "proven", { ...PG, adapterBuildId: "other" })] })).toThrow(/differs from the set adapter/)
    expect(() => verify({ ...makeSet([]), certifications: [cert("audit.atomic"), cert("audit.atomic", "experimental")] })).toThrow(/duplicate certification audit.atomic/)
    expect(() => verify({ ...makeSet([]), schema: "x" })).toThrow(/invalid schema/)
    expect(() => verify({ ...makeSet([]), certifications: [cert("audit.atomic", "proven", PG, { migration: { state: "required-not-applied", migrationIds: [] } })] })).toThrow(/migration/)
    expect(() => verify({ ...makeSet([]), certifications: [cert("audit.atomic", "proven", PG, { evidence: null })] })).toThrow(/no evidence/)
  })

  it("rejects an unbranded stand-in wherever a verified set is required", () => {
    const verified = verify(makeSet(["transaction.interactive"]))
    const { plan, runners } = fixture([runner("op", {})])
    const forgeries: unknown[] = [{ ...verified }, JSON.parse(JSON.stringify(verified)), Object.create(verified), makeSet(["transaction.interactive"]), structuredClone(verified)]
    for (const forged of forgeries) {
      expect(isVerifiedCertificateSet(forged)).toBe(false)
      expect(() => assertCertifiedOperations({ plan, operations: runners, entities: ENT, certificateSets: [forged as never] })).toThrow(/not verified/)
    }
    expect(isVerifiedCertificateSet(verified)).toBe(true)
  })
})

describe("deriveGuaranteeRequirements", () => {
  it("documents every rule once", () => {
    expect(GUARANTEE_DERIVATION_RULES.map(r => r.id)).toEqual(["transaction.interactive", "transaction.savepoint", "transaction.atomicBatch", "audit.atomic", "audit.durableEventual", "outbox.atomic", "idempotency.atomicCommitReceipt", "persistence.conditionalAuthorizedMutation", "predicate.pushdownEquivalence", "persistence.conditionalVersionedMutation"])
  })

  it("derives from each manifest shape", () => {
    const f = fixture(
      [runner("tx", {}), runner("batch", { atomicity: "atomic-batch" }), runner("aud", { audit: "atomic" }), runner("dur", { audit: "durable" }), runner("best", { audit: "best-effort" }), runner("box", { outbox: true }), read("plain"), read("pref", "preferred"), runner("idem", { idempotency: "required" }), runner("ten", {}), runner("tenRead", { write: false })],
      { routes: [{ operation: "idem", idempotency: "mutates" }, { operation: "ten", scope: "tenant" }, { operation: "tenRead", scope: "tenant" }] },
    )
    const d = deriveGuaranteeRequirements(f.plan, f.runners, ENT)
    expect(flat(d, "tx")).toEqual(["transaction.interactive"])
    expect(flat(d, "batch")).toEqual(["transaction.atomicBatch"])
    expect(flat(d, "aud")).toEqual(["audit.atomic", "transaction.interactive"])
    expect(flat(d, "dur")).toEqual(["audit.durableEventual", "transaction.interactive"])
    expect(flat(d, "best")).toEqual(["transaction.interactive"])
    expect(flat(d, "box")).toEqual(["outbox.atomic", "transaction.interactive"])
    expect(flat(d, "plain")).toEqual([])
    expect(flat(d, "pref")).toEqual([])
    expect(flat(d, "idem")).toEqual(["idempotency.atomicCommitReceipt", "transaction.interactive"])
    expect(flat(d, "ten")).toEqual(["persistence.conditionalAuthorizedMutation", "transaction.interactive"])
    expect(flat(d, "tenRead")).toEqual(["transaction.interactive"])
  })

  it("derives transaction.savepoint, with transaction.interactive, only for an operation that declares savepoints", () => {
    const f = fixture([runner("with", { savepoints: true }), runner("without", {})])
    const d = deriveGuaranteeRequirements(f.plan, f.runners, ENT)
    expect(flat(d, "with")).toEqual(["transaction.interactive", "transaction.savepoint"])
    expect(flat(d, "without")).toEqual(["transaction.interactive"])
  })

  it("refuses an adapter whose certificate set does not prove transaction.savepoint, and accepts one that does", () => {
    const f = fixture([runner("with", { savepoints: true })])
    const text = message(() => assertCertifiedOperations({ plan: f.plan, operations: f.runners, entities: ENT, certificateSets: [verify(makeSet(["transaction.interactive"]))] }))
    expect(text).toMatch(/with: missing proven transaction\.savepoint/)
    expect(() => assertCertifiedOperations({ plan: f.plan, operations: f.runners, entities: ENT, certificateSets: [verify(makeSet(["transaction.interactive", "transaction.savepoint"]))] })).not.toThrow()
  })

  it("requires the receipt for required and derived operations, not for forbidden ones", () => {
    const f = fixture([runner("a", { idempotency: "derived" }), runner("b", {}), runner("c", { idempotency: "required" })], { routes: [{ operation: "a", idempotency: "mutates" }, { operation: "b", idempotency: "mutates" }, { operation: "c", idempotency: "mutates" }] })
    const d = deriveGuaranteeRequirements(f.plan, f.runners, ENT)
    expect(flat(d, "a")).toEqual(["idempotency.atomicCommitReceipt", "transaction.interactive"])
    expect(flat(d, "b")).toEqual(["transaction.interactive"])
    expect(flat(d, "c")).toEqual(["idempotency.atomicCommitReceipt", "transaction.interactive"])
  })
})

describe("assertCertifiedOperations", () => {
  it("passes when the bound adapter proves every derived guarantee", () => {
    const f = fixture([runner("create", { audit: "atomic", outbox: true, idempotency: "required" })], { routes: [{ operation: "create", scope: "tenant", idempotency: "mutates" }] })
    const all: GuaranteeId[] = ["transaction.interactive", "audit.atomic", "outbox.atomic", "idempotency.atomicCommitReceipt", "persistence.conditionalAuthorizedMutation"]
    expect(() => assertCertifiedOperations({ plan: f.plan, operations: f.runners, entities: ENT, certificateSets: [verify(makeSet(all))] })).not.toThrow()
  })

  it("lists each missing guarantee by operation and adapter package only", () => {
    const f = fixture([runner("create", { outbox: true })])
    const text = message(() => assertCertifiedOperations({ plan: f.plan, operations: f.runners, entities: ENT, certificateSets: [verify(makeSet(["transaction.interactive"]))] }))
    expect(text).toContain("operations are not certified (1):\n- create: missing proven outbox.atomic on @x/pg")
    expect(message(() => assertCertifiedOperations({ plan: f.plan, operations: f.runners, entities: ENT, certificateSets: [] }))).toContain("create: missing proven transaction.interactive on @x/pg")
  })

  it("never lets experimental or unsupported certifications satisfy a requirement", () => {
    const f = fixture([runner("create", {})])
    for (const status of ["experimental", "unsupported"] as const) {
      const set = verify({ ...makeSet([]), certifications: [cert("transaction.interactive", status)] })
      expect(() => assertCertifiedOperations({ plan: f.plan, operations: f.runners, entities: ENT, certificateSets: [set] })).toThrow(/missing proven transaction.interactive/)
    }
  })

  it("refuses an operation that needs guarantees but declares no datasource, and one that names an unknown datasource", () => {
    const none = fixture([runner("loose", { datasource: null })])
    expect(message(() => assertCertifiedOperations({ plan: none.plan, operations: none.runners, entities: ENT, certificateSets: [] }))).toContain("loose: requires transaction.interactive but declares no datasource")
    const unknown = fixture([runner("lost", { datasource: "ghost" })])
    expect(message(() => assertCertifiedOperations({ plan: unknown.plan, operations: unknown.runners, entities: ENT, certificateSets: [] }))).toContain("lost: datasource is not in the compiled plan")
  })

  it("binds each operation to the adapter of its own datasource", () => {
    const MY = { packageName: "@x/mysql", packageVersion: "1", adapterBuildId: "my-b1" }
    const f = fixture([runner("on-pg", { datasource: "primary" }), runner("on-my", { datasource: "secondary", outbox: true })], {
      datasources: [{ key: "primary", adapter: PG.packageName, adapterBuildId: PG.adapterBuildId }, { key: "secondary", adapter: MY.packageName }],
    })
    const pg = verify(makeSet(["transaction.interactive", "outbox.atomic"]))
    const mySet = makeSet(["transaction.interactive"], MY)
    const my = verifyCertificateSet(mySet, { pinnedSha256: canonicalSha256Hex(mySet), expectedAdapter: { packageName: MY.packageName, adapterBuildId: MY.adapterBuildId }, frameworkVersion: FW })
    const text = message(() => assertCertifiedOperations({ plan: f.plan, operations: f.runners, entities: ENT, certificateSets: [pg, my] }))
    expect(text).toContain("operations are not certified (1):\n- on-my: missing proven outbox.atomic on @x/mysql")
  })

  it("requires the datasource's pinned adapter build id when it declares one", () => {
    const f = fixture([runner("op", {})], { datasources: [{ key: "primary", adapter: PG.packageName, adapterBuildId: "other-build" }] })
    expect(() => assertCertifiedOperations({ plan: f.plan, operations: f.runners, entities: ENT, certificateSets: [verify(makeSet(["transaction.interactive"]))] })).toThrow(/missing proven transaction.interactive/)
  })

  it("requires only predicate pushdown equivalence of a plain read", () => {
    const f = fixture([read("plain")])
    expect(message(() => assertCertifiedOperations({ plan: f.plan, operations: f.runners, entities: ENT, certificateSets: [] }))).toContain("operations are not certified (1):\n- plain: missing proven predicate.pushdownEquivalence on @x/pg")
    expect(() => assertCertifiedOperations({ plan: f.plan, operations: f.runners, entities: ENT, certificateSets: [verify(makeSet([PUSHDOWN]))] })).not.toThrow()
  })

  it("requires nothing of an operation that declares no data access", () => {
    const f = fixture([createOperation<any, any>({ key: "pure", kind: "read", exposure: "public", execute: async () => ({}) } as never)])
    expect(() => assertCertifiedOperations({ plan: f.plan, operations: f.runners, entities: ENT, certificateSets: [] })).not.toThrow()
  })
})

describe("production readiness", () => {
  it("keeps a production runtime out of READY until the certified-operations check passes", async () => {
    const f = fixture([runner("op", {})], { production: true })
    expect(f.plan.readiness.requirements.map(r => r.key)).toContain(CERTIFIED_OPERATIONS_CHECK_KEY)
    const input = { plan: f.plan, operations: f.runners, entities: ENT, certificateSets: [] as never[] }
    expect(() => new FrameworkRuntimeRegistry(f.plan, f.registry).ready(new Set([CERTIFIED_OPERATIONS_CHECK_KEY]))).toThrow('readiness framework-certified-operations cannot be asserted by name: only a passed startup check satisfies it. Fix: pass createCertifiedOperationsStartupCheck to readyAfterStartupChecks.')
    await expect(new FrameworkRuntimeRegistry(f.plan, f.registry).readyAfterStartupChecks({ startupChecks: [{ key: "framework-schema-version:primary", check: async () => undefined }, { key: "framework-idempotency-scopes:primary", check: async () => undefined }] })).rejects.toThrow(/framework-certified-operations/)
    await expect(new FrameworkRuntimeRegistry(f.plan, f.registry).readyAfterStartupChecks({ startupChecks: [{ key: "framework-schema-version:primary", check: async () => undefined }, { key: "framework-idempotency-scopes:primary", check: async () => undefined }, createCertifiedOperationsStartupCheck(input)] })).rejects.toThrow(/not certified/)
    const passing = fixture([runner("op", {})], { production: true })
    const ok = { plan: passing.plan, operations: passing.runners, entities: ENT, certificateSets: [verify(makeSet(["transaction.interactive"]))] }
    const runtime = new FrameworkRuntimeRegistry(passing.plan, passing.registry)
    await runtime.readyAfterStartupChecks({ startupChecks: [{ key: "framework-schema-version:primary", check: async () => undefined }, { key: "framework-idempotency-scopes:primary", check: async () => undefined }, createCertifiedOperationsStartupCheck(ok)] })
    expect(runtime.get).toBeDefined()
  })

  it("is not required of a non-production plan and cannot be declared by a definition", () => {
    expect(fixture([runner("op", {})]).plan.readiness.requirements.map(r => r.key)).not.toContain(CERTIFIED_OPERATIONS_CHECK_KEY)
    const registry = new FrameworkDefinitionRegistry()
    registry.register({ kind: "operation", key: "x", definitionVersion: 1, readiness: [{ key: CERTIFIED_OPERATIONS_CHECK_KEY, description: "d" }] })
    expect(() => compileFramework(registry, { frameworkVersion: FW, sourceRevision: "r" })).toThrow(/reserved/)
  })
})

describe("verifyCertificateSet snapshot (no time-of-check/time-of-use gap)", () => {
  const expected = { packageName: PG.packageName, adapterBuildId: PG.adapterBuildId }
  it("refuses a getter, so a value cannot change between the digest and the checks", () => {
    const good = makeSet(["audit.atomic"])
    let reads = 0
    const flipping = { ...good, get frameworkVersion() { return reads++ === 0 ? FW : "9.9.9" } }
    expect(() => verifyCertificateSet(flipping, { pinnedSha256: canonicalSha256Hex(good), expectedAdapter: expected, frameworkVersion: FW })).toThrow(/digest mismatch/)
    expect(reads).toBe(0)
  })

  it("takes one snapshot of a Proxy, so the verified set is exactly what was digested", () => {
    const good = makeSet(["audit.atomic"])
    let calls = 0
    const proxy = new Proxy(structuredClone(good), { getOwnPropertyDescriptor(target, key) { calls++; return Reflect.getOwnPropertyDescriptor(target, key) } })
    const verified = verifyCertificateSet(proxy, { pinnedSha256: canonicalSha256Hex(good), expectedAdapter: expected, frameworkVersion: FW })
    expect(calls).toBeGreaterThan(0)
    expect(canonicalSha256Hex(verified)).toBe(canonicalSha256Hex(good))
  })

  it("refuses a class instance and symbol keys, and later mutation of the input does not reach the verified set", () => {
    const good = makeSet(["audit.atomic"])
    class Doc { constructor(init: object) { Object.assign(this, init) } }
    expect(() => verify(new Doc(good), { pinnedSha256: canonicalSha256Hex(good) })).toThrow(/digest mismatch/)
    const withSymbol = { ...good, [Symbol("x")]: 1 }
    expect(() => verify(withSymbol, { pinnedSha256: canonicalSha256Hex(good) })).toThrow(/digest mismatch/)
    const input = structuredClone(good)
    const verified = verify(input)
    ;(input.certifications[0] as any).status = "unsupported"
    expect(verified.certifications[0]!.status).toBe("proven")
  })

  it("refuses a symbol key nested inside a certification", () => {
    const good = structuredClone(makeSet(["audit.atomic"]))
    ;(good.certifications[0]!.topology as any)[Symbol("x")] = 1
    expect(() => verify(good, { pinnedSha256: "0".repeat(64) })).toThrow(/digest mismatch/)
  })
})

describe("resource datasources", () => {
  const MY = { packageName: "@x/mysql", packageVersion: "1", adapterBuildId: "my-b1" }
  const two = [{ key: "primary", adapter: PG.packageName, adapterBuildId: PG.adapterBuildId }, { key: "secondary", adapter: MY.packageName }]
  const mySet = (g: GuaranteeId[]) => { const s = makeSet(g, MY); return verifyCertificateSet(s, { pinnedSha256: canonicalSha256Hex(s), expectedAdapter: { packageName: MY.packageName, adapterBuildId: MY.adapterBuildId }, frameworkVersion: FW }) }

  it("certifies a tenant write against the resource's own datasource", () => {
    const f = fixture([runner("w", { source: "secondary" })], { datasources: two, routes: [{ operation: "w", scope: "tenant" }] })
    const d = deriveGuaranteeRequirements(f.plan, f.runners, ENT).get("w")!
    expect(nonPush(d.requirements).map(r => `${r.datasourceKey ?? "op"}:${r.anyOf[0]}`).sort()).toEqual(["op:transaction.interactive", "secondary:persistence.conditionalAuthorizedMutation"])
    const pgOnly = verify(makeSet(["transaction.interactive", "persistence.conditionalAuthorizedMutation"]))
    expect(message(() => assertCertifiedOperations({ plan: f.plan, operations: f.runners, entities: ENT, certificateSets: [pgOnly] }))).toContain("operations are not certified (2):\n- w: missing proven persistence.conditionalAuthorizedMutation on @x/mysql\n- w: missing proven predicate.pushdownEquivalence on @x/mysql")
    expect(() => assertCertifiedOperations({ plan: f.plan, operations: f.runners, entities: ENT, certificateSets: [pgOnly, mySet(["persistence.conditionalAuthorizedMutation", PUSHDOWN])] })).not.toThrow()
  })

  it("refuses a resource source that is not in the plan", () => {
    const f = fixture([runner("w", { source: "ghost" })], { routes: [{ operation: "w", scope: "tenant" }] })
    expect(message(() => assertCertifiedOperations({ plan: f.plan, operations: f.runners, entities: ENT, certificateSets: [verify(makeSet(["transaction.interactive", "persistence.conditionalAuthorizedMutation"]))] }))).toContain("w: datasource is not in the compiled plan")
  })
})

describe("optimistic concurrency derivation", () => {
  const versioned = [{ name: "orders", versionField: "version" }, { name: "notes" }]
  it("requires conditionalVersionedMutation for a write on a versioned entity only", () => {
    const f = fixture([runner("a", { entity: "orders" }), runner("b", { entity: "notes" }), runner("c", { entity: "orders", write: false })])
    const d = deriveGuaranteeRequirements(f.plan, f.runners, versioned)
    expect(flat(d, "a")).toEqual(["persistence.conditionalVersionedMutation", "transaction.interactive"])
    expect(flat(d, "b")).toEqual(["transaction.interactive"])
    expect(flat(d, "c")).toEqual(["transaction.interactive"])
    expect(message(() => assertCertifiedOperations({ plan: f.plan, operations: f.runners, entities: versioned, certificateSets: [verify(makeSet(["transaction.interactive"]))] }))).toContain("operations are not certified (1):\n- a: missing proven persistence.conditionalVersionedMutation on @x/pg")
  })

  it("fails closed on a write resource without an entity descriptor and on duplicate descriptors", () => {
    const f = fixture([runner("a", { entity: "ghost" })])
    expect(message(() => assertCertifiedOperations({ plan: f.plan, operations: f.runners, entities: versioned, certificateSets: [] }))).toContain("a: write resource ghost has no entity descriptor, so its versioning cannot be determined")
    expect(() => deriveGuaranteeRequirements(f.plan, f.runners, [{ name: "x" }, { name: "x" }])).toThrow(/duplicate entity descriptor/)
    expect(() => assertCertifiedOperations({ plan: f.plan, operations: f.runners, entities: undefined as never, certificateSets: [] })).toThrow(/entities must be an array/)
  })
})

describe("compileFramework certificateSets", () => {
  function registryWith(datasourceKey: string | undefined, guarantee: GuaranteeId = "audit.atomic") {
    const registry = new FrameworkDefinitionRegistry()
    registry.register({ kind: "datasource", key: "primary", definitionVersion: 1, adapter: PG.packageName, adapterBuildId: PG.adapterBuildId, capabilities: [] } as never)
    registry.register({ kind: "datasource", key: "other", definitionVersion: 1, adapter: "@x/other", capabilities: [] } as never)
    registry.register({ kind: "operation", key: "op", definitionVersion: 1, requiredGuarantees: [guarantee], ...(datasourceKey ? { datasourceKey } : {}) })
    return registry
  }
  const options = { frameworkVersion: FW, sourceRevision: "app-rev-differs-from-framework-rev", compiledAt: "2026-11-19T00:00:00.000Z" }

  it("satisfies requiredGuarantees from a verified set whose evidence binds to the framework revision, not the app's", () => {
    const plan = compileFramework(registryWith("primary"), { ...options, certificateSets: [verify(makeSet(["audit.atomic"], PG, {}, false))] })
    expect([...plan.guarantees.certifications.keys()]).toEqual(["@x/pg:pg-b1:audit.atomic"])
  })

  it("matches the datasource's adapter, and any set when the definition has no datasource", () => {
    expect(() => compileFramework(registryWith("other"), { ...options, certificateSets: [verify(makeSet(["audit.atomic"]))] })).toThrow(/missing proven certification audit.atomic/)
    expect(() => compileFramework(registryWith(undefined), { ...options, certificateSets: [verify(makeSet(["audit.atomic"]))] })).not.toThrow()
    expect(() => compileFramework(registryWith(undefined, "outbox.atomic"), { ...options, certificateSets: [verify(makeSet(["audit.atomic"]))] })).toThrow(/missing proven certification outbox.atomic/)
  })

  it("rejects an unverified set, a set for another framework version, and a duplicate set", () => {
    expect(() => compileFramework(registryWith("primary"), { ...options, certificateSets: [makeSet(["audit.atomic"]) as never] })).toThrow(/not verified/)
    expect(() => compileFramework(registryWith("primary"), { ...options, frameworkVersion: "0.4.5", certificateSets: [verify(makeSet(["audit.atomic"]))] })).toThrow(/framework version mismatch/)
    const set = verify(makeSet(["audit.atomic"]))
    expect(() => compileFramework(registryWith("primary"), { ...options, certificateSets: [set, set] })).toThrow(/duplicate guarantee certification/)
  })
})

describe("verifyCertificateSet structural checks behind a matching pin", () => {
  const expected = { packageName: PG.packageName, adapterBuildId: PG.adapterBuildId }
  const pinned = (doc: unknown) => message(() => verifyCertificateSet(doc, { pinnedSha256: canonicalSha256Hex(doc), expectedAdapter: expected, frameworkVersion: FW }))
  const base = () => JSON.parse(JSON.stringify(makeSet(["audit.atomic"]))) as any
  const cases: [string, (d: any) => void, string][] = [
    ["schema", d => { d.schema = "x" }, "invalid schema"],
    ["schemaVersion", d => { d.schemaVersion = 2 }, "invalid schema"],
    ["adapter missing", d => { d.adapter = null }, "adapter missing"],
    ["adapter not an object", d => { d.adapter = "x" }, "adapter missing"],
    ["packageName empty", d => { d.adapter.packageName = " " }, "adapter.packageName must be a non-empty string"],
    ["packageVersion not a string", d => { d.adapter.packageVersion = 1 }, "adapter.packageVersion must be a non-empty string"],
    ["adapterBuildId empty", d => { d.adapter.adapterBuildId = "" }, "adapter.adapterBuildId must be a non-empty string"],
    ["revision empty", d => { d.frameworkSourceRevision = "  " }, "frameworkSourceRevision must be a non-empty string"],
    ["revision not a string", d => { d.frameworkSourceRevision = 5 }, "frameworkSourceRevision must be a non-empty string"],
    ["certifications not an array", d => { d.certifications = {} }, "certifications must be an array"],
    ["certification null", d => { d.certifications = [null] }, "certification must be an object"],
    ["certification not an object", d => { d.certifications = ["x"] }, "certification must be an object"],
    ["certification adapter missing", d => { delete d.certifications[0].adapter }, "certification adapter differs from the set adapter"],
    ["certification package", d => { d.certifications[0].adapter.packageName = "z" }, "certification adapter differs from the set adapter"],
    ["certification version", d => { d.certifications[0].adapter.packageVersion = "z" }, "certification adapter differs from the set adapter"],
    ["certification build", d => { d.certifications[0].adapter.adapterBuildId = "z" }, "certification adapter differs from the set adapter"],
    ["certification shape", d => { d.certifications[0].status = "nope" }, "invalid guarantee status nope"],
  ]
  for (const [name, mutate, expectedMessage] of cases) {
    it(`rejects ${name}`, () => {
      const doc = base(); mutate(doc)
      expect(pinned(doc)).toContain(`certificate set for @x/pg: ${expectedMessage}`)
    })
  }

  it("rejects a malformed call", () => {
    expect(message(() => verifyCertificateSet({}, undefined as never))).toContain("expectedAdapter.packageName must be a non-empty string")
    expect(message(() => verifyCertificateSet({}, { expectedAdapter: {} } as never))).toContain("expectedAdapter.packageName must be a non-empty string")
    expect(message(() => verifyCertificateSet({}, { expectedAdapter: { packageName: "p" } } as never))).toContain("expectedAdapter.adapterBuildId must be a non-empty string")
    expect(message(() => verifyCertificateSet({}, { expectedAdapter: { packageName: "p", adapterBuildId: "b" }, frameworkVersion: "" } as never))).toContain("frameworkVersion must be a non-empty string")
    expect(message(() => verifyCertificateSet({}, { expectedAdapter: { packageName: "p", adapterBuildId: "b" }, frameworkVersion: FW, pinnedSha256: 5 } as never))).toContain("certificate set for p: pinned digest is not a sha256 hex string")
    expect(message(() => verifyCertificateSet({}, { expectedAdapter: { packageName: "p", adapterBuildId: "b" }, frameworkVersion: FW, pinnedSha256: "z".repeat(64) } as never))).toContain("certificate set for p: pinned digest is not a sha256 hex string")
  })

  it("answers isVerifiedCertificateSet and certificateSetProves for non-sets", () => {
    for (const v of [null, undefined, 5, "x", {}, []]) expect(isVerifiedCertificateSet(v)).toBe(false)
    expect(() => certificateSetProves(makeSet(["audit.atomic"]) as never, "audit.atomic")).toThrow("certificate set is not verified")
    const verified = verify(makeSet(["audit.atomic"]))
    expect(certificateSetProves(verified, "audit.atomic")).toBe(true)
    expect(certificateSetProves(verified, "outbox.atomic")).toBe(false)
  })
})

describe("derivation edge cases", () => {
  it("accepts either transaction guarantee when an atomic-batch fallback is declared", () => {
    const op = createOperation<any, any>({ key: "fb", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: { kind: "standard", mode: "required" }, atomicBatch: { prepare: () => ({ commands: [], result: {} }) }, dataAccess: { kind: "declared", datasourceKey: "primary", resources: [{ kind: "entity", key: "o", access: "write" }] }, execute: async () => ({}) } as never)
    const f = fixture([op])
    expect(deriveGuaranteeRequirements(f.plan, f.runners, ENT).get("fb")!.requirements.filter(r => r.anyOf[0] !== PUSHDOWN)).toEqual([{ anyOf: ["transaction.interactive", "transaction.atomicBatch"] }])
    const batchOnly = verify(makeSet(["transaction.atomicBatch"]))
    expect(() => assertCertifiedOperations({ plan: f.plan, operations: f.runners, entities: ENT, certificateSets: [batchOnly] })).not.toThrow()
    expect(message(() => assertCertifiedOperations({ plan: f.plan, operations: f.runners, entities: ENT, certificateSets: [] }))).toContain("operations are not certified (2):\n- fb: missing proven transaction.interactive or transaction.atomicBatch on @x/pg\n- fb: missing proven predicate.pushdownEquivalence on @x/pg")
  })

  it("treats a fixed tenant scope as tenant-scoped", () => {
    const f = fixture([runner("t", {})], { routes: [{ operation: "t", scope: "fixedTenant" }] })
    expect(flat(deriveGuaranteeRequirements(f.plan, f.runners, ENT), "t")).toEqual(["persistence.conditionalAuthorizedMutation", "transaction.interactive"])
  })

  it("derives no tenant predicate for an operation that declares no data access", () => {
    const f = fixture([runner("t", { datasource: null })], { routes: [{ operation: "t", scope: "tenant" }] })
    expect(flat(deriveGuaranteeRequirements(f.plan, f.runners, ENT), "t")).toEqual(["transaction.interactive"])
  })

  it("ignores write resources that are not entities for versioning", () => {
    const f = fixture([runner("m", { resourceKind: "read-model", entity: "ghost" })])
    expect(flat(deriveGuaranteeRequirements(f.plan, f.runners, [{ name: "ghost", versionField: "v" }]), "m")).toEqual(["transaction.interactive"])
  })

  it("merges the requirements of every route that binds an operation, once each", () => {
    const f = fixture([runner("m", { idempotency: "required" })], { routes: [{ operation: "m", idempotency: "mutates" }, { operation: "m", suffix: "-b", scope: "tenant" }, { operation: "m", suffix: "-c", scope: "tenant" }] })
    expect(flat(deriveGuaranteeRequirements(f.plan, f.runners, ENT), "m")).toEqual(["idempotency.atomicCommitReceipt", "persistence.conditionalAuthorizedMutation", "transaction.interactive"])
  })

  it("keeps one requirement per resource datasource, and derives versioning on a resource's own datasource", () => {
    const two = [{ key: "primary", adapter: PG.packageName, adapterBuildId: PG.adapterBuildId }, { key: "secondary", adapter: "@x/mysql" }]
    const f = fixture([runner("m", { source: "secondary", extraSource: "secondary" })], { datasources: two, routes: [{ operation: "m", scope: "tenant" }] })
    const requirements = nonPush(deriveGuaranteeRequirements(f.plan, f.runners, [{ name: "orders", versionField: "v" }, { name: "orders2", versionField: "v" }]).get("m")!.requirements)
    expect(requirements.map(r => `${r.datasourceKey ?? "op"}:${r.anyOf[0]}`).sort()).toEqual(["op:transaction.interactive", "secondary:persistence.conditionalAuthorizedMutation", "secondary:persistence.conditionalVersionedMutation"])
    const g = fixture([runner("n", { source: "primary" })], { datasources: two })
    expect(deriveGuaranteeRequirements(g.plan, g.runners, [{ name: "orders", versionField: "v" }]).get("n")!.requirements).toContainEqual({ anyOf: ["persistence.conditionalVersionedMutation"], datasourceKey: "primary" })
  })
})

describe("assertCertifiedOperations reporting", () => {
  it("rejects a malformed certificateSets, and an unverified set even when its adapter does not match", () => {
    const f = fixture([runner("op", {})], { datasources: [{ key: "primary", adapter: "@x/elsewhere" }] })
    expect(message(() => assertCertifiedOperations({ plan: f.plan, operations: f.runners, entities: ENT, certificateSets: undefined as never }))).toContain("certificateSets must be an array of verified certificate sets")
    expect(message(() => assertCertifiedOperations({ plan: f.plan, operations: f.runners, entities: ENT, certificateSets: [makeSet(["audit.atomic"]) as never] }))).toContain("Fix: pass the result of verifyCertificateSet")
  })

  it("lists every problem, one per line, ordered by operation key", () => {
    const f = fixture([runner("zeta", { outbox: true }), runner("alpha", { outbox: true }), runner("mid", { outbox: true })])
    const text = message(() => assertCertifiedOperations({ plan: f.plan, operations: f.runners, entities: ENT, certificateSets: [verify(makeSet(["transaction.interactive"]))] }))
    expect(text).toContain("operations are not certified (3):\n- alpha: missing proven outbox.atomic on @x/pg\n- mid: missing proven outbox.atomic on @x/pg\n- zeta: missing proven outbox.atomic on @x/pg")
  })
})

describe("requirement merging and ordering", () => {
  it("keeps a single requirement for several write resources on one datasource", () => {
    const f = fixture([runner("m", { extraSource: "primary" })], { routes: [{ operation: "m", scope: "tenant" }] })
    const requirements = nonPush(deriveGuaranteeRequirements(f.plan, f.runners, ENT).get("m")!.requirements)
    expect(requirements.filter(r => r.anyOf[0] === "persistence.conditionalAuthorizedMutation")).toHaveLength(1)
    expect(requirements).toHaveLength(2)
  })

  it("orders problems by operation key, not by manifest entry id", () => {
    const f = fixture([runner("zeta", { outbox: true }), runner("alpha", { outbox: true })], { routes: [{ operation: "alpha" }] })
    const text = message(() => assertCertifiedOperations({ plan: f.plan, operations: f.runners, entities: ENT, certificateSets: [verify(makeSet(["transaction.interactive"]))] }))
    expect(text.indexOf("alpha:")).toBeGreaterThan(0)
    expect(text.indexOf("alpha:")).toBeLessThan(text.indexOf("zeta:"))
  })
})

describe("operations no route binds", () => {
  it("require conditionalAuthorizedMutation for a write, on the written resource's datasource, and nothing for a read", () => {
    const two = [{ key: "primary", adapter: PG.packageName, adapterBuildId: PG.adapterBuildId }, { key: "secondary", adapter: "@x/mysql" }]
    const f = fixture([runner("job-write", { source: "secondary" }), runner("job-read", { write: false }), runner("bound-write", {})], { datasources: two, unbound: ["job-write", "job-read"] })
    const d = deriveGuaranteeRequirements(f.plan, f.runners, ENT)
    expect(nonPush(d.get("job-write")!.requirements).map(r => `${r.datasourceKey ?? "op"}:${r.anyOf[0]}`).sort()).toEqual(["op:transaction.interactive", "secondary:persistence.conditionalAuthorizedMutation"])
    expect(flat(d, "job-read")).toEqual(["transaction.interactive"])
    expect(flat(d, "bound-write")).toEqual(["transaction.interactive"])
    expect(message(() => assertCertifiedOperations({ plan: f.plan, operations: f.runners, entities: ENT, certificateSets: [verify(makeSet(["transaction.interactive"]))] }))).toContain("job-write: missing proven persistence.conditionalAuthorizedMutation on @x/mysql")
  })
})

describe("predicate.pushdownEquivalence derivation", () => {
  it("is a guarantee id", () => {
    expect(GUARANTEE_IDS).toContain(PUSHDOWN)
  })

  it("is required for reads and writes on a tenant-scoped route", () => {
    const f = fixture([runner("tenRead", { write: false }), runner("tenWrite", {})], { routes: [{ operation: "tenRead", scope: "tenant" }, { operation: "tenWrite", scope: "tenant" }] })
    const d = deriveGuaranteeRequirements(f.plan, f.runners, ENT)
    expect(flatAll(d, "tenRead")).toContain(PUSHDOWN)
    expect(flatAll(d, "tenWrite")).toContain(PUSHDOWN)
  })

  it("is required for a route with an authorization policy and data access, even when the scope is not tenant", () => {
    const f = fixture([read("plain")])
    expect(flatAll(deriveGuaranteeRequirements(f.plan, f.runners, ENT), "plain")).toEqual([PUSHDOWN])
  })

  it("is required for an operation no route binds (a job, workflow or consumer): its scope is unknown, so fail closed", () => {
    const f = fixture([runner("job-read", { write: false })], { unbound: ["job-read"] })
    expect(flatAll(deriveGuaranteeRequirements(f.plan, f.runners, ENT), "job-read")).toContain(PUSHDOWN)
  })

  it("is not required of an operation that declares no data access", () => {
    const f = fixture([runner("t", { datasource: null })], { routes: [{ operation: "t", scope: "tenant" }] })
    expect(flatAll(deriveGuaranteeRequirements(f.plan, f.runners, ENT), "t")).not.toContain(PUSHDOWN)
  })

  it("binds to the datasource of each resource, once per datasource", () => {
    const two = [{ key: "primary", adapter: PG.packageName, adapterBuildId: PG.adapterBuildId }, { key: "secondary", adapter: "@x/mysql" }]
    const f = fixture([runner("m", { source: "secondary", extraSource: "secondary" })], { datasources: two })
    const pushes = deriveGuaranteeRequirements(f.plan, f.runners, ENT).get("m")!.requirements.filter(r => r.anyOf[0] === PUSHDOWN)
    expect(pushes).toEqual([{ anyOf: [PUSHDOWN], datasourceKey: "secondary" }])
  })

  it("fails startup when the adapter does not prove it", () => {
    const f = fixture([read("plain")])
    expect(message(() => assertCertifiedOperations({ plan: f.plan, operations: f.runners, entities: ENT, certificateSets: [verify(makeSet(["transaction.interactive"], PG, {}, false))] }))).toContain("operations are not certified (1):\n- plain: missing proven predicate.pushdownEquivalence on @x/pg")
  })

  it("is part of V1_REQUIRED_GUARANTEES for every built-in adapter (each proves it against its database)", () => {
    expect(Object.keys(V1_REQUIRED_GUARANTEES).sort()).toEqual(["d1", "mysql", "postgresql"])
    for (const adapter of Object.values(V1_REQUIRED_GUARANTEES)) expect(adapter as readonly string[]).toContain(PUSHDOWN)
  })
})
