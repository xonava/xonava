import { createHash } from "node:crypto"
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import {
  ConformanceEvidenceTracker,
  everyVitestTestPassed,
  writeCrashEvidence,
  writeGuaranteeEvidence,
  type ConformanceSuiteSpec,
} from "../src/conformance/guaranteeEvidence"

// The writers resolve evidence relative to process.cwd(), so every case reports a throwaway directory two levels
// below the evidence root. The repository's real artifacts/ tree is never touched. The working directory itself is
// never changed: process.chdir() is unsupported in the worker threads that mutation testing uses.
const runId = `vitest-evidence-${process.pid}`
const phase = "f2-unit"
let sandbox = ""
let cwdSpy: ReturnType<typeof vi.spyOn> | undefined
let evidenceRoot = ""

beforeAll(async () => {
  sandbox = await mkdtemp(resolve(tmpdir(), "xonava-evidence-"))
  const workDirectory = resolve(sandbox, "pkg", "nested")
  await mkdir(workDirectory, { recursive: true })
  cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(workDirectory)
  evidenceRoot = resolve(sandbox, "artifacts", "framework-conformance")
})

afterAll(async () => {
  cwdSpy?.mockRestore()
  await rm(sandbox, { recursive: true, force: true })
})

async function withEnv<T>(values: Record<string, string | undefined>, action: () => Promise<T>): Promise<T> {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]))
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    return await action()
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

async function readJson(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false)
}

const configured = { FRAMEWORK_CONFORMANCE_RUN_ID: runId, FRAMEWORK_CONFORMANCE_PHASE: phase }

/** A source file whose bytes stand in for a conformance suite file. */
async function sourceFile(name: string, contents: string): Promise<string> {
  const path = resolve(sandbox, name)
  await writeFile(path, contents, "utf8")
  return path
}

function sha256(contents: string | Buffer): string {
  return createHash("sha256").update(contents).digest("hex")
}

/**
 * Stands in for vitest: `it` registers cases, `runAll` runs each the way vitest would, catching failures
 * so that later cases still run. Real suites use the same wrapper with vitest's own `it`.
 */
function harness(spec: ConformanceSuiteSpec) {
  const tracker = new ConformanceEvidenceTracker(spec)
  const cases: Array<{ name: string; fn: () => unknown }> = []
  const states = new Map<string, "pass" | "fail">()
  const register = tracker.wrap((name, fn) => {
    cases.push({ name, fn })
  })
  return {
    tracker,
    it: register,
    async runAll(only?: (name: string) => boolean) {
      for (const testCase of cases) {
        if (only && !only(testCase.name)) continue
        try {
          await Promise.resolve(testCase.fn())
          states.set(testCase.name, "pass")
        } catch {
          states.set(testCase.name, "fail")
        }
      }
    },
    /** Finishes with a task tree shaped like the one vitest hands afterAll, built from what actually ran. */
    finish() {
      const tasks = cases.map((testCase) => {
        const state = states.get(testCase.name)
        return { type: "test", name: testCase.name, ...(state === undefined ? {} : { result: { state } }) }
      })
      return tracker.finish({ type: "suite", name: "file", tasks }, probeDatabase)
    },
  }
}

const TEST_DATABASE = { engine: "postgresql", version: "17.0" }
const probeDatabase = async () => TEST_DATABASE
const writeEvidence = (spec: Parameters<typeof writeGuaranteeEvidence>[0], tests: readonly string[]) => writeGuaranteeEvidence(spec, tests, TEST_DATABASE)

describe("guarantee evidence writer", () => {
  it("writes proven records with measured assertions, the test names and checks kept apart from guarantees", async () => {
    const source = await sourceFile("writer-shape.test.ts", "suite body")
    const path = await withEnv(configured, () =>
      writeEvidence(
        { adapter: "pg", suite: "suite-a", sourceFile: source, guarantees: ["outbox.atomic", "audit.atomic"], checks: ["temporal.atomicAppend"] },
        ["first", "second", "third"],
      ),
    )
    expect(path).toBe(resolve(evidenceRoot, runId, phase, "pg-guarantees.json"))
    const document = await readJson(path)
    expect(document).toMatchObject({ schemaVersion: 1, runId, adapter: "pg" })
    const records = document.records as Array<Record<string, unknown>>
    expect(records.map((record) => record.guaranteeId)).toEqual(["outbox.atomic", "audit.atomic"])
    for (const record of records) {
      expect(record).toMatchObject({ adapter: "pg", status: "proven", suite: "suite-a", assertions: 3, tests: ["first", "second", "third"] })
      expect(Number.isNaN(Date.parse(String(record.recordedAt)))).toBe(false)
    }
    expect(document.checks).toEqual([
      expect.objectContaining({ checkId: "temporal.atomicAppend", adapter: "pg", status: "proven", suite: "suite-a", assertions: 3, tests: ["first", "second", "third"] }),
    ])
  })

  it("binds sourceDigest to the bytes of the suite source file, not to its labels", async () => {
    const source = await sourceFile("digest-bound.test.ts", "original bytes")
    const spec = { adapter: "d1", suite: "suite-b", sourceFile: source, guarantees: ["outbox.atomic"] }
    const first = await withEnv(configured, () => writeEvidence(spec, ["a"]))
    const originalDigest = (await readJson(first)).records as Array<{ sourceDigest: string }>
    expect(originalDigest[0]?.sourceDigest).toBe(sha256("original bytes"))

    await writeFile(source, "edited bytes", "utf8")
    const second = await withEnv(configured, () => writeEvidence(spec, ["a", "b"]))
    const edited = (await readJson(second)).records as Array<{ sourceDigest: string }>
    expect(edited[0]?.sourceDigest).toBe(sha256("edited bytes"))
    expect(edited[0]?.sourceDigest).not.toBe(originalDigest[0]?.sourceDigest)
  })

  it("rejects guarantee ids that are not core guarantee ids and writes nothing", async () => {
    const source = await sourceFile("unknown-id.test.ts", "x")
    const path = resolve(evidenceRoot, runId, phase, "unknown-adapter-x-guarantees.json")
    await expect(
      withEnv(configured, () =>
        writeEvidence({ adapter: "unknown-adapter-x", suite: "s", sourceFile: source, guarantees: ["outbox.atomic", "temporal.atomicAppend"] }, ["t"]),
      ),
    ).rejects.toThrow(/unknown guarantee id.*temporal\.atomicAppend/)
    expect(await exists(path)).toBe(false)
  })

  it("rejects a check that repeats a guarantee id, an empty pass list, and malformed adapters", async () => {
    const source = await sourceFile("invalid-spec.test.ts", "x")
    await expect(withEnv(configured, () => writeEvidence({ adapter: "pg", suite: "s", sourceFile: source, guarantees: ["outbox.atomic"], checks: ["audit.atomic"] }, ["t"]))).rejects.toThrow(/guarantee id/)
    await expect(withEnv(configured, () => writeEvidence({ adapter: "pg", suite: "s", sourceFile: source, guarantees: ["outbox.atomic"] }, []))).rejects.toThrow(/passing test/)
    await expect(withEnv(configured, () => writeEvidence({ adapter: "../escape", suite: "s", sourceFile: source, guarantees: ["outbox.atomic"] }, ["t"]))).rejects.toThrow(/invalid evidence adapter/)
    await expect(withEnv(configured, () => writeEvidence({ adapter: "", suite: "s", sourceFile: source, guarantees: ["outbox.atomic"] }, ["t"]))).rejects.toThrow(/invalid evidence adapter/)
  })

  it("accepts custom adapter names", async () => {
    const source = await sourceFile("custom-adapter.test.ts", "x")
    const path = await withEnv(configured, () => writeEvidence({ adapter: "custom-store", suite: "s", sourceFile: source, guarantees: ["outbox.atomic"] }, ["t"]))
    expect(await readJson(path)).toMatchObject({ adapter: "custom-store", records: [expect.objectContaining({ adapter: "custom-store", status: "proven" })] })
  })
})

describe("conformance evidence tracker", () => {
  it("writes proven evidence with the measured count when every registered test passes", async () => {
    const source = await sourceFile("tracker-pass.test.ts", "pass suite")
    const suite = harness({ adapter: "tracker-pass", suite: "tp", sourceFile: source, guarantees: ["audit.atomic"], checks: ["sequence.atomicGapless"] })
    suite.it("one", () => undefined)
    suite.it("two", async () => {
      await Promise.resolve()
    })
    suite.it("three", () => {
      expect(1).toBe(1)
    })
    await withEnv(configured, () => suite.runAll())

    const finished = await withEnv(configured, () => suite.finish())
    expect(finished).toEqual({ status: "proven", path: resolve(evidenceRoot, runId, phase, "tracker-pass-guarantees.json"), assertions: 3 })
    if (finished.status !== "proven") throw new Error("expected proven evidence")
    const document = await readJson(finished.path)
    expect(document.records).toEqual([expect.objectContaining({ guaranteeId: "audit.atomic", assertions: 3, tests: ["one", "two", "three"], sourceDigest: sha256("pass suite") })])
    expect(document.checks).toEqual([expect.objectContaining({ checkId: "sequence.atomicGapless", assertions: 3 })])
  })

  it("writes no proven evidence when any test fails, and removes an earlier proven file", async () => {
    const source = await sourceFile("tracker-fail.test.ts", "fail suite")
    await withEnv(configured, () => writeEvidence({ adapter: "tracker-fail", suite: "earlier", sourceFile: source, guarantees: ["audit.atomic"] }, ["old"]))
    const path = resolve(evidenceRoot, runId, phase, "tracker-fail-guarantees.json")
    expect(await exists(path)).toBe(true)

    const suite = harness({ adapter: "tracker-fail", suite: "tf", sourceFile: source, guarantees: ["audit.atomic"] })
    suite.it("passes", () => undefined)
    suite.it("fails", () => {
      throw new Error("assertion failed")
    })
    suite.it("passes after the failure", () => undefined)
    await withEnv(configured, () => suite.runAll())
    expect(suite.tracker.outcome).toMatchObject({ passed: ["passes", "passes after the failure"], failed: ["fails"], unrun: [], complete: false })

    const finished = await withEnv(configured, () => suite.finish())
    expect(finished).toEqual({ status: "not-proven", reasons: ["failed: fails", "vitest reports fail: fails"] })
    expect(await exists(path)).toBe(false)
  })

  it("treats skipped, filtered-out or never-started tests as not proven", async () => {
    const source = await sourceFile("tracker-unrun.test.ts", "unrun suite")
    const path = resolve(evidenceRoot, runId, phase, "tracker-unrun-guarantees.json")
    const suite = harness({ adapter: "tracker-unrun", suite: "tu", sourceFile: source, guarantees: ["audit.atomic"] })
    suite.it("runs", () => undefined)
    suite.it("never starts (for example beforeAll threw)", () => undefined)
    await withEnv(configured, () => suite.runAll((name) => name === "runs"))

    const finished = await withEnv(configured, () => suite.finish())
    expect(finished).toEqual({
      status: "not-proven",
      reasons: ["did not run: never starts (for example beforeAll threw)", "vitest reports no result: never starts (for example beforeAll threw)"],
    })
    expect(await exists(path)).toBe(false)
  })

  it("treats a suite with no registered tests as not proven", async () => {
    const source = await sourceFile("tracker-empty.test.ts", "empty suite")
    const suite = harness({ adapter: "tracker-empty", suite: "te", sourceFile: source, guarantees: ["audit.atomic"] })
    expect(await withEnv(configured, () => suite.finish())).toEqual({ status: "not-proven", reasons: ["no tests registered"] })
  })

  it("rejects duplicate test names and invalid specs when the tracker is built", async () => {
    const source = await sourceFile("tracker-dup.test.ts", "dup suite")
    const suite = harness({ adapter: "tracker-dup", suite: "td", sourceFile: source, guarantees: ["audit.atomic"] })
    suite.it("same", () => undefined)
    expect(() => suite.it("same", () => undefined)).toThrow(/registered twice/)
    expect(() => new ConformanceEvidenceTracker({ adapter: "tracker-dup", suite: "td", sourceFile: source, guarantees: ["temporal.atomicAppend"] })).toThrow(/unknown guarantee id/)
  })
})

describe("vitest task results gate the evidence", () => {
  async function trackerWithPasses(adapter: string, names: string[]) {
    const source = await sourceFile(`${adapter}.test.ts`, "gate suite")
    const tracker = new ConformanceEvidenceTracker({ adapter, suite: "gate", sourceFile: source, guarantees: ["audit.atomic"] })
    const bodies: Array<() => unknown> = []
    const register = tracker.wrap((_name, fn) => {
      bodies.push(fn)
    })
    for (const name of names) register(name, () => undefined)
    for (const body of bodies) await body()
    return tracker
  }

  it("is not proven when no vitest task tree is supplied", async () => {
    const tracker = await trackerWithPasses("gate-none", ["one"])
    expect(await withEnv(configured, () => tracker.finish(undefined, probeDatabase))).toEqual({ status: "not-proven", reasons: ["no vitest task tree was supplied to finish()"] })
  })

  it("is not proven when vitest reports a non-pass state for a test the tracker saw pass", async () => {
    const tracker = await trackerWithPasses("gate-state", ["one", "two"])
    const tree = { type: "suite", tasks: [{ type: "test", name: "one", result: { state: "pass" } }, { type: "test", name: "two", result: { state: "fail" } }] }
    expect(await withEnv(configured, () => tracker.finish(tree, probeDatabase))).toEqual({ status: "not-proven", reasons: ["vitest reports fail: two"] })
  })

  it("is not proven when a registered test is missing from vitest's run", async () => {
    const tracker = await trackerWithPasses("gate-missing", ["one", "two"])
    const tree = { type: "suite", tasks: [{ type: "test", name: "one", result: { state: "pass" } }] }
    expect(await withEnv(configured, () => tracker.finish(tree, probeDatabase))).toEqual({ status: "not-proven", reasons: ["missing from the vitest run: two"] })
  })

  it("is not proven when vitest runs a test the tracker never registered, even one that passed", async () => {
    const tracker = await trackerWithPasses("gate-untracked", ["one"])
    const tree = { type: "file", tasks: [{ type: "test", name: "one", result: { state: "pass" } }, { type: "suite", tasks: [{ type: "test", name: "raw", result: { state: "pass" } }] }] }
    expect(await withEnv(configured, () => tracker.finish(tree, probeDatabase))).toEqual({ status: "not-proven", reasons: ["not registered through the evidence tracker: raw"] })
  })

  it("is proven when every vitest test, including those in nested suites, passed and matches the tracker", async () => {
    const tracker = await trackerWithPasses("gate-proven", ["one", "two"])
    const tree = { type: "file", tasks: [{ type: "test", name: "one", result: { state: "pass" } }, { type: "suite", tasks: [{ type: "test", name: "two", result: { state: "pass" } }] }] }
    const finished = await withEnv(configured, () => tracker.finish(tree, probeDatabase))
    expect(finished).toMatchObject({ status: "proven", assertions: 2 })
  })

  it("everyVitestTestPassed requires at least one test and a pass state for each", () => {
    expect(everyVitestTestPassed(undefined)).toBe(false)
    expect(everyVitestTestPassed({ type: "file", tasks: [] })).toBe(false)
    expect(everyVitestTestPassed({ type: "file", tasks: [{ type: "test", name: "a", result: { state: "pass" } }, { type: "suite", tasks: [{ type: "test", name: "b", result: { state: "fail" } }] }] })).toBe(false)
    expect(everyVitestTestPassed({ type: "file", tasks: [{ type: "test", name: "a", result: { state: "pass" } }, { type: "suite", tasks: [{ type: "test", name: "b", result: { state: "pass" } }] }] })).toBe(true)
  })
})

describe("crash evidence writer", () => {
  const failpoints = ["after-commit", "before-commit"]

  it("is proven only when every failpoint passed and the repetition floor was met", async () => {
    const proven = await withEnv(configured, () => writeCrashEvidence("mysql", failpoints, 20, failpoints))
    expect(proven).toBe(resolve(evidenceRoot, runId, phase, "mysql-crash-replay.json"))
    expect(await readJson(proven)).toMatchObject({
      schemaVersion: 1,
      runId,
      adapter: "mysql",
      status: "proven",
      processIsolation: true,
      freshVerifier: true,
      repetitions: 20,
      requiredRepetitions: 20,
      failpoints: [
        { name: "after-commit", status: "proven", partialCommitViolations: 0 },
        { name: "before-commit", status: "proven", partialCommitViolations: 0 },
      ],
    })
  })

  it("is incomplete when a failpoint test did not pass, even at full repetitions, replacing any earlier proven file", async () => {
    const path = resolve(evidenceRoot, runId, phase, "pg-crash-replay.json")
    await withEnv(configured, () => writeCrashEvidence("pg", failpoints, 20, failpoints))
    const partial = await withEnv(configured, () => writeCrashEvidence("pg", failpoints, 20, ["after-commit"]))
    expect(partial).toBe(path)
    expect(await readJson(partial)).toMatchObject({
      status: "incomplete",
      failpoints: [
        { name: "after-commit", status: "proven", partialCommitViolations: 0 },
        { name: "before-commit", status: "incomplete", partialCommitViolations: null },
      ],
    })
  })

  it("is incomplete below the repetition floor even when every failpoint passed", async () => {
    const path = await withEnv(configured, () => writeCrashEvidence("d1", failpoints, 19, failpoints))
    expect(await readJson(path)).toMatchObject({ status: "incomplete", repetitions: 19, requiredRepetitions: 20 })
  })

  it("rejects passes reported for failpoints the suite does not declare", async () => {
    await expect(withEnv(configured, () => writeCrashEvidence("pg", failpoints, 20, ["not-a-failpoint"]))).rejects.toThrow(/unknown failpoint/)
  })

  it("falls back to the local-latest run and f2 phase when the environment does not set them", async () => {
    const path = await withEnv({ FRAMEWORK_CONFORMANCE_RUN_ID: undefined, FRAMEWORK_CONFORMANCE_PHASE: undefined }, () => writeCrashEvidence("d1", [], 0, []))
    expect(path).toBe(resolve(evidenceRoot, "local-latest", "f2", "d1-crash-replay.json"))
    expect(await readJson(path)).toMatchObject({ runId: "local-latest", status: "incomplete", failpoints: [] })
  })
})

// Cases that mutation testing showed were unreachable from the tests above: each validation branch, its message,
// the default values and the fallbacks.
describe("validation and fallback edge cases", () => {
  it("rejects an empty or whitespace-only suite name", async () => {
    for (const suite of ["", "   "]) {
      const source = await sourceFile(`suite-name-${suite.length}.test.ts`, "x")
      await expect(withEnv(configured, () => writeEvidence({ adapter: "pg", suite, sourceFile: source, guarantees: ["audit.atomic"] }, ["t"]))).rejects.toThrow(/non-empty suite name/)
    }
  })

  it("rejects a relative source path", async () => {
    await expect(withEnv(configured, () => writeEvidence({ adapter: "pg", suite: "s", sourceFile: "relative/path.test.ts", guarantees: ["audit.atomic"] }, ["t"]))).rejects.toThrow(/must be an absolute path/)
  })

  it("rejects an empty guarantee list, even when checks are present", async () => {
    const source = await sourceFile("no-guarantees.test.ts", "x")
    await expect(withEnv(configured, () => writeEvidence({ adapter: "pg", suite: "s", sourceFile: source, guarantees: [], checks: ["sequence.atomicGapless"] }, ["t"]))).rejects.toThrow(/at least one guarantee id/)
  })

  it("names every unknown guarantee id in the error", async () => {
    const source = await sourceFile("two-unknown.test.ts", "x")
    await expect(withEnv(configured, () => writeEvidence({ adapter: "pg", suite: "s", sourceFile: source, guarantees: ["x.one", "x.two"] }, ["t"]))).rejects.toThrow(/x\.one, x\.two/)
  })

  it("rejects malformed check ids", async () => {
    const source = await sourceFile("malformed-check.test.ts", "x")
    await expect(withEnv(configured, () => writeEvidence({ adapter: "pg", suite: "s", sourceFile: source, guarantees: ["audit.atomic"], checks: ["bad id!"] }, ["t"]))).rejects.toThrow(/malformed/)
  })

  it("rejects duplicate guarantee ids and duplicate check ids", async () => {
    const source = await sourceFile("duplicates.test.ts", "x")
    await expect(withEnv(configured, () => writeEvidence({ adapter: "pg", suite: "s", sourceFile: source, guarantees: ["audit.atomic", "audit.atomic"] }, ["t"]))).rejects.toThrow(/more than once/)
    await expect(withEnv(configured, () => writeEvidence({ adapter: "pg", suite: "s", sourceFile: source, guarantees: ["audit.atomic"], checks: ["sequence.atomicGapless", "sequence.atomicGapless"] }, ["t"]))).rejects.toThrow(/more than once/)
  })

  it("rejects a test name listed twice in the passing set", async () => {
    const source = await sourceFile("dup-pass.test.ts", "x")
    await expect(withEnv(configured, () => writeEvidence({ adapter: "pg", suite: "s", sourceFile: source, guarantees: ["audit.atomic"] }, ["a", "a"]))).rejects.toThrow(/more than once/)
  })

  it("writes an empty checks list when the suite declares none", async () => {
    const source = await sourceFile("no-checks.test.ts", "x")
    const path = await withEnv(configured, () => writeEvidence({ adapter: "pg", suite: "s", sourceFile: source, guarantees: ["audit.atomic"] }, ["t"]))
    expect((await readJson(path)).checks).toEqual([])
  })

  it("rejects a non-string adapter even when its string form is a valid slug", async () => {
    const source = await sourceFile("array-adapter.test.ts", "x")
    await expect(withEnv(configured, () => writeEvidence({ adapter: ["pg"] as unknown as string, suite: "s", sourceFile: source, guarantees: ["audit.atomic"] }, ["t"]))).rejects.toThrow(/invalid evidence adapter/)
  })

  it("uses local-latest and the f2 phase for guarantee evidence when the environment does not set them", async () => {
    const source = await sourceFile("fallback.test.ts", "x")
    const path = await withEnv({ FRAMEWORK_CONFORMANCE_RUN_ID: undefined, FRAMEWORK_CONFORMANCE_PHASE: undefined }, () =>
      writeEvidence({ adapter: "fallback-store", suite: "s", sourceFile: source, guarantees: ["audit.atomic"] }, ["t"]),
    )
    expect(path).toBe(resolve(evidenceRoot, "local-latest", "f2", "fallback-store-guarantees.json"))
    expect(await readJson(path)).toMatchObject({ runId: "local-latest" })
  })

  it("reports a complete outcome only when tests are registered and every one passed", async () => {
    const source = await sourceFile("complete.test.ts", "x")
    const empty = new ConformanceEvidenceTracker({ adapter: "complete-empty", suite: "s", sourceFile: source, guarantees: ["audit.atomic"] })
    expect(empty.outcome.complete).toBe(false)

    const passing = new ConformanceEvidenceTracker({ adapter: "complete-ok", suite: "s", sourceFile: source, guarantees: ["audit.atomic"] })
    const passBodies: Array<() => unknown> = []
    passing.wrap((_name, fn) => {
      passBodies.push(fn)
    })("ok", () => undefined)
    await passBodies[0]?.()
    expect(passing.outcome).toMatchObject({ registered: ["ok"], passed: ["ok"], failed: [], unrun: [], complete: true })

    const failing = new ConformanceEvidenceTracker({ adapter: "complete-fail", suite: "s", sourceFile: source, guarantees: ["audit.atomic"] })
    const failBodies: Array<() => unknown> = []
    failing.wrap((_name, fn) => {
      failBodies.push(fn)
    })("boom", () => {
      throw new Error("boom")
    })
    await Promise.resolve(failBodies[0]?.()).catch(() => undefined)
    expect(failing.outcome).toMatchObject({ failed: ["boom"], complete: false })
  })

  it("treats a registered test that never ran as incomplete", async () => {
    const source = await sourceFile("unrun-complete.test.ts", "x")
    const tracker = new ConformanceEvidenceTracker({ adapter: "unrun-complete", suite: "s", sourceFile: source, guarantees: ["audit.atomic"] })
    tracker.wrap(() => undefined)("never", () => undefined)
    expect(tracker.outcome).toMatchObject({ unrun: ["never"], complete: false })
  })

  it("everyVitestTestPassed is false, without throwing, when a test has no result", () => {
    expect(everyVitestTestPassed({ type: "file", tasks: [{ type: "test", name: "no result" }] })).toBe(false)
  })

  it("walks a suite that has no tasks array without treating its absence as a test", async () => {
    const source = await sourceFile("bare-suite.test.ts", "x")
    const tracker = new ConformanceEvidenceTracker({ adapter: "bare-suite", suite: "s", sourceFile: source, guarantees: ["audit.atomic"] })
    const bodies: Array<() => unknown> = []
    tracker.wrap((_name, fn) => {
      bodies.push(fn)
    })("one", () => undefined)
    await bodies[0]?.()
    const finished = await withEnv(configured, () => tracker.finish({ type: "file", tasks: [{ type: "suite", name: "bare" }, { type: "test", name: "one", result: { state: "pass" } }] }, probeDatabase))
    expect(finished).toMatchObject({ status: "proven", assertions: 1 })
  })

  it("names an unnamed vitest test in the reasons", async () => {
    const source = await sourceFile("unnamed.test.ts", "x")
    const tracker = new ConformanceEvidenceTracker({ adapter: "unnamed", suite: "s", sourceFile: source, guarantees: ["audit.atomic"] })
    const finished = await withEnv(configured, () => tracker.finish({ type: "file", tasks: [{ type: "test", result: { state: "pass" } }] }, probeDatabase))
    expect(finished).toEqual({ status: "not-proven", reasons: ["no tests registered", "not registered through the evidence tracker: (unnamed)"] })
  })

  it("rejects a malformed crash adapter name", async () => {
    await expect(withEnv(configured, () => writeCrashEvidence("Bad Adapter", ["a"], 20, ["a"]))).rejects.toThrow(/invalid evidence adapter/)
  })

  it("lists every unknown crash failpoint in the error", async () => {
    await expect(withEnv(configured, () => writeCrashEvidence("pg", ["a"], 20, ["x", "y"]))).rejects.toThrow(/x, y/)
  })

  it("is incomplete when no failpoints are declared, even at full repetitions", async () => {
    const path = await withEnv(configured, () => writeCrashEvidence("pg", [], 20, []))
    expect(await readJson(path)).toMatchObject({ status: "incomplete", failpoints: [] })
  })
})

describe("per-guarantee coverage, observed migrations and adapter build", () => {
  const migration = { source: "xonava_schema_version", state: "required-and-applied" as const, schemaVersion: "0002_next", migrationIds: ["0001_framework", "0002_next"] }
  const build = { packageName: "@xonava/adapters/drizzle-pg", adapterBuildId: "a".repeat(64) }

  it("cites for each guarantee and check only the tests its coverage names, counting only those as assertions", async () => {
    const source = await sourceFile("coverage.test.ts", "suite body")
    const path = await withEnv(configured, () => writeEvidence({ adapter: "pg", suite: "s", sourceFile: source, guarantees: ["outbox.atomic", "audit.atomic"], checks: ["temporal.atomicAppend"], coverage: { "outbox.atomic": ["a", "b"], "audit.atomic": ["b"], "temporal.atomicAppend": ["c"] } }, ["a", "b", "c"]))
    const document = await readJson(path)
    const records = document.records as Array<{ guaranteeId: string; assertions: number; tests: string[] }>
    expect(records.map((record) => [record.guaranteeId, record.assertions, record.tests])).toEqual([["outbox.atomic", 2, ["a", "b"]], ["audit.atomic", 1, ["b"]]])
    expect((document.checks as Array<{ tests: string[] }>)[0]!.tests).toEqual(["c"])
  })

  it("rejects coverage that leaves a guarantee without a test, names an unknown id, repeats a test, or cites a test that did not pass", async () => {
    const source = await sourceFile("coverage-bad.test.ts", "suite body")
    const spec = { adapter: "pg", suite: "s", sourceFile: source, guarantees: ["outbox.atomic", "audit.atomic"] }
    await expect(withEnv(configured, () => writeEvidence({ ...spec, coverage: { "outbox.atomic": ["a"] } }, ["a"]))).rejects.toThrow(/coverage names no test for audit\.atomic/)
    await expect(withEnv(configured, () => writeEvidence({ ...spec, coverage: { "outbox.atomic": ["a"], "audit.atomic": [] } }, ["a"]))).rejects.toThrow(/coverage names no test for audit\.atomic/)
    await expect(withEnv(configured, () => writeEvidence({ ...spec, coverage: { "outbox.atomic": ["a"], "audit.atomic": ["a"], "inbox.transactional": ["a"] } }, ["a"]))).rejects.toThrow(/unknown guarantee or check id\(s\): inbox\.transactional/)
    await expect(withEnv(configured, () => writeEvidence({ ...spec, coverage: { "outbox.atomic": ["a", "a"], "audit.atomic": ["a"] } }, ["a"]))).rejects.toThrow(/lists a test twice for outbox\.atomic/)
    await expect(withEnv(configured, () => writeEvidence({ ...spec, coverage: { "outbox.atomic": ["a"], "audit.atomic": ["ghost"] } }, ["a"]))).rejects.toThrow(/cites test\(s\) that did not pass: ghost/)
  })

  it("is not proven when coverage cites a test that was never registered, and removes any earlier proven file", async () => {
    const source = await sourceFile("coverage-unregistered.test.ts", "x")
    const spec = { adapter: "covunreg", suite: "s", sourceFile: source, guarantees: ["audit.atomic"], coverage: { "audit.atomic": ["registered", "typo"] } }
    const tracker = new ConformanceEvidenceTracker(spec)
    const register = tracker.wrap(() => undefined)
    register("registered", () => undefined)
    const finished = await withEnv(configured, () => tracker.finish({ type: "file", tasks: [{ type: "test", name: "registered", result: { state: "pass" } }] }, probeDatabase))
    expect(finished.status).toBe("not-proven")
    expect(finished).toMatchObject({ reasons: expect.arrayContaining(["did not run: registered", "coverage cites a test that is not registered: typo"]) })
  })

  it("records the migrations and the adapter build the suite observed, in the document", async () => {
    const source = await sourceFile("observed.test.ts", "x")
    const path = await withEnv(configured, () => writeGuaranteeEvidence({ adapter: "pg", suite: "s", sourceFile: source, guarantees: ["audit.atomic"] }, ["a"], { ...TEST_DATABASE, migration, adapterBuild: build }))
    expect(await readJson(path)).toMatchObject({ migration, adapterBuild: build })
    const withoutProbe = await withEnv(configured, () => writeGuaranteeEvidence({ adapter: "custom", suite: "s", sourceFile: source, guarantees: ["audit.atomic"] }, ["a"], TEST_DATABASE))
    const plain = await readJson(withoutProbe)
    expect(plain).not.toHaveProperty("migration")
    expect(plain).not.toHaveProperty("adapterBuild")
  })

  it("rejects observed migrations that are empty, repeated, in the wrong order for their schema version, or not required-and-applied; and an unnamed build", async () => {
    const source = await sourceFile("observed-bad.test.ts", "x")
    const write = (probe: Record<string, unknown>) => withEnv(configured, () => writeGuaranteeEvidence({ adapter: "pg", suite: "s", sourceFile: source, guarantees: ["audit.atomic"] }, ["a"], { ...TEST_DATABASE, ...probe } as never))
    await expect(write({ migration: { ...migration, migrationIds: [] } })).rejects.toThrow(/non-empty list of distinct ids/)
    await expect(write({ migration: { ...migration, migrationIds: ["0001_framework", "0001_framework"] } })).rejects.toThrow(/non-empty list of distinct ids/)
    await expect(write({ migration: { ...migration, schemaVersion: "0001_framework" } })).rejects.toThrow(/schemaVersion must be the last applied migration id/)
    await expect(write({ migration: { ...migration, state: "pending" } })).rejects.toThrow(/state must be required-and-applied/)
    await expect(write({ migration: { ...migration, source: " " } })).rejects.toThrow(/needs the table it was read from/)
    await expect(write({ adapterBuild: { packageName: "", adapterBuildId: "x" } })).rejects.toThrow(/needs a package name and build id/)
  })
})
