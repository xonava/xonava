import { beforeEach, describe, expect, it } from "vitest"
import { compileFramework, frameworkSchemaCheckKey, FrameworkDefinitionRegistry, FrameworkRuntimeRegistry, type FrameworkStartupCheck } from "@xonava/core/bootstrap"
import { ConfigurationError, encodeExecutionScopeId } from "@xonava/core/domain"
import type { IdempotencyAcquireResult, IdempotencyCommitItem, IdempotencyCompletion, IdempotencyRequest } from "@xonava/core/events"
import type { JobExecutionScope, JobRequester } from "@xonava/core/execution"

/**
 * What the legacy idempotency scope scenarios need from one database: the framework tables as the shipped reference migrations create
 * them, the real idempotency and job stores over them, raw access to write rows in the 0.4.x encoding, and the adapter's helper and check.
 */
export interface LegacyScopeDriver {
  /** The datasource adapter named in the compiled plan, e.g. "@xonava/adapters/drizzle-pg". */
  readonly adapter: string
  /** Empties the idempotency table and the jobs table. */
  reset(): Promise<void>
  acquire(request: IdempotencyRequest): Promise<IdempotencyAcquireResult<unknown>>
  /** Commits an acquired reservation durably (the business transaction would do this), after which it can be completed. */
  commit(item: IdempotencyCommitItem): Promise<void>
  complete(completion: IdempotencyCompletion<unknown>): Promise<void>
  /** Enqueues through the real job store with a system requester (which may enqueue any scope) and returns the job id. */
  enqueue(job: { executionScope: JobExecutionScope; idempotencyKey: string }): Promise<string>
  /** `getByIdempotencyKey` through the real job store, as a requester. */
  lookup(requester: JobRequester, key: string): Promise<string | null>
  /** Raw write: puts a job row in a (legacy) idempotency scope, optionally under another idempotency key. */
  setJobIdempotency(id: string, change: { scope: string; key?: string }): Promise<void>
  receipts(): Promise<{ scope: string; key: string; fingerprint: string }[]>
  jobs(): Promise<Record<string, { idempotencyScope: string; idempotencyKey: string | null }>>
  migrate(options?: { batchSize?: number }): Promise<{ rewritten: number; conflicts: number; conflictSamples: readonly { table: string; scope: string; key: string; reason: string }[] }>
  /** The adapter's startup check for the datasource. */
  check(datasourceKey: string): FrameworkStartupCheck
}

const tenantScopeId = (tenantId: string): string => encodeExecutionScopeId({ kind: "tenant", tenantId })
const legacyScope = (tenantId: string, rest = ""): string => `tenant:${tenantId.length}:${tenantId}${rest}`
const request = (scope: string, key: string, fingerprint = "fp"): IdempotencyRequest => ({ scope, key, fingerprint, leaseDurationMs: 30_000 })
const REST = ":orders:create:principal:p:q:r"
const TENANTS = ["t1", "a:b", "x:1:y", "tenant:2:z", "ünï", "cö:d"]

async function rejection(promise: Promise<unknown>): Promise<Error> {
  const error = await promise.then(() => undefined, (caught: unknown) => caught)
  expect(error).toBeInstanceOf(Error)
  return error as Error
}

/** A plan with one datasource whose only readiness requirements are the framework's two startup checks. */
function sealedRuntime(adapter: string) {
  const registry = new FrameworkDefinitionRegistry()
  registry.register({ kind: "datasource", key: "primary", definitionVersion: 1, adapter, capabilities: ["transactions"] })
  registry.register({ kind: "entity", key: "orders", definitionVersion: 1, datasourceKey: "primary", requiredCapabilities: ["transactions"] })
  const plan = compileFramework(registry, { frameworkVersion: "0.5.0", sourceRevision: "integration", availableCapabilities: ["transactions"] })
  return { registry, runtime: new FrameworkRuntimeRegistry(plan, registry) }
}

const schemaCheck: FrameworkStartupCheck = { key: frameworkSchemaCheckKey("primary"), check: async () => undefined }

export function defineLegacyIdempotencyScopeScenarios(driver: LegacyScopeDriver): void {
  describe("legacy idempotency scope migration", () => {
    beforeEach(async () => { await driver.reset() })

    const seedReceipts = async (): Promise<string[]> => {
      const expected: string[] = []
      for (const [index, tenantId] of TENANTS.entries()) {
        for (const rest of ["", REST]) {
          const key = `key-${index}${rest === "" ? "a" : "b"}`
          expect((await driver.acquire(request(legacyScope(tenantId, rest), key))).outcome).toBe("acquired")
          expected.push(`${tenantScopeId(tenantId)}${rest}\u0000${key}`)
        }
      }
      return expected
    }
    const receiptIdentities = async (): Promise<string[]> => (await driver.receipts()).map((row) => `${row.scope}\u0000${row.key}`).sort()

    /** Enqueues one job per scope kind, then rewrites each to the 0.4.x idempotency scope. Returns the expected new scopes by job id. */
    const seedJobs = async (): Promise<Record<string, string>> => {
      const expected: Record<string, string> = {}
      const seed = async (executionScope: JobExecutionScope, key: string, legacy: string, scope: string): Promise<void> => {
        const id = await driver.enqueue({ executionScope, idempotencyKey: key })
        await driver.setJobIdempotency(id, { scope: legacy })
        expected[id] = scope
      }
      await seed({ kind: "tenant", tenantId: "t1" }, "jk1", "tenant:t1", tenantScopeId("t1"))
      await seed({ kind: "tenant", tenantId: "a:b" }, "jk2", "tenant:a:b", tenantScopeId("a:b"))
      await seed({ kind: "tenant", tenantId: "x:1:y" }, "jk3", "tenant:x:1:y", tenantScopeId("x:1:y"))
      await seed({ kind: "platform", platformKey: "default" }, "jk4", "platform", encodeExecutionScopeId({ kind: "platform", platformKey: "default" }))
      await seed({ kind: "platform", platformKey: "ops" }, "jk5", "platform", encodeExecutionScopeId({ kind: "platform", platformKey: "ops" }))
      await seed({ kind: "system", systemKey: "framework" }, "jk6", "system", encodeExecutionScopeId({ kind: "system", systemKey: "framework" }))
      await seed({ kind: "system", systemKey: "probe" }, "jk7", "system", encodeExecutionScopeId({ kind: "system", systemKey: "probe" }))
      return expected
    }
    const jobScopes = async (): Promise<Record<string, string>> => Object.fromEntries(Object.entries(await driver.jobs()).map(([id, row]) => [id, row.idempotencyScope]))

    it("rewrites idempotency records of every tenant id spelling, keeping the :rest suffix, and leaves new-format rows alone", async () => {
      const expected = await seedReceipts()
      const untouched = `${tenantScopeId("t1")}:already`
      await driver.acquire(request(untouched, "new"))
      const result = await driver.migrate()
      expect(result).toEqual({ rewritten: expected.length, conflicts: 0, conflictSamples: [] })
      expect(await receiptIdentities()).toEqual([...expected, `${untouched}\u0000new`].sort())
    })

    it("rewrites job rows from tenant:<id> and the bare platform and system scopes, using the row's own scope key", async () => {
      const expected = await seedJobs()
      const result = await driver.migrate()
      expect(result).toEqual({ rewritten: Object.keys(expected).length, conflicts: 0, conflictSamples: [] })
      expect(await jobScopes()).toEqual(expected)
    })

    it("works in bounded batches of any size", async () => {
      const receipts = await seedReceipts()
      const jobs = await seedJobs()
      const result = await driver.migrate({ batchSize: 2 })
      expect(result).toEqual({ rewritten: receipts.length + Object.keys(jobs).length, conflicts: 0, conflictSamples: [] })
      expect(await receiptIdentities()).toEqual([...receipts].sort())
      expect(await jobScopes()).toEqual(jobs)
    })

    it("is idempotent: a second run changes nothing", async () => {
      const receipts = await seedReceipts()
      const jobs = await seedJobs()
      await driver.migrate()
      expect(await driver.migrate()).toEqual({ rewritten: 0, conflicts: 0, conflictSamples: [] })
      expect(await receiptIdentities()).toEqual([...receipts].sort())
      expect(await jobScopes()).toEqual(jobs)
    })

    it("reports a collision as a conflict and keeps both rows, with the new row untouched", async () => {
      await driver.acquire(request(legacyScope("t1", ":op"), "k", "legacy-fingerprint"))
      await driver.acquire(request(`${tenantScopeId("t1")}:op`, "k", "new-fingerprint"))
      await driver.acquire(request(legacyScope("t2", ":op"), "other"))
      const first = await driver.enqueue({ executionScope: { kind: "tenant", tenantId: "t1" }, idempotencyKey: "jk" })
      const second = await driver.enqueue({ executionScope: { kind: "tenant", tenantId: "t1" }, idempotencyKey: "jk-2" })
      await driver.setJobIdempotency(second, { scope: "tenant:t1", key: "jk" })

      const result = await driver.migrate()
      expect(result.rewritten).toBe(1)
      expect(result.conflicts).toBe(2)
      expect(result.conflictSamples).toEqual(expect.arrayContaining([
        expect.objectContaining({ scope: legacyScope("t1", ":op"), key: "k", reason: "collision" }),
        expect.objectContaining({ scope: "tenant:t1", key: second, reason: "collision" }),
      ]))
      expect(await driver.receipts()).toEqual(expect.arrayContaining([
        { scope: legacyScope("t1", ":op"), key: "k", fingerprint: "legacy-fingerprint" },
        { scope: `${tenantScopeId("t1")}:op`, key: "k", fingerprint: "new-fingerprint" },
        expect.objectContaining({ scope: `${tenantScopeId("t2")}:op`, key: "other" }),
      ]))
      expect((await driver.receipts()).length).toBe(3)
      expect(await jobScopes()).toEqual({ [first]: tenantScopeId("t1"), [second]: "tenant:t1" })
      // Nothing is lost on a second run either; the conflicts are reported again until you resolve them.
      expect((await driver.migrate()).conflicts).toBe(2)
    })

    it("counts a legacy scope it cannot parse as a conflict instead of guessing a tenant", async () => {
      await driver.acquire(request("tenant:garbage", "k"))
      await driver.acquire(request("tenant:05:short", "k2"))
      const result = await driver.migrate()
      expect(result.rewritten).toBe(0)
      expect(result.conflicts).toBe(2)
      expect(result.conflictSamples.map((sample) => sample.reason)).toEqual(["unparseable", "unparseable"])
      expect((await driver.receipts()).map((row) => row.scope).sort()).toEqual(["tenant:05:short", "tenant:garbage"])
    })

    it("refuses a job whose tenant_id and idempotency scope disagree, and rewrites nothing for it", async () => {
      const id = await driver.enqueue({ executionScope: { kind: "tenant", tenantId: "t1" }, idempotencyKey: "jk" })
      await driver.setJobIdempotency(id, { scope: "tenant:t2" })
      const error = await rejection(driver.migrate())
      expect(error).toBeInstanceOf(ConfigurationError)
      expect(error.message).toBe(`Job ${id} has an idempotency scope that disagrees with its tenant_id and scope columns, so it cannot be migrated. Fix: repair or remove the row, then run migrateLegacyIdempotencyScopes again`)
      expect(await jobScopes()).toEqual({ [id]: "tenant:t2" })
      // A platform job claiming the bare tenant spelling is refused too.
      await driver.setJobIdempotency(id, { scope: "platform" })
      expect((await rejection(driver.migrate())).message).toContain(`Job ${id}`)
    })

    it("fails the startup check while a legacy row remains, naming the helper, and passes after the migration", async () => {
      await seedReceipts()
      await seedJobs()
      const failure = await rejection(driver.check("primary").check())
      expect(failure).toBeInstanceOf(ConfigurationError)
      expect(failure.message).toMatch(/^framework schema check failed for datasource primary: .* tables still hold idempotency scopes in the removed pre-0.5.0 encoding \(.*\)\. Fix: for datasource primary, run migrateLegacyIdempotencyScopes once during a maintenance window/)
      expect(failure.message).not.toContain("tenant:2:")
      await driver.migrate()
      await expect(driver.check("primary").check()).resolves.toBeUndefined()
    })

    it("fails the startup check for a job table alone, and for the bare platform and system scopes", async () => {
      const id = await driver.enqueue({ executionScope: { kind: "system", systemKey: "framework" }, idempotencyKey: "jk" })
      await expect(driver.check("primary").check()).resolves.toBeUndefined()
      await driver.setJobIdempotency(id, { scope: "system" })
      expect((await rejection(driver.check("primary").check())).message).toContain("migrateLegacyIdempotencyScopes")
      await driver.migrate()
      await expect(driver.check("primary").check()).resolves.toBeUndefined()
    })

    it("keeps the runtime SEALED until the migration has run, then reaches READY", async () => {
      await driver.acquire(request(legacyScope("t1", REST), "k"))
      const { registry, runtime } = sealedRuntime(driver.adapter)
      const checks = () => [schemaCheck, driver.check("primary")]
      expect((await rejection(runtime.readyAfterStartupChecks({ startupChecks: checks() }))).message).toContain("run migrateLegacyIdempotencyScopes")
      expect(registry.state).toBe("SEALED")
      await driver.migrate()
      await runtime.readyAfterStartupChecks({ startupChecks: checks() })
      expect(registry.state).toBe("READY")
    })

    it("replays the stored response for the same request after the migration, and refuses a different fingerprint", async () => {
      const rest = ":orders:create:principal:p"
      const acquired = await driver.acquire(request(legacyScope("a:b", rest), "replay-key", "fp-1"))
      if (acquired.outcome !== "acquired") throw new Error("expected a reservation")
      await driver.commit({ scope: legacyScope("a:b", rest), key: "replay-key", fingerprint: "fp-1", token: acquired.token })
      await driver.complete({ ...request(legacyScope("a:b", rest), "replay-key", "fp-1"), token: acquired.token, result: { status: 201, body: { id: "created" } } })

      await driver.migrate()
      expect(await driver.acquire(request(`${tenantScopeId("a:b")}${rest}`, "replay-key", "fp-1"))).toEqual({ outcome: "replay", result: { status: 201, body: { id: "created" } } })
      expect((await driver.acquire(request(`${tenantScopeId("a:b")}${rest}`, "replay-key", "fp-other"))).outcome).toBe("conflict")
    })

    it("returns the existing job for a replayed enqueue and for a requester lookup after the migration", async () => {
      const id = await driver.enqueue({ executionScope: { kind: "tenant", tenantId: "a:b" }, idempotencyKey: "job-key" })
      const platform = await driver.enqueue({ executionScope: { kind: "platform", platformKey: "default" }, idempotencyKey: "platform-key" })
      await driver.setJobIdempotency(id, { scope: "tenant:a:b" })
      await driver.setJobIdempotency(platform, { scope: "platform" })
      const tenant: JobRequester = { scope: "tenant", tenantId: "a:b", actorId: "it" }
      const platformRequester: JobRequester = { scope: "platform", actorId: "it" }
      expect(await driver.lookup(tenant, "job-key")).toBeNull()

      await driver.migrate()
      expect(await driver.lookup(tenant, "job-key")).toBe(id)
      expect(await driver.enqueue({ executionScope: { kind: "tenant", tenantId: "a:b" }, idempotencyKey: "job-key" })).toBe(id)
      expect(await driver.lookup(platformRequester, "platform-key")).toBe(platform)
      expect(await driver.enqueue({ executionScope: { kind: "platform", platformKey: "default" }, idempotencyKey: "platform-key" })).toBe(platform)
      expect(Object.keys(await driver.jobs()).sort()).toEqual([id, platform].sort())
    })

    it("a tenant requester only ever finds its own jobs by idempotency key", async () => {
      const id = await driver.enqueue({ executionScope: { kind: "tenant", tenantId: "t1" }, idempotencyKey: "shared-key" })
      await driver.enqueue({ executionScope: { kind: "tenant", tenantId: "t2" }, idempotencyKey: "shared-key" })
      expect(await driver.lookup({ scope: "tenant", tenantId: "t1", actorId: "it" }, "shared-key")).toBe(id)
      expect(await driver.lookup({ scope: "tenant", tenantId: "t3", actorId: "it" }, "shared-key")).toBeNull()
      expect(await driver.lookup({ scope: "platform", actorId: "it" }, "shared-key")).toBeNull()
    })
  })
}
