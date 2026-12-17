import assert from "node:assert/strict"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { lowRuns, scanDifferentialRuns } from "./differentialRuns.mjs"

test("a property at or above the minimum passes", () => {
  assert.deepEqual(lowRuns("forAll('p', g, f, { runs: 50 })\nforAllAsync('q', g, f, { runs: 1_000 })", "a.ts", 50), [])
})

test("a property below the minimum is reported with its line", () => {
  assert.deepEqual(lowRuns("const x = 1\nawait forAllAsync('p', g, f, { runs: 40, describe })", "a.ts", 50), ["a.ts:2: runs 40"])
})

test("a ?? fallback literal is checked", () => {
  assert.deepEqual(lowRuns("forAll('p', g, f, { runs: driver.lifecycleRuns ?? 30 })", "a.ts", 50), ["a.ts:1: runs 30"])
})

test("a file without a property is ignored, and a variable is not checked", () => {
  assert.deepEqual(lowRuns("const report = { runs: 3 }", "a.ts", 50), [])
  assert.deepEqual(lowRuns("forAll('p', g, f, { runs: RUNS })", "a.ts", 50), [])
})

test("the scan covers differential directories and skips the harness and its tests", async () => {
  const root = await mkdtemp(join(tmpdir(), "diffruns-"))
  const dir = join(root, "packages/core/src/__tests__/differential")
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, "low.differential.test.ts"), "forAll('p', g, f, { runs: 10 })")
  await writeFile(join(dir, "harness.test.ts"), "forAll('p', g, f, { runs: 5 })")
  await writeFile(join(dir, "harness.ts"), "export function forAll() {} const o = { runs: 1 }")
  const found = await scanDifferentialRuns(root, 50)
  await rm(root, { recursive: true, force: true })
  assert.deepEqual(found, ["packages/core/src/__tests__/differential/low.differential.test.ts:1: runs 10"])
})
