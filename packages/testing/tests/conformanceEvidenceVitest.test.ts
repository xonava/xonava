import { spawnSync } from "node:child_process"
import { access, mkdtemp, readFile, rm } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { afterAll, describe, expect, it } from "vitest"

// Each scenario runs a real vitest process over tests/evidence-fixtures/scenarios.scenario.ts, so these checks use
// vitest's own task results rather than a simulation of them.
const packageRoot = resolve(import.meta.dirname, "..")
const evidenceRoot = resolve(packageRoot, "../../artifacts/framework-conformance")
const vitestEntry = resolve(createRequire(import.meta.url).resolve("vitest/package.json"), "..", "vitest.mjs")
const config = resolve(import.meta.dirname, "evidence-fixtures", "vitest.scenario.config.ts")
const scratch = await mkdtemp(resolve(tmpdir(), "xonava-evidence-scenarios-"))
const runIds: string[] = []

afterAll(async () => {
  await rm(scratch, { recursive: true, force: true })
  for (const runId of runIds) await rm(resolve(evidenceRoot, runId), { recursive: true, force: true })
})

async function exists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false)
}

async function runScenario(scenario: string) {
  const runId = `scenario-${process.pid}-${scenario}`
  runIds.push(runId)
  const resultFile = resolve(scratch, `${scenario}.json`)
  // Strip the outer worker's VITEST* variables so the child runs as its own vitest process.
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("VITEST")))
  const child = spawnSync(process.execPath, [vitestEntry, "run", "--config", config], {
    cwd: packageRoot,
    encoding: "utf8",
    timeout: 120_000,
    env: {
      ...inherited,
      EVIDENCE_SCENARIO: scenario,
      EVIDENCE_RESULT_FILE: resultFile,
      FRAMEWORK_CONFORMANCE_RUN_ID: runId,
      FRAMEWORK_CONFORMANCE_PHASE: "f2",
    },
  })
  const evidencePath = resolve(evidenceRoot, runId, "f2", "scenario-guarantees.json")
  return {
    status: child.status,
    output: `${child.stdout}${child.stderr}`,
    evidencePath,
    evidencePresent: await exists(evidencePath),
    result: await readFile(resultFile, "utf8").then((text) => JSON.parse(text) as unknown, () => undefined),
  }
}

describe("conformance evidence against vitest's own results", () => {
  it("writes proven evidence when every test passes (control for the scenarios below)", { timeout: 120_000 }, async () => {
    const run = await runScenario("control")
    expect(run.status, run.output).toBe(0)
    expect(run.result).toEqual({ status: "proven", path: run.evidencePath, assertions: 1 })
    expect(run.evidencePresent).toBe(true)
  })

  it("withholds evidence when an afterEach hook fails after the body passed", { timeout: 120_000 }, async () => {
    const run = await runScenario("after-each-failure")
    expect(run.status).not.toBe(0)
    expect(run.result).toEqual({ status: "not-proven", reasons: ["vitest reports fail: tracked passes"] })
    expect(run.evidencePresent).toBe(false)
  })

  it("withholds evidence when expect.soft fails inside a tracked test", { timeout: 120_000 }, async () => {
    const run = await runScenario("expect-soft")
    expect(run.status).not.toBe(0)
    expect(run.result).toEqual({ status: "not-proven", reasons: ["vitest reports fail: soft failure"] })
    expect(run.evidencePresent).toBe(false)
  })

  it("withholds evidence when expect.assertions does not match the count taken", { timeout: 120_000 }, async () => {
    const run = await runScenario("expect-assertions")
    expect(run.status).not.toBe(0)
    expect(run.result).toEqual({ status: "not-proven", reasons: ["vitest reports fail: assertion count mismatch"] })
    expect(run.evidencePresent).toBe(false)
  })

  it("withholds evidence when an onTestFinished hook throws after the body passed", { timeout: 120_000 }, async () => {
    const run = await runScenario("on-test-finished")
    expect(run.status).not.toBe(0)
    expect(run.result).toEqual({ status: "not-proven", reasons: ["vitest reports fail: finish hook throws"] })
    expect(run.evidencePresent).toBe(false)
  })

  it("withholds evidence when the file holds a raw vitest test the tracker never registered", { timeout: 120_000 }, async () => {
    const run = await runScenario("untracked")
    expect(run.status, run.output).toBe(0)
    expect(run.result).toEqual({ status: "not-proven", reasons: ["not registered through the evidence tracker: untracked raw test"] })
    expect(run.evidencePresent).toBe(false)
  })
})
