import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, describe, it } from "node:test"
import { V1_REQUIRED_GUARANTEES, verifyCertificateSet } from "@xonava/core/bootstrap"
import { canonicalSha256Hex } from "@xonava/core/serialization"
import { ADAPTER_PROFILES } from "./adapterProfiles.mjs"
import { CertificateEmitError, emitCertificateSets } from "./emitCertificateSets.mjs"
import { writeAdapterBuildIds } from "./writeAdapterBuildIds.mjs"

const VERSION = "0.4.4"
const REVISION = "a".repeat(40)
const RUN = "release-test"
const roots = []
after(async () => { for (const root of roots) await rm(root, { recursive: true, force: true }) })

const sha = bytes => createHash("sha256").update(bytes).digest("hex")

async function put(root, path, text) {
  await mkdir(join(root, path, ".."), { recursive: true })
  await writeFile(join(root, path), text)
}

/** A repository with built (fixture) adapters, shipped migrations, and proven evidence for every V1 requirement. */
async function release({ drop = {}, environment = true, migration = {}, observe = true, build = {} } = {}) {
  const root = await mkdtemp(join(tmpdir(), "emit-certs-"))
  roots.push(root)
  const adapters = join(root, "packages/adapters")
  await put(adapters, "package.json", JSON.stringify({ name: "@xonava/adapters", version: VERSION }))
  for (const key of ["pg", "mysql", "d1"]) {
    const profile = ADAPTER_PROFILES[key]
    const dir = profile.directory
    await put(adapters, `dist/${dir}/index.js`, `export const ${key} = 1\n`)
    await put(adapters, `dist/${dir}/schema/index.js`, `export const schema_${key} = 1\n`)
    await put(adapters, `migrations/${profile.migrations}/base/0001_baseline.sql`, "CREATE TABLE a();\n")
    await put(adapters, `migrations/${profile.migrations}/jobs/0001_baseline.sql`, "CREATE TABLE b();\n")
  }
  const built = await writeAdapterBuildIds(adapters)
  const evidence = []
  for (const key of ["pg", "mysql", "d1"]) {
    const required = V1_REQUIRED_GUARANTEES[ADAPTER_PROFILES[key].requirementsKey].filter(g => !(drop[key] ?? []).includes(g))
    const doc = {
      schemaVersion: 1,
      runId: RUN,
      adapter: key,
      ...(environment ? { environment: { runtime: "node", runtimeVersion: "v22.0.0", databaseEngine: `${key}-engine`, databaseVersion: "1.2.3" } } : {}),
      // What a suite reads back from the database it migrated: the ids in the bookkeeping table, not a declared list.
      ...(observe ? { migration: { source: "xonava_schema_version", state: "required-and-applied", schemaVersion: (migration[key] ?? ["base/0001_baseline", "jobs/0001_baseline"]).at(-1), migrationIds: migration[key] ?? ["base/0001_baseline", "jobs/0001_baseline"], ...(migration.state === undefined ? {} : { state: migration.state }) } } : {}),
      adapterBuild: { packageName: ADAPTER_PROFILES[key].packageName, adapterBuildId: build[key] ?? built[key].adapterBuildId },
      records: required.map(guaranteeId => ({ guaranteeId, adapter: key, status: "proven", suite: `${key}-suite`, assertions: 2, tests: ["a", "b"], sourceDigest: "b".repeat(64), recordedAt: "2026-11-19T10:00:00.000Z" })),
      checks: [],
    }
    const bytes = Buffer.from(`${JSON.stringify(doc, null, 2)}\n`)
    await put(root, `artifacts/framework-conformance/${RUN}/release/${key}-guarantees.json`, bytes)
    evidence.push({ adapter: key, kind: "guarantees", path: `artifacts/framework-conformance/${RUN}/release/${key}-guarantees.json`, sha256: sha(bytes) })
  }
  return { root, summary: { status: "passed", runId: RUN, frameworkVersion: VERSION, evidence } }
}

const emit = (fixture, over = {}) => emitCertificateSets({ repositoryRoot: fixture.root, dataRoot: fixture.root, release: fixture.summary, frameworkSourceRevision: REVISION, ...over })

describe("emitCertificateSets", () => {
  it("writes one verifiable set per adapter and a digests file with the pins", async () => {
    const fixture = await release()
    const result = await emit(fixture)
    assert.equal(result.sets.length, 3)
    const digests = JSON.parse(await readFile(result.digestsPath, "utf8"))
    for (const set of result.sets) {
      const shipped = JSON.parse(await readFile(join(fixture.root, "packages/adapters/dist/certificates", `${set.adapter}.json`), "utf8"))
      assert.equal(shipped.adapter.packageName, ADAPTER_PROFILES[set.adapter].packageName)
      assert.equal(canonicalSha256Hex(shipped), set.pinnedSha256)
      assert.equal(digests.sets[set.adapter].pinnedSha256, set.pinnedSha256)
      assert.equal(digests.sets[set.adapter].adapterBuildId, shipped.adapter.adapterBuildId)
      const verified = verifyCertificateSet(shipped, { pinnedSha256: set.pinnedSha256, expectedAdapter: { packageName: shipped.adapter.packageName, adapterBuildId: shipped.adapter.adapterBuildId }, frameworkVersion: VERSION })
      assert.equal(verified.certifications.length, V1_REQUIRED_GUARANTEES[ADAPTER_PROFILES[set.adapter].requirementsKey].length)
    }
  })

  it("binds evidence to the release, and cites it by a path relative to the run directory with its hash", async () => {
    const fixture = await release()
    await emit(fixture)
    const set = JSON.parse(await readFile(join(fixture.root, "packages/adapters/dist/certificates/pg.json"), "utf8"))
    const cert = set.certifications[0]
    assert.equal(set.frameworkVersion, VERSION)
    assert.equal(set.frameworkSourceRevision, REVISION)
    assert.equal(cert.status, "proven")
    assert.equal(cert.evidence.artifactPath, "release/pg-guarantees.json")
    assert.equal(cert.evidence.artifactSha256, fixture.summary.evidence[0].sha256)
    assert.equal(cert.evidence.sourceRevision, REVISION)
    assert.deepEqual(cert.evidence.environment, { runtime: "node", runtimeVersion: "v22.0.0", databaseEngine: "pg-engine", databaseVersion: "1.2.3" })
    assert.deepEqual(cert.migration, { state: "required-and-applied", schemaVersion: "jobs/0001_baseline", migrationIds: ["base/0001_baseline", "jobs/0001_baseline"] })
    assert.equal(cert.failureBehavior.runtimeIfTopologyChanges, "fail-closed")
  })

  it("refuses the whole run when a required guarantee has no proven evidence, and writes nothing", async () => {
    const fixture = await release({ drop: { mysql: ["outbox.atomic"] } })
    await assert.rejects(emit(fixture), error => error instanceof CertificateEmitError && /mysql has no proven evidence for required guarantee\(s\): outbox\.atomic/.test(error.message))
    await assert.rejects(access(join(fixture.root, "packages/adapters/dist/certificates/pg.json")))
  })

  it("requires predicate.pushdownEquivalence of every built-in adapter: evidence without it is refused", async () => {
    for (const key of ["pg", "mysql", "d1"]) {
      assert.ok(V1_REQUIRED_GUARANTEES[ADAPTER_PROFILES[key].requirementsKey].includes("predicate.pushdownEquivalence"), `${key} requires it`)
      const fixture = await release({ drop: { [key]: ["predicate.pushdownEquivalence"] } })
      await assert.rejects(emit(fixture), error => error instanceof CertificateEmitError && error.message.includes(`${key} has no proven evidence for required guarantee(s): predicate.pushdownEquivalence`))
      await assert.rejects(access(join(fixture.root, "packages/adapters/dist/certificates/pg.json")))
    }
  })

  it("refuses evidence that changed after the release summary hashed it", async () => {
    const fixture = await release()
    await writeFile(join(fixture.root, fixture.summary.evidence[0].path), "{}\n")
    await assert.rejects(emit(fixture), /pg guarantee evidence changed after the release summary recorded it/)
  })

  it("refuses evidence with no environment, because the certificate must state what was tested", async () => {
    const fixture = await release({ environment: false })
    await assert.rejects(emit(fixture), /pg guarantee evidence has no environment\.runtime/)
  })

  it("states the migrations the evidence observed, and refuses evidence with none", async () => {
    const fixture = await release({ observe: false })
    await assert.rejects(emit(fixture), /pg guarantee evidence has no observed migration state/)
  })

  it("refuses evidence whose observed migrations differ from the shipped files (missing, extra or reordered)", async () => {
    await assert.rejects(emit(await release({ migration: { pg: ["base/0001_baseline"] } })), /pg guarantee evidence observed migrations \[base\/0001_baseline\] but the build ships \[base\/0001_baseline, jobs\/0001_baseline\]/)
    await assert.rejects(emit(await release({ migration: { mysql: ["base/0001_baseline", "jobs/0001_baseline", "jobs/0002_extra"] } })), /mysql guarantee evidence observed migrations/)
    await assert.rejects(emit(await release({ migration: { d1: ["jobs/0001_baseline", "base/0001_baseline"] } })), /d1 guarantee evidence observed migrations/)
  })

  it("refuses evidence that does not report the migrations as required-and-applied", async () => {
    await assert.rejects(emit(await release({ migration: { state: "pending" } })), /reports migration state "pending", not required-and-applied/)
  })

  it("refuses evidence from a different adapter build than the one being certified", async () => {
    const fixture = await release({ build: { pg: "f".repeat(64) } })
    await assert.rejects(emit(fixture), /pg guarantee evidence ran adapter build/)
  })

  it("refuses a build whose dist no longer matches the build id it was given", async () => {
    const fixture = await release()
    await writeFile(join(fixture.root, "packages/adapters/dist/drizzle-pg/index.js"), "export const pg = 2\n")
    await assert.rejects(emit(fixture), /pg dist\/ no longer matches its build id: rebuild/)
  })

  it("refuses a release summary that did not pass, or a package version that differs from the release", async () => {
    const fixture = await release()
    await assert.rejects(emit(fixture, { release: { ...fixture.summary, status: "failed" } }), /not passed/)
    await assert.rejects(emit(fixture, { release: { ...fixture.summary, frameworkVersion: "9.9.9" } }), /is version 0\.4\.4, but the release is 9\.9\.9/)
  })

  it("refuses a framework source revision that is not a git commit", async () => {
    const fixture = await release()
    await assert.rejects(emit(fixture, { frameworkSourceRevision: "main" }), /not a git commit/)
  })

  it("builds without writing when write is false", async () => {
    const fixture = await release()
    const result = await emit(fixture, { write: false })
    assert.equal(result.sets.length, 3)
    await assert.rejects(access(join(fixture.root, "packages/adapters/dist/certificates/pg.json")))
  })
})
