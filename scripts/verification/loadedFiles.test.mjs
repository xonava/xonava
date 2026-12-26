import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { budgetFailures, coreSources, indexImportFailures, loadedCounts, loadedFiles, moduleGraph, publicEntries, BUDGET_FILE } from "./loadedFiles.mjs"
import { STANDALONE_BUNDLES, bundledFiles, foreignDomainFailures } from "./standaloneBundles.mjs"

const root = fileURLToPath(new URL("../..", import.meta.url))
const coreRoot = join(root, "packages/core/src")
const at = (path) => resolve("/core", path)
const tree = (files) => new Map(Object.entries(files).map(([path, source]) => [at(path), source]))

const files = {
  "domain/index.ts": `export * from "./errors"\nexport * from "./scope"`,
  "domain/errors.ts": `export class Refused {}`,
  "domain/scope.ts": `import { Refused } from "./errors.js"\nexport const scope = Refused`,
  "cache/index.ts": `export * from "./cache"`,
  "cache/cache.ts": `import { Refused } from "../domain/errors"\nimport type { scope } from "../domain/scope"\nexport const cache = Refused`,
}

test("counts what Node loads: type imports are free, a .js ending and an inline type import are not", () => {
  const { runtime } = moduleGraph(tree(files))
  assert.deepEqual([...loadedFiles(runtime, at("cache/index.ts")).keys()], [at("cache/index.ts"), at("cache/cache.ts"), at("domain/errors.ts")])
  assert.equal(loadedFiles(runtime, at("cache/index.ts")).get(at("domain/errors.ts")), at("cache/cache.ts"))
  assert.equal(loadedFiles(runtime, at("domain/scope.ts")).size, 2)
  const inline = moduleGraph(tree({ ...files, "cache/cache.ts": `import { type scope } from "../domain/scope"` })).runtime
  assert.equal(loadedFiles(inline, at("cache/index.ts")).size, 4)
})

test("refuses a domain that imports another domain's index", () => {
  const seeded = { ...files, "cache/cache.ts": `import { Refused } from "../domain"\nexport const cache = Refused` }
  const entries = [["./cache", at("cache/index.ts")]]
  const before = loadedCounts(moduleGraph(tree(files)).runtime, entries)
  const { runtime, complete } = moduleGraph(tree(seeded))
  const counts = loadedCounts(runtime, entries)
  assert.deepEqual([before, counts], [{ "./cache": 3 }, { "./cache": 5 }])
  assert.deepEqual(budgetFailures(before, before), [])
  assert.match(budgetFailures(counts, before).join(), /^core import \.\/cache loads 5 files, its budget is 3\. See which file asks for each with "node scripts\/verification\/loadedFiles\.mjs \.\/cache"/)
  assert.deepEqual(indexImportFailures(moduleGraph(tree(files)).complete, at("")), [])
  assert.deepEqual(indexImportFailures(complete, at("")), ["cache/cache.ts imports the whole of domain: import the file that declares the name"])
  const typeOnly = moduleGraph(tree({ ...files, "cache/cache.ts": `import type { scope } from "../domain/index.js"` })).complete
  assert.equal(indexImportFailures(typeOnly, at("")).length, 1)
})

test("an index may use its own subfolders, and an index that imports nothing is a plain file", () => {
  const { complete } = moduleGraph(tree({ "entity/index.ts": `export * from "./scalars/index"`, "entity/scalars/index.ts": `export const scalar = 1`, "persistence/provider.ts": `import { scalar } from "../entity/scalars"` }))
  assert.deepEqual(indexImportFailures(complete, at("")), [])
})

test("refuses an import without a budget and a budget without an import", () => {
  assert.match(budgetFailures({ "./new": 1 }, {}).join(), /\.\/new has no loaded-files budget/)
  assert.match(budgetFailures({}, { "./old": 1 }).join(), /names \.\/old, which is not a core import/)
})

test("the committed core is within its budget, and one whole-domain import breaks it", async () => {
  const entries = publicEntries(JSON.parse(await readFile(join(root, "packages/core/package.json"), "utf8")), coreRoot)
  const budget = JSON.parse(await readFile(join(root, BUDGET_FILE), "utf8"))
  const sources = await coreSources(coreRoot)
  assert.deepEqual(budgetFailures(loadedCounts(moduleGraph(sources).runtime, entries), budget), [])
  const seeded = join(coreRoot, "rate-limit/rateLimit.ts")
  sources.set(seeded, `import "../domain/index"\n${sources.get(seeded)}`)
  assert.match(budgetFailures(loadedCounts(moduleGraph(sources).runtime, entries), budget).join("\n"), /\.\/rate-limit loads \d+ files, its budget is \d+\b/)
})

test("a standalone bundle that pulls in another domain, or nothing, is refused", async () => {
  const good = await bundledFiles(`import { enforceRateLimit } from "@xonava/core/rate-limit"\nexport const x = enforceRateLimit`, coreRoot)
  assert.deepEqual(foreignDomainFailures("rate-limit", good, STANDALONE_BUNDLES["rate-limit"]), [])
  const seeded = await bundledFiles(`import { enforceRateLimit } from "@xonava/core/rate-limit"\nimport { CacheService } from "@xonava/core/cache"\nexport const x = [enforceRateLimit, CacheService]`, coreRoot)
  assert.match(foreignDomainFailures("rate-limit", seeded, STANDALONE_BUNDLES["rate-limit"]).join("\n"), /the rate-limit bundle contains cache\/cache\.ts, which belongs to another domain/)
  // A single allowed file does not open its folder.
  const outbox = [`import { deliverOutboxMessage } from "@xonava/core/events"`, `export const x = [deliverOutboxMessage`]
  assert.deepEqual(foreignDomainFailures("outbox", await bundledFiles(`${outbox[0]}\n${outbox[1]}]`, coreRoot), STANDALONE_BUNDLES.outbox), [])
  const jobs = await bundledFiles(`${outbox[0]}\nimport { createJobRegistry } from "@xonava/core/execution"\n${outbox[1]}, createJobRegistry]`, coreRoot)
  assert.match(foreignDomainFailures("outbox", jobs, STANDALONE_BUNDLES.outbox).join("\n"), /the outbox bundle contains execution\/jobRegistry\.ts/)
  assert.deepEqual(foreignDomainFailures("empty", await bundledFiles(`export const x = 1`, coreRoot), []), ["the empty bundle contains no core code, so it proves nothing"])
})
