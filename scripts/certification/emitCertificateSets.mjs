/**
 * Emits the built-in adapters' guarantee certificate sets (0.4.4) from a passed release check.
 *
 * Inputs, all of which must agree: the release summary (`.release-check/<runId>/summary.json`: its run ID, framework
 * version and per-adapter evidence hashes), each adapter's proven guarantee evidence (re-hashed here against the summary),
 * the adapter's built build id (recomputed from dist/ and compared with the generated module), and the framework source
 * revision (git HEAD). Only `proven` evidence becomes a certification, and every guarantee that the V1 requirements name for
 * the engine must have one. Any missing guarantee, mismatch or stale build refuses the whole run: no partial set is written.
 *
 * Outputs:
 *   packages/adapters/dist/certificates/<adapter>.json   the certificate set (shipped in the package)
 *   .release-check/<runId>/certificate-digests.json     the pin for each set: canonicalSha256Hex(set), with the build id
 * The pin is the trust root a deployer copies into their configuration. Each set is checked with core's
 * verifyCertificateSet before it is written, so an emitted set is one that verification accepts.
 *
 * Evidence paths in a certification are relative to the run directory (artifacts/framework-conformance/<runId>/).
 */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import { join, relative, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { computeAdapterBuildId } from "./adapterBuild.mjs"
import { ADAPTER_KEYS, ADAPTER_PROFILES } from "./adapterProfiles.mjs"
import { GUARANTEE_IDS, V1_REQUIRED_GUARANTEES, verifyCertificateSet } from "@xonava/core/bootstrap"
import { canonicalSha256Hex } from "@xonava/core/serialization"

export const CERTIFICATE_SET_SCHEMA = "framework.guarantee-certificate-set"
export const CERTIFICATION_SCHEMA = "framework.guarantee-certification"
export const DIGESTS_SCHEMA = "framework.certificate-digests"
export const CERTIFICATE_SCHEMA_VERSION = 1
/** The version of the conformance suite evidence the certifications cite. The suites do not version themselves yet. */
export const SUITE_VERSION = 1

export class CertificateEmitError extends Error {
  constructor(message) {
    super(`Certificate emission refused: ${message}`)
    this.name = "CertificateEmitError"
  }
}

const fail = message => { throw new CertificateEmitError(message) }
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex")
const posix = path => path.split("\\").join("/")

/** Reads the release facts the emitter needs from the source checkout. Throws when git is unavailable. */
export function gitSourceRevision(repositoryRoot) {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: repositoryRoot, encoding: "utf8" }).trim()
  } catch (error) {
    fail(`cannot read the framework source revision from git HEAD (${error.message})`)
  }
}

async function readAdapterBuildModule(adaptersRoot, profile) {
  const path = resolve(adaptersRoot, "dist", profile.directory, "buildId.js")
  try {
    return await import(pathToFileURL(path).href)
  } catch (error) {
    fail(`${profile.packageName} has no generated build id at ${posix(relative(adaptersRoot, path))} (build the adapters package first: ${error.code ?? error.message})`)
  }
}

/** The migration ids the adapter's reference schema ships, in apply order (`0001_framework`, ...). */
async function shippedMigrationIds(adaptersRoot, profile) {
  const names = (await readdir(resolve(adaptersRoot, "migrations", profile.migrations))).filter(name => name.endsWith(".sql")).sort()
  if (names.length === 0) fail(`${profile.packageName} ships no migrations under migrations/${profile.migrations}`)
  return names.map(name => name.replace(/\.sql$/, ""))
}

function validateEvidenceDocument(doc, adapter, runId) {
  const bad = what => fail(`${adapter} guarantee evidence ${what}`)
  if (doc.schemaVersion !== 1 || doc.runId !== runId || doc.adapter !== adapter) bad("has the wrong schema version, run ID, or adapter")
  const env = doc.environment
  for (const field of ["runtime", "runtimeVersion", "databaseEngine", "databaseVersion"]) {
    if (typeof env?.[field] !== "string" || env[field].trim() === "") bad(`has no environment.${field}`)
  }
  if (!Array.isArray(doc.records) || doc.records.length === 0) bad("has no records")
  const seen = new Set()
  for (const record of doc.records) {
    if (record.adapter !== adapter || record.status !== "proven") bad(`has an unproven record for ${String(record.guaranteeId)}`)
    if (!GUARANTEE_IDS.includes(record.guaranteeId)) bad(`names an unknown guarantee ${String(record.guaranteeId)}`)
    if (typeof record.sourceDigest !== "string" || record.sourceDigest === "") bad(`has no source digest for ${record.guaranteeId}`)
    if (!Number.isFinite(Date.parse(record.recordedAt))) bad(`has no valid time for ${record.guaranteeId}`)
    if (seen.has(record.guaranteeId)) bad(`lists ${record.guaranteeId} more than once`)
    seen.add(record.guaranteeId)
  }
}

/**
 * Builds, verifies and (unless `write` is false) writes the certificate sets for `adapters`.
 *
 * @param {object} options
 * @param {string} options.repositoryRoot  the source checkout (holds packages/adapters and git HEAD)
 * @param {string} options.dataRoot        where the release evidence lives (the checkout, or a downloaded shard directory)
 * @param {object} options.release         the release summary: `{ runId, frameworkVersion, evidence: [{adapter, kind, path, sha256}] }`
 * @param {string[]} [options.adapters]    which built-in adapters to emit (default: all three)
 * @param {string} [options.outputDirectory] where certificate-digests.json goes (default `<dataRoot>/.release-check/<runId>`)
 * @param {boolean} [options.write]        false to build and verify without writing anything
 * @returns {Promise<{ frameworkSourceRevision: string, sets: Array<{adapter: string, path: string, pinnedSha256: string, adapterBuildId: string, packageName: string, certificates: number}>, digestsPath?: string }>}
 */
export async function emitCertificateSets({ repositoryRoot, dataRoot, release, adapters = ADAPTER_KEYS, outputDirectory, write = true, frameworkSourceRevision }) {
  const root = resolve(repositoryRoot)
  const data = resolve(dataRoot)
  const { runId, frameworkVersion } = release ?? {}
  if (typeof runId !== "string" || runId === "") fail("the release summary has no run ID")
  if (!release) fail("no release summary was given")
  if (release.status !== undefined && release.status !== "passed") fail(`the release summary is ${release.status}, not passed`)
  const revision = frameworkSourceRevision ?? gitSourceRevision(root)
  if (typeof revision !== "string" || !/^[0-9a-f]{40}$/.test(revision)) fail("the framework source revision is not a git commit")
  const adaptersRoot = resolve(root, "packages/adapters")
  const adapterVersion = JSON.parse(await readFile(join(adaptersRoot, "package.json"), "utf8")).version
  if (adapterVersion !== frameworkVersion) fail(`packages/adapters is version ${adapterVersion}, but the release is ${frameworkVersion}`)
  const runDirectory = resolve(data, "artifacts/framework-conformance", runId)

  // Build every set in memory first, so that a refusal for any adapter leaves nothing written.
  const built = []
  for (const adapter of adapters) {
    const profile = ADAPTER_PROFILES[adapter]
    if (!profile) fail(`${adapter} is not a built-in adapter`)
    const entry = (release.evidence ?? []).find(item => item.adapter === adapter && item.kind === "guarantees")
    if (!entry) fail(`the release summary has no guarantee evidence for ${adapter}`)
    const evidencePath = resolve(data, entry.path)
    const bytes = await readFile(evidencePath).catch(() => fail(`${adapter} guarantee evidence is missing at ${entry.path}`))
    if (sha256(bytes) !== entry.sha256) fail(`${adapter} guarantee evidence changed after the release summary recorded it`)
    const doc = JSON.parse(bytes.toString("utf8"))
    validateEvidenceDocument(doc, adapter, runId)

    const proven = new Map(doc.records.map(record => [record.guaranteeId, record]))
    const required = V1_REQUIRED_GUARANTEES[profile.requirementsKey]
    const missing = required.filter(guarantee => !proven.has(guarantee))
    if (missing.length > 0) fail(`${adapter} has no proven evidence for required guarantee(s): ${missing.join(", ")}`)

    const computed = await computeAdapterBuildId(adaptersRoot, profile)
    const module = await readAdapterBuildModule(adaptersRoot, profile)
    if (module.ADAPTER_PACKAGE_NAME !== profile.packageName) fail(`${adapter} build module names ${module.ADAPTER_PACKAGE_NAME}, not ${profile.packageName}`)
    if (module.ADAPTER_BUILD_ID !== computed.buildId) fail(`${adapter} dist/ no longer matches its build id: rebuild the adapters package before emitting`)

    const migrationIds = await shippedMigrationIds(adaptersRoot, profile)
    const adapterIdentity = { packageName: profile.packageName, packageVersion: adapterVersion, adapterBuildId: computed.buildId }
    const artifactPath = posix(relative(runDirectory, evidencePath))
    const certifications = [...proven.values()].sort((a, b) => (a.guaranteeId < b.guaranteeId ? -1 : a.guaranteeId > b.guaranteeId ? 1 : 0)).map(record => ({
      schema: CERTIFICATION_SCHEMA,
      schemaVersion: 1,
      guarantee: record.guaranteeId,
      adapter: adapterIdentity,
      status: "proven",
      evidence: {
        suiteId: record.suite,
        suiteVersion: SUITE_VERSION,
        artifactPath,
        artifactSha256: entry.sha256,
        sourceRevision: revision,
        frameworkVersion,
        executedAt: record.recordedAt,
        environment: { runtime: doc.environment.runtime, runtimeVersion: doc.environment.runtimeVersion, databaseEngine: doc.environment.databaseEngine, databaseVersion: doc.environment.databaseVersion },
      },
      topology: { mode: profile.topology.mode, limits: { ...profile.topology.limits }, assumptions: [...profile.topology.assumptions] },
      failureBehavior: { ...profile.failureBehavior },
      migration: { state: "required-and-applied", schemaVersion: migrationIds[migrationIds.length - 1], migrationIds },
    }))
    const set = {
      schema: CERTIFICATE_SET_SCHEMA,
      schemaVersion: CERTIFICATE_SCHEMA_VERSION,
      adapter: adapterIdentity,
      frameworkVersion,
      frameworkSourceRevision: revision,
      certifications,
    }
    const pinnedSha256 = canonicalSha256Hex(set)
    // The set must pass the same verifier a deployer runs, against the pin it is about to be published with.
    verifyCertificateSet(set, { pinnedSha256, expectedAdapter: { packageName: profile.packageName, adapterBuildId: computed.buildId }, frameworkVersion })
    built.push({ adapter, profile, set, pinnedSha256, path: resolve(adaptersRoot, "dist/certificates", `${adapter}.json`) })
  }

  if (!write) return { frameworkSourceRevision: revision, sets: built.map(item => summaryOf(item, root)) }

  for (const item of built) {
    await mkdir(resolve(item.path, ".."), { recursive: true })
    await writeFile(item.path, `${JSON.stringify(item.set, null, 2)}\n`, "utf8")
  }
  const digestsPath = join(outputDirectory ?? join(data, ".release-check", runId), "certificate-digests.json")
  await mkdir(resolve(digestsPath, ".."), { recursive: true })
  const digests = {
    schema: DIGESTS_SCHEMA,
    schemaVersion: 1,
    runId,
    frameworkVersion,
    frameworkSourceRevision: revision,
    sets: Object.fromEntries(built.map(item => [item.adapter, {
      packageName: item.profile.packageName,
      adapterBuildId: item.set.adapter.adapterBuildId,
      certificate: posix(relative(root, item.path)),
      certificationCount: item.set.certifications.length,
      pinnedSha256: item.pinnedSha256,
    }])),
  }
  await writeFile(digestsPath, `${JSON.stringify(digests, null, 2)}\n`, "utf8")
  return { frameworkSourceRevision: revision, sets: built.map(item => summaryOf(item, root)), digestsPath }
}

function summaryOf(item, root) {
  return {
    adapter: item.adapter,
    packageName: item.profile.packageName,
    path: posix(relative(root, item.path)),
    adapterBuildId: item.set.adapter.adapterBuildId,
    pinnedSha256: item.pinnedSha256,
    certificates: item.set.certifications.length,
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  // CLI: node scripts/certification/emitCertificateSets.mjs <runId> [dataRoot]
  const here = fileURLToPath(new URL(".", import.meta.url))
  const repositoryRoot = resolve(here, "../..")
  const runId = process.argv[2]
  if (!runId) fail("usage: emitCertificateSets.mjs <runId> [dataRoot]")
  const dataRoot = resolve(process.argv[3] ?? repositoryRoot)
  const summary = JSON.parse(await readFile(join(dataRoot, ".release-check", runId, "summary.json"), "utf8"))
  const result = await emitCertificateSets({ repositoryRoot, dataRoot, release: summary })
  for (const set of result.sets) console.log(`certificate pin ${set.adapter} (${set.packageName}): ${set.pinnedSha256}`)
  console.log(`Wrote ${result.sets.length} certificate set(s); digests in ${posix(relative(repositoryRoot, result.digestsPath))}`)
}
