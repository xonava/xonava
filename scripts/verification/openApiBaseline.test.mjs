/**
 * Tests for the OpenAPI baseline check (run by `npm run test:verification`, after `npm run build`): the comparison helper and the script
 * that CI runs. A breaking change must fail until the baseline is updated; an updated baseline must pass.
 */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { after, before, describe, it } from "node:test"
import { fileURLToPath } from "node:url"
import { compareWithBaseline, serializeDocument } from "./openApiBaseline.mjs"
import { generateFixtureDocument } from "./openApiFixture.mjs"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const script = join(root, "scripts/verification/verifyOpenApiBaseline.mjs")
const library = await import(new URL("../../packages/adapters/dist/openapi/index.js", import.meta.url).href)
const clone = (value) => JSON.parse(JSON.stringify(value))

describe("compareWithBaseline", () => {
  const document = generateFixtureDocument(library)

  it("passes when the baseline holds exactly the generated document", () => {
    assert.deepEqual(compareWithBaseline(serializeDocument(document), clone(document), library), { ok: true, breaking: 0, additive: 0, report: "" })
  })

  it("fails a removed operation as breaking and names it", () => {
    const baseline = clone(document)
    const next = clone(document)
    delete next.paths["/orders"].post
    const result = compareWithBaseline(serializeDocument(baseline), next, library)
    assert.equal(result.ok, false)
    assert.ok(result.breaking >= 1)
    assert.match(result.report, /breaking change/)
    assert.match(result.report, /BREAKING operation-removed at paths\.\/orders\.post/)
    assert.match(result.report, /--update-baseline/)
  })

  it("fails a request field made required and a security alternative removed", () => {
    const baseline = clone(document)
    baseline.paths["/catalog"].get.security = [{ session: [] }, { other: [] }]
    const next = clone(document)
    const schema = next.components.schemas.orderCreateInput
    schema.properties.extra = { type: "string" }
    schema.required = [...(schema.required ?? []), "extra"]
    const result = compareWithBaseline(serializeDocument(baseline), next, library)
    assert.equal(result.ok, false)
    assert.match(result.report, /BREAKING required-property-added/)
    assert.match(result.report, /BREAKING security-alternative-removed/)
  })

  it("fails an additive change too, so the baseline never falls behind, without calling it breaking", () => {
    const next = clone(document)
    next.paths["/health"] = { get: { responses: { 200: { description: "ok" } } } }
    const result = compareWithBaseline(serializeDocument(document), next, library)
    assert.equal(result.ok, false)
    assert.equal(result.breaking, 0)
    assert.equal(result.additive, 1)
    assert.match(result.report, /additive change\(s\) are not in the committed baseline/)
    assert.doesNotMatch(result.report, /BREAKING/)
  })

  it("fails a metadata-only difference", () => {
    const next = clone(document)
    next.info.description = "A different description"
    const result = compareWithBaseline(serializeDocument(document), next, library)
    assert.equal(result.ok, false)
    assert.match(result.report, /only in metadata/)
  })

  it("fails an unparseable baseline", () => {
    const result = compareWithBaseline("{ not json", clone(document), library)
    assert.equal(result.ok, false)
    assert.match(result.report, /not valid JSON/)
  })
})

describe("verifyOpenApiBaseline.mjs", () => {
  let directory
  before(async () => { directory = await mkdtemp(join(tmpdir(), "openapi-baseline-")) })
  after(async () => { await rm(directory, { recursive: true, force: true }) })

  const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: "utf8" })
  const file = (name) => join(directory, name)

  it("passes against the committed baseline", () => {
    const result = run()
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /matches the committed baseline/)
  })

  it("the committed baseline is the fixture document", async () => {
    const committed = await readFile(join(root, "docs/governance/openapi-baseline.json"), "utf8")
    assert.equal(committed, serializeDocument(generateFixtureDocument(library)))
  })

  it("fails an undeclared breaking change and passes once the baseline is updated in the same change", async () => {
    const baseline = file("baseline.json")
    const current = file("current.json")
    const document = generateFixtureDocument(library)
    await writeFile(baseline, serializeDocument(document))
    const removed = clone(document)
    delete removed.paths["/orders/{id}"].delete
    await writeFile(current, serializeDocument(removed))

    const failed = run("--baseline", baseline, "--document", current)
    assert.equal(failed.status, 1)
    assert.match(failed.stderr, /BREAKING operation-removed/)

    const updated = run("--baseline", baseline, "--document", current, "--update-baseline")
    assert.equal(updated.status, 0, updated.stderr)
    assert.equal(await readFile(baseline, "utf8"), serializeDocument(removed))
    const passed = run("--baseline", baseline, "--document", current)
    assert.equal(passed.status, 0, passed.stderr)
  })

  it("fails when the baseline is missing, and says how to create it", () => {
    const result = run("--baseline", file("missing.json"))
    assert.equal(result.status, 1)
    assert.match(result.stderr, /missing; run with --update-baseline/)
  })

  it("rejects unknown options and options without a value", () => {
    assert.equal(run("--nope").status, 2)
    assert.equal(run("--baseline").status, 2)
  })
})
