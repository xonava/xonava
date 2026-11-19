import { createHash } from "node:crypto"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { isAbsolute, resolve } from "node:path"
import { GUARANTEE_IDS } from "@xonava/core/bootstrap"

export type GuaranteeStatus = "proven" | "unsupported" | "experimental"

/** Crash/replay evidence must cover at least this many repetitions per failpoint to be proven. */
export const CRASH_REQUIRED_REPETITIONS = 20

const ADAPTER_PATTERN = /^[a-z][a-z0-9-]{0,31}$/
const CHECK_ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9.]{0,127}$/

export interface GuaranteeEvidenceRecord {
  guaranteeId: string
  adapter: string
  status: GuaranteeStatus
  suite: string
  assertions: number
  tests: string[]
  sourceDigest: string
  recordedAt: string
}

/** A proven property that is not a core guarantee id (for example temporal or sequence checks). Kept out of `records`. */
export interface ConformanceCheckRecord {
  checkId: string
  adapter: string
  status: "proven"
  suite: string
  assertions: number
  tests: string[]
  sourceDigest: string
  recordedAt: string
}

export interface ConformanceSuiteSpec {
  /** Built-in adapters are "pg", "d1" and "mysql"; custom adapters may use any lowercase slug. */
  adapter: string
  suite: string
  /** Absolute path of the suite's own source file. Its bytes are hashed into sourceDigest. */
  sourceFile: string
  /** Core guarantee ids this suite proves. Every id must be in GUARANTEE_IDS (core). */
  guarantees: readonly string[]
  /** Non-guarantee properties the suite also proves; emitted under `checks`, never `records`. */
  checks?: readonly string[]
}

/** The engine a suite ran against, as the engine reports itself. Recorded so a certificate states what was tested. */
export interface EvidenceDatabase {
  engine: string
  version: string
}

export interface GuaranteeEvidenceDocument {
  schemaVersion: 1
  runId: string
  adapter: string
  /** Where the suite ran: the Node runtime and the database engine and version. Copied into each certification. */
  environment: { runtime: string; runtimeVersion: string; databaseEngine: string; databaseVersion: string }
  records: GuaranteeEvidenceRecord[]
  checks: ConformanceCheckRecord[]
}

export function guaranteeEvidencePath(adapter: string): string {
  const runId = process.env.FRAMEWORK_CONFORMANCE_RUN_ID ?? "local-latest"
  const phase = process.env.FRAMEWORK_CONFORMANCE_PHASE ?? "f2"
  return resolve(process.cwd(), "../../artifacts/framework-conformance", runId, phase, `${adapter}-guarantees.json`)
}

function validateSpec(spec: ConformanceSuiteSpec): void {
  if (typeof spec.adapter !== "string" || !ADAPTER_PATTERN.test(spec.adapter)) {
    throw new Error(`invalid evidence adapter ${JSON.stringify(spec.adapter)}: use a lowercase slug such as "pg" or "my-adapter"`)
  }
  if (spec.suite.trim() === "") throw new Error(`${spec.adapter} evidence needs a non-empty suite name`)
  if (!isAbsolute(spec.sourceFile)) throw new Error(`${spec.adapter} evidence sourceFile must be an absolute path`)
  if (spec.guarantees.length === 0) throw new Error(`${spec.adapter} evidence needs at least one guarantee id`)
  const unknown = spec.guarantees.filter(id => !(GUARANTEE_IDS as readonly string[]).includes(id))
  if (unknown.length > 0) throw new Error(`${spec.adapter} evidence names unknown guarantee id(s): ${unknown.join(", ")}`)
  const checks = spec.checks ?? []
  for (const id of checks) {
    if (!CHECK_ID_PATTERN.test(id)) throw new Error(`${spec.adapter} evidence check id ${JSON.stringify(id)} is malformed`)
    if ((GUARANTEE_IDS as readonly string[]).includes(id)) throw new Error(`${spec.adapter} evidence check ${id} is a guarantee id; list it under guarantees`)
  }
  const all = [...spec.guarantees, ...checks]
  if (new Set(all).size !== all.length) throw new Error(`${spec.adapter} evidence lists a guarantee or check more than once`)
}

/**
 * Writes proven evidence for a suite. Callers must pass only the tests that ran and passed; `assertions` is their count.
 * Throws for unknown guarantee ids, so a typo can never reach a release record.
 */
export async function writeGuaranteeEvidence(spec: ConformanceSuiteSpec, passedTests: readonly string[], database: EvidenceDatabase): Promise<string> {
  validateSpec(spec)
  if (passedTests.length === 0) throw new Error(`${spec.adapter} evidence needs at least one passing test`)
  if (!database || database.engine.trim() === "" || database.version.trim() === "") throw new Error(`${spec.adapter} evidence needs the database engine and version it ran against`)
  if (new Set(passedTests).size !== passedTests.length) throw new Error(`${spec.adapter} evidence lists a test name more than once`)
  const sourceDigest = createHash("sha256").update(await readFile(spec.sourceFile)).digest("hex")
  const recordedAt = new Date().toISOString()
  const tests = [...passedTests]
  const assertions = tests.length
  const document: GuaranteeEvidenceDocument = {
    schemaVersion: 1,
    runId: process.env.FRAMEWORK_CONFORMANCE_RUN_ID ?? "local-latest",
    adapter: spec.adapter,
    environment: { runtime: "node", runtimeVersion: process.version, databaseEngine: database.engine, databaseVersion: database.version },
    records: spec.guarantees.map(guaranteeId => ({ guaranteeId, adapter: spec.adapter, status: "proven", suite: spec.suite, assertions, tests, sourceDigest, recordedAt })),
    checks: (spec.checks ?? []).map(checkId => ({ checkId, adapter: spec.adapter, status: "proven", suite: spec.suite, assertions, tests, sourceDigest, recordedAt })),
  }
  const path = guaranteeEvidencePath(spec.adapter)
  await mkdir(resolve(path, ".."), { recursive: true })
  await writeFile(path, `${JSON.stringify(document, null, 2)}\n`, "utf8")
  return path
}

export type TestRegistrar = (name: string, fn: () => unknown, timeout?: number) => unknown

export interface ConformanceOutcome {
  registered: string[]
  passed: string[]
  failed: string[]
  /** Registered tests that never produced a result: skipped, filtered out, or never reached because beforeAll threw. */
  unrun: string[]
  complete: boolean
}

export type ConformanceFinish =
  | { status: "proven"; path: string; assertions: number }
  | { status: "not-proven"; reasons: string[] }

/**
 * Tracks which registered tests actually passed. Evidence is written only when every registered test passed; a
 * failed, skipped, filtered-out or never-started test leaves the suite not proven and removes any stale proven file.
 * Results are recorded from inside each test body, so nothing depends on vitest hook ordering or on afterAll alone.
 */
export class ConformanceEvidenceTracker {
  readonly #spec: ConformanceSuiteSpec
  readonly #registered: string[] = []
  readonly #passed = new Set<string>()
  readonly #failed = new Set<string>()

  constructor(spec: ConformanceSuiteSpec) {
    validateSpec(spec)
    this.#spec = { ...spec, checks: [...(spec.checks ?? [])] }
  }

  /** Wraps a test registrar (vitest's `it`) so that each test's pass or failure is recorded. */
  wrap(register: TestRegistrar): TestRegistrar {
    return (name, fn, timeout) => {
      if (this.#registered.includes(name)) throw new Error(`${this.#spec.adapter} conformance test "${name}" is registered twice`)
      this.#registered.push(name)
      return register(name, () => this.#run(name, fn), timeout)
    }
  }

  async #run(name: string, fn: () => unknown): Promise<void> {
    try {
      await fn()
    } catch (error) {
      this.#failed.add(name)
      throw error
    }
    this.#passed.add(name)
  }

  get outcome(): ConformanceOutcome {
    const registered = [...this.#registered]
    const passed = registered.filter(name => this.#passed.has(name))
    const failed = registered.filter(name => this.#failed.has(name))
    const unrun = registered.filter(name => !this.#passed.has(name) && !this.#failed.has(name))
    return { registered, passed, failed, unrun, complete: registered.length > 0 && failed.length === 0 && unrun.length === 0 }
  }

  /**
   * Call from afterAll, passing the suite or file task that afterAll receives. Proven evidence requires two things to
   * agree: every tracked test passed inside its body, and vitest's own final result for every test in the file is
   * "pass" with the same names. Vitest can fail a test after its body resolves (afterEach hooks, expect.soft,
   * expect.assertions, onTestFinished), and a test registered with raw `it` is invisible to the tracker, so both
   * sides are checked.
   */
  async finish(fileTask: TaskTree | undefined, probeDatabase: () => Promise<EvidenceDatabase>): Promise<ConformanceFinish> {
    const reasons = this.#blockingReasons(fileTask)
    if (reasons.length > 0) {
      await rm(guaranteeEvidencePath(this.#spec.adapter), { force: true })
      return { status: "not-proven", reasons }
    }
    // A failed probe must not leave an earlier proven file in place: the engine's version is part of the evidence.
    let database: EvidenceDatabase
    try {
      database = await probeDatabase()
    } catch (error) {
      await rm(guaranteeEvidencePath(this.#spec.adapter), { force: true })
      throw error
    }
    const passed = this.outcome.passed
    const path = await writeGuaranteeEvidence(this.#spec, passed, database)
    return { status: "proven", path, assertions: passed.length }
  }

  #blockingReasons(fileTask: TaskTree | undefined): string[] {
    if (fileTask === undefined) return ["no vitest task tree was supplied to finish()"]
    const outcome = this.outcome
    const reasons = [
      ...outcome.failed.map(name => `failed: ${name}`),
      ...outcome.unrun.map(name => `did not run: ${name}`),
      ...(outcome.registered.length === 0 ? ["no tests registered"] : []),
    ]
    const registered = new Set(outcome.registered)
    const vitestNames = new Set<string>()
    for (const test of collectTestTasks(fileTask)) {
      const name = test.name ?? "(unnamed)"
      vitestNames.add(name)
      if (!registered.has(name)) reasons.push(`not registered through the evidence tracker: ${name}`)
      const state = test.result?.state
      if (state !== "pass") reasons.push(`vitest reports ${state ?? "no result"}: ${name}`)
    }
    for (const name of outcome.registered) {
      if (!vitestNames.has(name)) reasons.push(`missing from the vitest run: ${name}`)
    }
    return reasons
  }
}

/** The slice of vitest's task tree this module reads: suites nest through `tasks`, tests carry `result.state`. */
export interface TaskTree {
  name?: string
  type?: string
  tasks?: readonly TaskTree[]
  result?: { state?: string }
}

function collectTestTasks(task: TaskTree, found: TaskTree[] = []): TaskTree[] {
  for (const child of task.tasks ?? []) {
    if (child.type === "test") found.push(child)
    else collectTestTasks(child, found)
  }
  return found
}

export interface CrashFailpointRecord {
  name: string
  status: "proven" | "incomplete"
  partialCommitViolations: number | null
}

/**
 * True only when the file task holds at least one test and vitest reports "pass" for every test in it. Crash suites
 * use this to gate their pass list, since vitest can fail a test after its body has resolved.
 */
export function everyVitestTestPassed(fileTask: TaskTree | undefined): boolean {
  if (fileTask === undefined) return false
  const tests = collectTestTasks(fileTask)
  return tests.length > 0 && tests.every(test => test.result?.state === "pass")
}

/**
 * Crash/replay evidence. `passedFailpoints` must hold only failpoints whose replay test completed without error.
 * The file is proven only when every failpoint passed and the repetition floor was met; otherwise it is written as
 * incomplete so that a stale proven file from an earlier run cannot survive.
 */
export async function writeCrashEvidence(adapter: string, failpoints: readonly string[], repetitions: number, passedFailpoints: readonly string[]): Promise<string> {
  if (!ADAPTER_PATTERN.test(adapter)) throw new Error(`invalid evidence adapter ${JSON.stringify(adapter)}`)
  const unknown = passedFailpoints.filter(name => !failpoints.includes(name))
  if (unknown.length > 0) throw new Error(`${adapter} crash evidence reports passes for unknown failpoint(s): ${unknown.join(", ")}`)
  const runId = process.env.FRAMEWORK_CONFORMANCE_RUN_ID ?? "local-latest"
  const phase = process.env.FRAMEWORK_CONFORMANCE_PHASE ?? "f2"
  const directory = resolve(process.cwd(), "../../artifacts/framework-conformance", runId, phase)
  await mkdir(directory, { recursive: true })
  const path = resolve(directory, `${adapter}-crash-replay.json`)
  const allPassed = failpoints.length > 0 && failpoints.every(name => passedFailpoints.includes(name))
  const status = allPassed && repetitions >= CRASH_REQUIRED_REPETITIONS ? "proven" : "incomplete"
  const records: CrashFailpointRecord[] = failpoints.map(name => {
    const passed = passedFailpoints.includes(name)
    return passed ? { name, status: "proven", partialCommitViolations: 0 } : { name, status: "incomplete", partialCommitViolations: null }
  })
  await writeFile(path, `${JSON.stringify({ schemaVersion: 1, runId, adapter, status, processIsolation: true, freshVerifier: true, repetitions, requiredRepetitions: CRASH_REQUIRED_REPETITIONS, recordedAt: new Date().toISOString(), failpoints: records }, null, 2)}\n`, "utf8")
  return path
}
