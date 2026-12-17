import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, describe, it } from "node:test"
import { PUBLIC_REGISTRY, normalizeRegistry, publishViolations } from "./assertPublicRegistry.mjs"

const roots = []
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
})

const BUILD_ID = "b".repeat(64)
const GOOD_ENV = Object.freeze({ npm_config_registry: `${PUBLIC_REGISTRY}/` })

function manifest(name, overrides = {}) {
  const base = {
    name,
    version: "0.4.0",
    license: "MIT",
    publishConfig: { access: "public", provenance: true },
  }
  return { ...base, ...overrides }
}

/** A package directory with a package.json; adapters also get dist/certificates and build modules unless `certificates` is false. */
async function packageRoot(json, { certificates = true, buildId = BUILD_ID, certificateOverrides = {} } = {}) {
  const root = await mkdtemp(join(tmpdir(), "assert-registry-"))
  roots.push(root)
  await writeFile(join(root, "package.json"), JSON.stringify(json, null, 2))
  if (json.name === "@xonava/adapters" && certificates) {
    await mkdir(join(root, "dist", "certificates"), { recursive: true })
    for (const [adapter, directory] of [["pg", "drizzle-pg"], ["mysql", "drizzle-mysql"], ["d1", "drizzle-d1"]]) {
      await mkdir(join(root, "dist", directory), { recursive: true })
      await writeFile(join(root, "dist", directory, "buildId.js"), `export const ADAPTER_BUILD_ID = "${buildId}"\n`)
      const set = {
        schema: "framework.certificate-set",
        adapter: { packageName: `@xonava/adapters/${directory}`, packageVersion: json.version, adapterBuildId: buildId },
        certifications: [],
        ...(certificateOverrides[adapter] ?? {}),
      }
      await writeFile(join(root, "dist", "certificates", `${adapter}.json`), JSON.stringify(set))
    }
  }
  return root
}

describe("assertPublicRegistry", () => {
  it("allows a core package that targets the public registry", async () => {
    const root = await packageRoot(manifest("@xonava/core"))
    assert.deepEqual(await publishViolations({ packageRoot: root, env: GOOD_ENV }), [])
  })

  it("allows a publish with no registry named, which is npm's default", async () => {
    assert.deepEqual(await publishViolations({ packageRoot: await packageRoot(manifest("@xonava/core")), env: {} }), [])
    assert.deepEqual(await publishViolations({ packageRoot: await packageRoot(manifest("@xonava/core")), env: { npm_config_registry: "" } }), [])
  })

  it("allows a testing package whose scope registry is the public one", async () => {
    const root = await packageRoot(manifest("@xonava/testing"))
    assert.deepEqual(await publishViolations({ packageRoot: root, env: { ...GOOD_ENV, "npm_config_@xonava:registry": PUBLIC_REGISTRY } }), [])
  })

  it("refuses a publish that names GitHub Packages", async () => {
    const root = await packageRoot(manifest("@xonava/core"))
    const violations = await publishViolations({ packageRoot: root, env: { npm_config_registry: "https://npm.pkg.github.com/" } })
    assert.equal(violations.length, 1)
    assert.match(violations[0], /must be https:\/\/registry\.npmjs\.org/)
  })

  it("checks an upper-case NPM_CONFIG_REGISTRY as well", async () => {
    const root = await packageRoot(manifest("@xonava/core"))
    assert.deepEqual(await publishViolations({ packageRoot: root, env: { NPM_CONFIG_REGISTRY: PUBLIC_REGISTRY } }), [])
    const violations = await publishViolations({ packageRoot: root, env: { ...GOOD_ENV, NPM_CONFIG_REGISTRY: "https://example.test" } })
    assert.equal(violations.length, 1)
  })

  it("refuses when the scoped @xonava registry points elsewhere", async () => {
    const root = await packageRoot(manifest("@xonava/core"))
    const violations = await publishViolations({ packageRoot: root, env: { ...GOOD_ENV, "npm_config_@xonava:registry": "https://example.test/" } })
    assert.equal(violations.length, 1)
    assert.match(violations[0], /@xonava:registry/)
  })

  it("refuses a publishConfig registry other than npmjs.org", async () => {
    const root = await packageRoot(manifest("@xonava/core", { publishConfig: { access: "public", provenance: true, registry: "https://npm.pkg.github.com" } }))
    const violations = await publishViolations({ packageRoot: root, env: GOOD_ENV })
    assert.equal(violations.length, 1)
    assert.match(violations[0], /publishConfig\.registry/)
  })

  it("refuses a package without public access or provenance", async () => {
    const json = manifest("@xonava/core")
    delete json.publishConfig
    const violations = await publishViolations({ packageRoot: await packageRoot(json), env: GOOD_ENV })
    assert.equal(violations.length, 2)
    assert.ok(violations.some(violation => /access/.test(violation)))
    assert.ok(violations.some(violation => /provenance/.test(violation)))
  })

  it("refuses a package that is still private", async () => {
    const violations = await publishViolations({ packageRoot: await packageRoot(manifest("@xonava/core", { private: true })), env: GOOD_ENV })
    assert.ok(violations.some(violation => /"private": true/.test(violation)))
  })

  it("refuses a package whose license is not MIT", async () => {
    const violations = await publishViolations({ packageRoot: await packageRoot(manifest("@xonava/core", { license: "UNLICENSED" })), env: GOOD_ENV })
    assert.equal(violations.length, 1)
    assert.match(violations[0], /license is "UNLICENSED"/)
  })

  it("refuses adapters without their certificate sets", async () => {
    const violations = await publishViolations({ packageRoot: await packageRoot(manifest("@xonava/adapters"), { certificates: false }), env: GOOD_ENV })
    assert.equal(violations.length, 3)
    for (const adapter of ["pg", "mysql", "d1"]) assert.ok(violations.some(violation => violation.includes(`${adapter}.json is missing`)))
  })

  it("allows adapters whose certificate sets match the build", async () => {
    assert.deepEqual(await publishViolations({ packageRoot: await packageRoot(manifest("@xonava/adapters")), env: GOOD_ENV }), [])
  })

  it("refuses adapter certificates emitted for a different build id", async () => {
    const root = await packageRoot(manifest("@xonava/adapters"), { certificateOverrides: { pg: { adapter: { packageName: "@xonava/adapters/drizzle-pg", packageVersion: "0.4.0", adapterBuildId: "c".repeat(64) } } } })
    const violations = await publishViolations({ packageRoot: root, env: GOOD_ENV })
    assert.equal(violations.length, 1)
    assert.match(violations[0], /pg\.json was emitted for build/)
  })

  it("refuses adapter certificates emitted for a different package version", async () => {
    const root = await packageRoot(manifest("@xonava/adapters"), { certificateOverrides: { d1: { adapter: { packageName: "@xonava/adapters/drizzle-d1", packageVersion: "0.3.0", adapterBuildId: BUILD_ID } } } })
    const violations = await publishViolations({ packageRoot: root, env: GOOD_ENV })
    assert.equal(violations.length, 1)
    assert.match(violations[0], /d1\.json was emitted for version/)
  })

  it("normalizes only a trailing slash on registry URLs", () => {
    assert.equal(normalizeRegistry("https://registry.npmjs.org/"), PUBLIC_REGISTRY)
    assert.equal(normalizeRegistry("  https://registry.npmjs.org  "), PUBLIC_REGISTRY)
    assert.equal(normalizeRegistry("https://registry.npmjs.org.evil.test"), "https://registry.npmjs.org.evil.test")
    assert.equal(normalizeRegistry(undefined), undefined)
  })
})
