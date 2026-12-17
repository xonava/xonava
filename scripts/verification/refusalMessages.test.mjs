import assert from "node:assert/strict"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { REFUSAL_CLASSES, OUTCOME_CLASSES, declaredErrorClasses, messageProblem, scanSites, sourceFiles, violations } from "./refusalMessages.mjs"

async function project(source) {
  const root = await mkdtemp(join(tmpdir(), "refusals-"))
  await mkdir(join(root, "packages/core/src"), { recursive: true })
  await writeFile(join(root, "packages/core/src/sample.ts"), source)
  const files = await sourceFiles(root)
  const result = violations(await scanSites(root, files), await declaredErrorClasses(files))
  await rm(root, { recursive: true, force: true })
  return result
}

test("a message with what, why and a Fix clause passes", () => {
  assert.equal(messageProblem('Entity "a" has no version field, so updates could overwrite each other. Fix: declare entity.versionField.'), null)
})

test("a message without a Fix clause or a requirement fails", () => {
  assert.match(messageProblem('Entity "a" is invalid'), /names no change/)
  assert.match(messageProblem("Fix: do it now"), /names too little/)
})

test("a one-sentence requirement passes", () => {
  assert.equal(messageProblem("maxAttempts must be a positive integer"), null)
})

test("a refusal without a Fix clause is reported, a compliant one is not", async () => {
  const found = await project(`
    throw new ConfigurationError("The widget is broken")
    throw new ConfigurationError(\`Operation \${key} refused: it has no authorizer, so anyone could call it. Fix: declare authorize.\`)
  `)
  assert.equal(found.length, 1)
  assert.match(found[0].text, /widget is broken/)
})

test("a default message and a dynamic message are reported", async () => {
  const found = await project(`
    throw new ConfigurationError()
    throw new ConfigurationError(message)
  `)
  assert.equal(found.length, 2)
})

test("a message built from a constant or a helper is checked", async () => {
  const found = await project(`
    const TEXT = "Operation refused: it has no authorizer, so anyone could call it. Fix: declare authorize."
    const BAD = "Operation refused"
    function helper(a: string) { return \`Port \${a} refused: it is unbound. Fix: bind it.\` }
    function badHelper() { return "nope" }
    throw new ConfigurationError(TEXT)
    throw new ConfigurationError(BAD)
    throw new ConfigurationError(helper("x"))
    throw new ConfigurationError(badHelper())
  `)
  assert.equal(found.length, 2)
})

test("every branch of a message chosen from a constant record is checked", async () => {
  const found = await project(`
    const FIX = Object.freeze({ a: "bind it now", b: "x" })
    throw new ConfigurationError(\`Read refused: it is unproven here. Fix: \${FIX[reason]}\`)
  `)
  assert.equal(found.length, 1)
})

test("an interpolated tenant identifier, token or secret is reported", async () => {
  const found = await project(`
    throw new TenantScopeViolationError(\`Write refused: tenant \${tenantId} is wrong. Fix: use the right tenant.\`)
    throw new ConfigurationError(\`Auth refused: bad \${apiToken}. Fix: rotate it please.\`)
    throw new TenantScopeViolationError(\`Update refused: field \${tenantField} is assigned by the framework. Fix: remove it.\`)
  `)
  assert.equal(found.filter((f) => /interpolates/.test(f.text)).length, 2)
})

test("an outcome class keeps its fixed message", async () => {
  assert.deepEqual(await project(`throw new ForbiddenError("Forbidden")`), [])
})

test("an unclassified error class is reported until it is classified", async () => {
  const found = await project(`export class BrandNewError extends Error {}`)
  assert.equal(found.length, 1)
  assert.match(found[0].text, /BrandNewError/)
})

test("the refusal and outcome classes do not overlap", () => {
  for (const name of REFUSAL_CLASSES) assert.equal(OUTCOME_CLASSES.has(name), false, name)
})

test("a same-file helper that throws its parameter is checked at its call sites", async () => {
  const found = await project(`
    function fail(message: string): never { throw new ConfigurationError(message) }
    fail("The widget is broken")
    fail(\`Operation \${key} refused: it has no authorizer, so anyone could call it. Fix: declare authorize.\`)
  `)
  assert.equal(found.length, 1)
  assert.match(found[0].text, /widget is broken/)
})

test("a message forwarded from another error is not re-checked, but its fallback is", async () => {
  const found = await project(`
    try { run() } catch (error) {
      throw new ConfigurationError(error instanceof Error ? error.message : "Run failed")
      throw new ConfigurationError(inner.message)
    }
  `)
  assert.equal(found.length, 1)
  assert.match(found[0].text, /Run failed/)
})

test("a class that composes its own message is checked at its super call", async () => {
  const found = await project(`
    export class D1BatchLimitExceededError extends Error {
      constructor(details: { limit: string }) { super(\`D1 atomic batch exceeds \${details.limit}\`) }
    }
    throw new D1BatchLimitExceededError({ limit: "maxBatchItems" })
  `)
  assert.equal(found.length, 1)
  assert.match(found[0].text, /exceeds/)
})
