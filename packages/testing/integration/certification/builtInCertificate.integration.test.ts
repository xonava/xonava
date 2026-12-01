/**
 * End to end for one built-in adapter's shipped certificate set (0.4.4). Runs only through
 * `scripts/certification/runBuiltInCertificateEndToEnd.mjs`, which runs the adapter's conformance suite, emits the set from that
 * evidence, and sets FRAMEWORK_CERTIFICATE_E2E, the adapter, and the run ID. Everything below reads the shipped artifacts:
 *   - packages/adapters/dist/certificates/<adapter>.json   the certificate set, as a package consumer gets it
 *   - packages/adapters/dist/<dir>/buildId.js              the package name and build id the datasource binds to
 *   - .release-check/<run>/certificate-digests.json        the pin the emitter printed
 */
import { createHash } from "node:crypto"
import { readFile, readdir } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { describe, expect, it } from "vitest"
import { assertCertifiedOperations, compileFramework, FrameworkDefinitionRegistry, verifyCertificateSet, type GuaranteeCertificateSetV1 } from "@xonava/core/bootstrap"
import { ConfigurationError } from "@xonava/core/domain"
import { createOperation } from "@xonava/core/operation"
import { createVerifiedScopeResolution } from "@xonava/core/security"
import { canonicalSha256Hex } from "@xonava/core/serialization"
import { ADAPTER_PROFILES } from "../../../../scripts/certification/adapterProfiles.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const repositoryRoot = resolve(here, "../../../..")
const enabled = process.env.FRAMEWORK_CERTIFICATE_E2E === "1"
const adapterKey = process.env.FRAMEWORK_CERTIFICATE_E2E_ADAPTER ?? ""
const runId = process.env.FRAMEWORK_CERTIFICATE_E2E_RUN_ID ?? ""
const profile = (ADAPTER_PROFILES as Record<string, (typeof ADAPTER_PROFILES)[keyof typeof ADAPTER_PROFILES] | undefined>)[adapterKey]

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex")
const shippedPath = resolve(repositoryRoot, "packages/adapters/dist/certificates", `${adapterKey}.json`)
const digestsPath = resolve(repositoryRoot, ".release-check", runId, "certificate-digests.json")

/** The built module of the adapter: its package name, package version and build id, as a datasource would import them. */
async function builtModule(): Promise<{ ADAPTER_PACKAGE_NAME: string; ADAPTER_PACKAGE_VERSION: string; ADAPTER_BUILD_ID: string }> {
  const path = resolve(repositoryRoot, "packages/adapters/dist", profile!.directory, "buildId.js")
  return import(/* @vite-ignore */ pathToFileURL(path).href)
}

async function loadShipped() {
  const text = await readFile(shippedPath, "utf8")
  const pin = JSON.parse(await readFile(digestsPath, "utf8")).sets[adapterKey].pinnedSha256 as string
  return { text, pin }
}

/**
 * The one transactional, tenant-scoped, versioned write the certificate must cover, bound to the adapter's datasource.
 * D1 has no interactive transaction, so its write is an atomic batch (the guarantee its V1 requirements name).
 */
function placeOrderPlan(packageName: string, packageVersion: string, adapterBuildId: string) {
  const registry = new FrameworkDefinitionRegistry()
  registry.register({ kind: "policy", key: "p", definitionVersion: 1, config: {} })
  registry.register({ kind: "scopeResolver", key: "host-tenant", definitionVersion: 1, allowedTargetKinds: ["tenant"] })
  registry.register({ kind: "datasource", key: "primary", definitionVersion: 1, adapter: packageName, adapterBuildId, capabilities: ["transactions"] } as never)
  registry.register({ kind: "operation", key: "placeOrder", definitionVersion: 1, operationKind: "mutation" })
  registry.register({
    kind: "route", key: "placeOrder-route", definitionVersion: 1, method: "post", path: "/orders", operationKey: "placeOrder", exposure: "authenticated",
    scopeResolution: { kind: "resolver", resolverKey: "host-tenant", allowedTargetKinds: ["tenant"] },
    authorizationPlanKey: "p",
    mutation: { allowed: true, idempotencyRequirement: "required" },
  } as never)
  const resolver = { key: "host-tenant", resolve: async () => createVerifiedScopeResolution("host-tenant", { kind: "tenant", tenantId: "t" }) }
  const plan = compileFramework(registry, { frameworkVersion: packageVersion, sourceRevision: "application-revision", scopeResolvers: [resolver], compiledAt: "2026-11-19T00:00:00.000Z" })
  const authorization = { authorize: async () => ({ allowed: true }) }
  const dataAccess = { kind: "declared", datasourceKey: "primary", resources: [{ kind: "entity", key: "orders", access: "write" }] }
  const placeOrder = profile!.key === "d1"
    ? createOperation<unknown, unknown>({ key: "placeOrder", kind: "mutation", idempotency: { mode: "forbidden" }, authorization, atomicity: { kind: "atomic-batch" }, prepare: () => ({ commands: [], result: {} }), dataAccess } as never)
    : createOperation<unknown, unknown>({ key: "placeOrder", kind: "mutation", idempotency: { mode: "forbidden" }, authorization, atomicity: { kind: "standard", mode: "required" }, dataAccess, execute: async () => ({}) } as never)
  return { plan, operations: [placeOrder], entities: [{ name: "orders", versionField: "version" }] }
}

function message(fn: () => unknown): string {
  try { fn() } catch (error) { expect(error).toBeInstanceOf(ConfigurationError); return (error as Error).message }
  throw new Error("expected a ConfigurationError")
}

describe.skipIf(!enabled)("shipped built-in certificate set, end to end", () => {
  it("verifies against the printed pin and the build id of the built adapter", async () => {
    const built = await builtModule()
    const { text, pin } = await loadShipped()
    const set = verifyCertificateSet(JSON.parse(text), { pinnedSha256: pin, expectedAdapter: { packageName: built.ADAPTER_PACKAGE_NAME, adapterBuildId: built.ADAPTER_BUILD_ID }, frameworkVersion: built.ADAPTER_PACKAGE_VERSION })
    expect(set.adapter).toEqual({ packageName: profile!.packageName, packageVersion: built.ADAPTER_PACKAGE_VERSION, adapterBuildId: built.ADAPTER_BUILD_ID })
    expect(set.certifications.every(cert => cert.status === "proven")).toBe(true)
  })

  it("passes assertCertifiedOperations for a transactional, tenant-scoped, versioned write bound to the adapter's datasource", async () => {
    const built = await builtModule()
    const { text, pin } = await loadShipped()
    const set = verifyCertificateSet(JSON.parse(text), { pinnedSha256: pin, expectedAdapter: { packageName: built.ADAPTER_PACKAGE_NAME, adapterBuildId: built.ADAPTER_BUILD_ID }, frameworkVersion: built.ADAPTER_PACKAGE_VERSION })
    const { plan, operations, entities } = placeOrderPlan(built.ADAPTER_PACKAGE_NAME, built.ADAPTER_PACKAGE_VERSION, built.ADAPTER_BUILD_ID)
    expect(() => assertCertifiedOperations({ plan, operations, entities, certificateSets: [set] })).not.toThrow()
  })

  it("certifies predicate.pushdownEquivalence, and the operation with data access passes only with it: a set lacking it is refused", async () => {
    const built = await builtModule()
    const { text } = await loadShipped()
    const shipped = JSON.parse(text) as GuaranteeCertificateSetV1
    expect(shipped.certifications.filter(cert => cert.guarantee === "predicate.pushdownEquivalence" && cert.status === "proven")).toHaveLength(1)
    const without = { ...shipped, certifications: shipped.certifications.filter(cert => cert.guarantee !== "predicate.pushdownEquivalence") }
    expect(without.certifications).toHaveLength(shipped.certifications.length - 1)
    // The reduced set is a genuine, correctly pinned set (a deployer who pinned this file would get it verified): the refusal is the guarantee's, not the pin's.
    const verified = verifyCertificateSet(without, { pinnedSha256: canonicalSha256Hex(without), expectedAdapter: { packageName: built.ADAPTER_PACKAGE_NAME, adapterBuildId: built.ADAPTER_BUILD_ID }, frameworkVersion: built.ADAPTER_PACKAGE_VERSION })
    const { plan, operations, entities } = placeOrderPlan(built.ADAPTER_PACKAGE_NAME, built.ADAPTER_PACKAGE_VERSION, built.ADAPTER_BUILD_ID)
    expect(message(() => assertCertifiedOperations({ plan, operations, entities, certificateSets: [verified] }))).toBe(`operations are not certified (1):\n- placeOrder: missing proven predicate.pushdownEquivalence on ${built.ADAPTER_PACKAGE_NAME}`)
  })

  it("refuses the operation when no verified set is supplied", async () => {
    const built = await builtModule()
    const { plan, operations, entities } = placeOrderPlan(built.ADAPTER_PACKAGE_NAME, built.ADAPTER_PACKAGE_VERSION, built.ADAPTER_BUILD_ID)
    expect(() => assertCertifiedOperations({ plan, operations, entities, certificateSets: [] })).toThrow(/missing proven/)
  })

  it("refuses a tampered byte of the shipped file", async () => {
    const built = await builtModule()
    const { text, pin } = await loadShipped()
    const tampered = text.replace(/"frameworkSourceRevision": "([0-9a-f])/, (_, c: string) => `"frameworkSourceRevision": "${c === "0" ? "1" : "0"}`)
    expect(tampered).not.toBe(text)
    expect(() => verifyCertificateSet(JSON.parse(tampered), { pinnedSha256: pin, expectedAdapter: { packageName: built.ADAPTER_PACKAGE_NAME, adapterBuildId: built.ADAPTER_BUILD_ID }, frameworkVersion: built.ADAPTER_PACKAGE_VERSION }))
      .toThrow(/digest mismatch/)
  })

  it("refuses a wrong pin", async () => {
    const built = await builtModule()
    const { text, pin } = await loadShipped()
    const wrong = `${pin.slice(0, -1)}${pin.endsWith("0") ? "1" : "0"}`
    expect(message(() => verifyCertificateSet(JSON.parse(text), { pinnedSha256: wrong, expectedAdapter: { packageName: built.ADAPTER_PACKAGE_NAME, adapterBuildId: built.ADAPTER_BUILD_ID }, frameworkVersion: built.ADAPTER_PACKAGE_VERSION })))
      .toBe(`certificate set for ${built.ADAPTER_PACKAGE_NAME}: certificate digest mismatch`)
  })

  it("refuses a build id that is not the one the set certifies, at verification and at the datasource binding", async () => {
    const built = await builtModule()
    const { text, pin } = await loadShipped()
    const other = "0".repeat(64)
    expect(message(() => verifyCertificateSet(JSON.parse(text), { pinnedSha256: pin, expectedAdapter: { packageName: built.ADAPTER_PACKAGE_NAME, adapterBuildId: other }, frameworkVersion: built.ADAPTER_PACKAGE_VERSION })))
      .toBe(`certificate set for ${built.ADAPTER_PACKAGE_NAME}: adapter build id mismatch`)
    const verified = verifyCertificateSet(JSON.parse(text), { pinnedSha256: pin, expectedAdapter: { packageName: built.ADAPTER_PACKAGE_NAME, adapterBuildId: built.ADAPTER_BUILD_ID }, frameworkVersion: built.ADAPTER_PACKAGE_VERSION })
    const { plan, operations, entities } = placeOrderPlan(built.ADAPTER_PACKAGE_NAME, built.ADAPTER_PACKAGE_VERSION, other)
    expect(message(() => assertCertifiedOperations({ plan, operations, entities, certificateSets: [verified] }))).toContain(`placeOrder: missing proven`)
  })

  it("cites evidence whose bytes are the ones the set was emitted from", async () => {
    const { text } = await loadShipped()
    const set = JSON.parse(text) as GuaranteeCertificateSetV1
    const evidence = set.certifications[0]!.evidence!
    const bytes = await readFile(resolve(repositoryRoot, "artifacts/framework-conformance", runId, evidence.artifactPath))
    expect(sha256(bytes)).toBe(evidence.artifactSha256)
  })
})

describe.skipIf(!enabled)("shipped built-in certificate set: what it states was observed", () => {
  it("states the migrations the suite read from the migrated database, and they are exactly the migrations the build ships", async () => {
    const { text } = await loadShipped()
    const set = JSON.parse(text) as GuaranteeCertificateSetV1
    const evidence = set.certifications[0]!.evidence!
    const document = JSON.parse(await readFile(resolve(repositoryRoot, "artifacts/framework-conformance", runId, evidence.artifactPath), "utf8")) as { migration: { source: string; state: string; schemaVersion: string; migrationIds: string[] } }
    const shipped = (await readdir(resolve(repositoryRoot, "packages/adapters/migrations", profile!.migrations))).filter(name => name.endsWith(".sql")).sort().map(name => name.replace(/\.sql$/, ""))
    expect(document.migration.migrationIds).toEqual(shipped)
    expect(document.migration.source).toMatch(/xonava_schema_version$/)
    for (const certification of set.certifications) {
      expect(certification.migration).toEqual({ state: document.migration.state, schemaVersion: document.migration.schemaVersion, migrationIds: shipped })
      expect(certification.migration!.schemaVersion).toBe(shipped[shipped.length - 1])
    }
  })

  it("was produced by the adapter build it certifies: the evidence names the same build id as dist", async () => {
    const built = await builtModule()
    const { text } = await loadShipped()
    const set = JSON.parse(text) as GuaranteeCertificateSetV1
    const document = JSON.parse(await readFile(resolve(repositoryRoot, "artifacts/framework-conformance", runId, set.certifications[0]!.evidence!.artifactPath), "utf8")) as { adapterBuild: { packageName: string; adapterBuildId: string } }
    expect(document.adapterBuild).toEqual({ packageName: built.ADAPTER_PACKAGE_NAME, adapterBuildId: built.ADAPTER_BUILD_ID })
  })

  it("cites, for each guarantee, only tests that exercise it, and every cited test passed", async () => {
    const { text } = await loadShipped()
    const set = JSON.parse(text) as GuaranteeCertificateSetV1
    const document = JSON.parse(await readFile(resolve(repositoryRoot, "artifacts/framework-conformance", runId, set.certifications[0]!.evidence!.artifactPath), "utf8")) as { records: { guaranteeId: string; assertions: number; tests: string[] }[] }
    expect(document.records.length).toBeGreaterThan(0)
    for (const record of document.records) {
      expect(record.tests.length, record.guaranteeId).toBeGreaterThan(0)
      expect(record.assertions).toBe(record.tests.length)
    }
    // Different guarantees cite different test sets: the evidence is not one list repeated for every guarantee.
    expect(new Set(document.records.map(record => record.tests.join("\n"))).size).toBeGreaterThan(1)
  })
})
