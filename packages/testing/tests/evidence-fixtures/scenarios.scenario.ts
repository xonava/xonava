// Scenario fixtures for tests/conformanceEvidenceVitest.test.ts. Each run is a separate vitest process selected by
// EVIDENCE_SCENARIO, so these files are excluded from the normal suite (see vitest.scenario.config.ts).
import { afterAll, afterEach, expect, it as vitestIt, onTestFinished } from "vitest"
import { writeFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { ConformanceEvidenceTracker } from "../../src/conformance/guaranteeEvidence.js"

const scenario = process.env.EVIDENCE_SCENARIO ?? "control"
const evidence = new ConformanceEvidenceTracker({
  adapter: "scenario",
  suite: "scenario-suite",
  sourceFile: fileURLToPath(import.meta.url),
  guarantees: ["audit.atomic"],
})
const it = evidence.wrap(vitestIt)

if (scenario === "after-each-failure") {
  afterEach(() => {
    throw new Error("afterEach hook failed after the body passed")
  })
}

it("tracked passes", () => {
  expect(1).toBe(1)
})

if (scenario === "expect-soft") {
  it("soft failure", () => {
    expect.soft(1).toBe(2)
  })
}

if (scenario === "expect-assertions") {
  it("assertion count mismatch", () => {
    expect.assertions(2)
    expect(1).toBe(1)
  })
}

if (scenario === "on-test-finished") {
  it("finish hook throws", () => {
    onTestFinished(() => {
      throw new Error("onTestFinished failed after the body passed")
    })
  })
}

if (scenario === "untracked") {
  // Raw vitest `it`: the tracker never sees this test.
  vitestIt("untracked raw test", () => {
    expect(1).toBe(1)
  })
}

afterAll(async ({}, suite) => {
  // The spawning test reads this file to check the reasons, not only the absence of evidence.
  const result = await evidence.finish(suite, async () => ({ engine: "fixture", version: "1" }))
  await writeFile(process.env.EVIDENCE_RESULT_FILE ?? "/dev/null", `${JSON.stringify(result)}\n`, "utf8")
})
