import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, describe, it } from "node:test"
import { adapterBuildFiles, computeAdapterBuildId, writeBuildModule } from "./adapterBuild.mjs"
import { ADAPTER_PROFILES } from "./adapterProfiles.mjs"
import { writeAdapterBuildIds } from "./writeAdapterBuildIds.mjs"

const roots = []
async function put(root, path, text) {
  await mkdir(join(root, path, ".."), { recursive: true })
  await writeFile(join(root, path), text)
}
const profile = { ...ADAPTER_PROFILES.pg, packageName: "@test/pg", directory: "pg", entries: ["pg/index"], migrations: "postgres" }

async function fixture(files) {
  const root = await mkdtemp(join(tmpdir(), "adapter-build-"))
  roots.push(root)
  for (const [path, text] of Object.entries(files)) {
    const file = join(root, path)
    await mkdir(join(file, ".."), { recursive: true })
    await writeFile(file, text)
  }
  return root
}

const base = {
  "package.json": JSON.stringify({ name: "@test/adapters", version: "1.2.3" }),
  "dist/pg/index.js": 'export * from "./repo.js"\nexport * from "../shared/index.js"\n',
  "dist/pg/index.d.ts": 'export * from "./repo.js"\n',
  "dist/pg/repo.js": 'export const repo = 1\nconst lazy = import("../shared/extra.js")\n',
  "dist/pg/repo.d.ts": "export declare const repo: 1\n",
  "dist/shared/index.js": "export const shared = 2\n",
  "dist/shared/extra.js": "export const extra = 3\n",
  "dist/other/unrelated.js": "export const unrelated = 4\n",
  "migrations/postgres/base/0001_baseline.sql": "CREATE TABLE t();\n",
  "migrations/mysql/base/0001_baseline.sql": "CREATE TABLE m();\n",
}

after(async () => { for (const root of roots) await rm(root, { recursive: true, force: true }) })

describe("adapter build file set", () => {
  it("follows the relative-import closure of the entries and adds the dialect migrations, sorted", async () => {
    const root = await fixture(base)
    assert.deepEqual(await adapterBuildFiles(root, profile), [
      "dist/pg/index.d.ts",
      "dist/pg/index.js",
      "dist/pg/repo.d.ts",
      "dist/pg/repo.js",
      "dist/shared/extra.js",
      "dist/shared/index.js",
      "migrations/postgres/base/0001_baseline.sql",
    ])
  })

  it("never includes files outside the closure, the other dialects, or the generated and certificate files", async () => {
    const root = await fixture({ ...base, "dist/pg/buildId.js": "export const x = 1\n", "dist/certificates/pg.json": "{}\n" })
    const files = await adapterBuildFiles(root, profile)
    assert.equal(files.some(file => file.includes("unrelated") || file.includes("mysql") || file.includes("buildId") || file.includes("certificates")), false)
  })

  it("refuses a closure that reaches the generated build id module", async () => {
    const root = await fixture({ ...base, "dist/pg/repo.js": 'export const repo = 1\nexport * from "./buildId.js"\n', "dist/pg/buildId.js": "export const ADAPTER_BUILD_ID = 'x'\n" })
    await assert.rejects(adapterBuildFiles(root, profile), /must not be part of the build id/)
  })

  it("fails on an unresolvable relative import rather than silently dropping it", async () => {
    const root = await fixture({ ...base, "dist/pg/repo.js": 'import "./missing.js"\n' })
    await assert.rejects(adapterBuildFiles(root, profile), /cannot resolve relative import \.\/missing\.js/)
  })

  it("fails when the adapter has not been built", async () => {
    const root = await fixture({ "package.json": "{}", "migrations/postgres/0001.sql": "x" })
    await assert.rejects(adapterBuildFiles(root, profile), /no built entry under dist/)
  })
})

describe("adapter build id", () => {
  it("is deterministic, and changes when any byte in the set changes", async () => {
    const root = await fixture(base)
    const first = await computeAdapterBuildId(root, profile)
    assert.match(first.buildId, /^[a-f0-9]{64}$/)
    assert.equal((await computeAdapterBuildId(root, profile)).buildId, first.buildId)
    await writeFile(join(root, "dist/shared/extra.js"), "export const extra = 30\n")
    assert.notEqual((await computeAdapterBuildId(root, profile)).buildId, first.buildId)
  })

  it("ignores the generated module, the certificates, and files outside the set", async () => {
    const root = await fixture(base)
    const before = (await computeAdapterBuildId(root, profile)).buildId
    await put(root, "dist/pg/buildId.js", "export const ADAPTER_BUILD_ID = 'anything'\n")
    await put(root, "dist/certificates/pg.json", "{}\n")
    await put(root, "dist/other/unrelated.js", "export const unrelated = 99\n")
    await put(root, "migrations/mysql/base/0001_baseline.sql", "CHANGED\n")
    assert.equal((await computeAdapterBuildId(root, profile)).buildId, before)
  })

  it("binds the package name, so two adapters over the same bytes differ", async () => {
    const root = await fixture(base)
    const other = { ...profile, packageName: "@test/other" }
    assert.notEqual((await computeAdapterBuildId(root, other)).buildId, (await computeAdapterBuildId(root, profile)).buildId)
  })

  it("writes a generated module exposing the package name and build id, excluded from the digest", async () => {
    const root = await fixture(base)
    const { buildId } = await computeAdapterBuildId(root, profile)
    await writeBuildModule(root, profile, buildId, "1.2.3")
    const text = await readFile(join(root, "dist/pg/buildId.js"), "utf8")
    assert.match(text, /export const ADAPTER_PACKAGE_NAME = "@test\/pg"/)
    assert.match(text, new RegExp(`export const ADAPTER_BUILD_ID = "${buildId}"`))
    assert.equal((await computeAdapterBuildId(root, profile)).buildId, buildId)
  })
})

describe("writeAdapterBuildIds", () => {
  it("fails loudly when an adapter's sources are missing, rather than writing an empty id", async () => {
    const root = await fixture({ "package.json": JSON.stringify({ name: "@xonava/adapters", version: "0.0.1" }) })
    await assert.rejects(writeAdapterBuildIds(root), /no built entry under dist/)
  })
})
