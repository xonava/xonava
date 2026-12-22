import { describe, expect, it } from "vitest"
import { jobFence } from "../../drizzle-shared/__tests__/fenceFixtures"
import { getTableColumns } from "drizzle-orm"
import { integer, pgTable, text, timestamp } from "drizzle-orm/pg-core"
import { createDrizzleJobStore, LEASE_EXPIRED_ON_FINAL_ATTEMPT } from "../drizzleJobStore"
import { createScriptedDb, renderSql, type ScriptedHandler, type ScriptedOp } from "../../__tests__/support/scriptedDb"

const jobs = pgTable("platform_jobs", {
  id: text("id").primaryKey(), jobType: text("job_type"), jobVersion: integer("job_version"), tenantId: text("tenant_id"), scope: text("scope"), scopeKey: text("scope_key"), payload: text("payload"),
  status: text("status"), priority: integer("priority"), attempts: integer("attempts"), maxAttempts: integer("max_attempts"), runAt: timestamp("run_at"), nextAttemptAt: timestamp("next_attempt_at"),
  leaseOwner: text("lease_owner"), leaseExpiresAt: timestamp("lease_expires_at"), claimToken: text("claim_token"), idempotencyKey: text("idempotency_key"), idempotencyScope: text("idempotency_scope"),
  fingerprint: text("fingerprint"), correlationId: text("correlation_id"), lastError: text("last_error"), resultPayload: text("result_payload"), metadata: text("metadata"),
  createdAt: timestamp("created_at"), startedAt: timestamp("started_at"), completedAt: timestamp("completed_at"), partitionKey: text("partition_key"),
})
const executions = pgTable("platform_job_executions", {
  id: text("id").primaryKey(), jobId: text("job_id"), attempt: integer("attempt"), workerId: text("worker_id"), status: text("status"), errorMessage: text("error_message"),
  startedAt: timestamp("started_at"), finishedAt: timestamp("finished_at"),
})
const jobColumns = getTableColumns(jobs) as Record<string, unknown>
const execColumns = getTableColumns(executions) as Record<string, unknown>

const RUN_AT = new Date("2026-01-01T00:00:00.000Z")
const STARTED_AT = new Date("2026-01-01T00:00:05.000Z")
const system = { scope: "system" } as never
const jobRow = (overrides: Record<string, unknown> = {}) => ({
  id: "j1", jobType: "mail", jobVersion: 1, tenantId: null, scope: "system", scopeKey: null, payload: '{"a":1}', status: "pending", priority: 0, attempts: 0, maxAttempts: 3,
  runAt: RUN_AT, nextAttemptAt: RUN_AT, leaseOwner: null, leaseExpiresAt: null, claimToken: null, idempotencyKey: null, fingerprint: "v1:abc", correlationId: null,
  lastError: null, resultPayload: null, metadata: null, partitionKey: null, createdAt: RUN_AT, startedAt: null, completedAt: null, ...overrides,
})

interface BuildOptions { sweep?: number; history?: "best_effort" | "required"; atomic?: (request: Record<string, unknown>) => unknown }
function build(handler: ScriptedHandler, options: BuildOptions = {}) {
  const scripted = createScriptedDb("pg", handler, options.atomic ? { atomicJobTransition: options.atomic } : {})
  const store = createDrizzleJobStore(scripted.db as never, {
    jobsTable: jobs, executionsTable: executions,
    ...(options.history ? { executionHistory: options.history } : {}),
    ...(options.sweep !== undefined ? { deadLetterSweepLimit: options.sweep } : {}),
    columnMap: { jobs: jobColumns as never, executions: execColumns as never },
  })
  return { store, ops: scripted.ops }
}
const affected = (rowCount: number) => ({ rowCount })
const norm = (sql: string | undefined) => (sql ?? "").replace(/\s+/g, " ")
const whereOf = (op: ScriptedOp | undefined) => ({ sql: norm(op?.where?.sql), params: op?.where?.params })
const J = '"platform_jobs".'
const sqlOf = (value: unknown) => { const r = renderSql("pg", value); return { sql: norm(r?.sql), params: r?.params } }
const EXPIRED = `${J}"status" = $1 and ${J}"lease_expires_at" < now() and ${J}"attempts" >= ${J}"max_attempts"`

describe("PostgreSQL job store: capabilities", () => {
  it("always reserves and starts, and writes terminal history atomically exactly in required mode", () => {
    expect(build(() => []).store.capabilities).toEqual({ reserveStart: true, atomicTerminalHistory: false, tenantFairness: true })
    expect(build(() => [], { history: "best_effort" }).store.capabilities).toEqual({ reserveStart: true, atomicTerminalHistory: false, tenantFairness: true })
    expect(build(() => [], { history: "required", atomic: () => ({ applied: true }) }).store.capabilities).toEqual({ reserveStart: true, atomicTerminalHistory: true, tenantFairness: true })
  })
})

describe("PostgreSQL job store: reservations in decoded rows", () => {
  const read = async (row: Record<string, unknown>) => (await build(() => [row]).store.getById({ id: "j1", requester: system }))!

  it("a running row without startedAt is a reservation: no attempt is counted for it yet", async () => {
    const reserved = await read(jobRow({ status: "running", attempts: 2, startedAt: null, leaseOwner: "w", claimToken: "t" }))
    expect(reserved).toMatchObject({ reserved: true, currentAttempt: 2, attemptsCompleted: 2, startedAt: null })
  })

  it("a started or non-running row is not a reservation and keeps the attempts-minus-one rule", async () => {
    expect(await read(jobRow({ status: "running", attempts: 2, startedAt: RUN_AT }))).toMatchObject({ reserved: false, currentAttempt: 2, attemptsCompleted: 1 })
    expect(await read(jobRow({ status: "pending", attempts: 1, startedAt: null }))).toMatchObject({ reserved: false, currentAttempt: 1, attemptsCompleted: 0 })
    expect(await read(jobRow({ status: "retrying", attempts: 0, startedAt: null }))).toMatchObject({ reserved: false, attemptsCompleted: 0 })
  })
})

describe("PostgreSQL job store: start", () => {
  const OWNED = `(${J}"id" = $1 and ${J}"lease_owner" = $2 and ${J}"claim_token" = $3 and ${J}"status" = $4)`

  it("counts the attempt and stamps startedAt in one UPDATE fenced on worker, token, a live lease and an unstarted reservation", async () => {
    const f = build((op) => (op.returning ? [jobRow({ status: "running", attempts: 1, startedAt: STARTED_AT, leaseOwner: "w", claimToken: "t" })] : []))
    const result = await f.store.start!({ jobId: "j1", fence: jobFence("j1", "w", "t"), now: STARTED_AT })
    expect(result).toMatchObject({ applied: true, job: { id: "j1", status: "running", reserved: false, currentAttempt: 1, attemptsCompleted: 0, claimToken: "t", startedAt: STARTED_AT } })
    expect(f.ops).toHaveLength(1)
    const [update] = f.ops
    expect(update).toMatchObject({ kind: "update", returning: true })
    expect(whereOf(update)).toEqual({
      sql: `(${OWNED} and ${J}"started_at" is null and ${J}"attempts" < ${J}"max_attempts" and ${J}"lease_expires_at" > now())`,
      params: ["j1", "w", "t", "running"],
    })
    expect(Object.keys(update!.set as object)).toEqual(["attempts", "startedAt"])
    expect(sqlOf((update!.set as { attempts: unknown }).attempts)).toEqual({ sql: `${J}"attempts" + 1`, params: [] })
    expect((update!.set as { startedAt: unknown }).startedAt).toBe(STARTED_AT)
  })

  it("stamps the database clock when no instant is given", async () => {
    const f = build((op) => (op.returning ? [jobRow({ status: "running", attempts: 1, startedAt: STARTED_AT })] : []))
    await f.store.start!({ jobId: "j1", fence: jobFence("j1", "w", "t")})
    expect(sqlOf((f.ops[0]!.set as { startedAt: unknown }).startedAt)).toEqual({ sql: "now()", params: [] })
  })

  it("a current claim that is already started (or out of attempts) is INVALID_STATE", async () => {
    const f = build((op) => (op.kind === "select" ? [jobRow({ status: "running" })] : []))
    expect(await f.store.start!({ jobId: "j1", fence: jobFence("j1", "w", "t")})).toEqual({ applied: false, reason: "INVALID_STATE" })
    expect(f.ops.map((op) => op.kind)).toEqual(["update", "select"])
    expect(whereOf(f.ops[1])).toEqual({ sql: `(${OWNED} and ${J}"lease_expires_at" > now())`, params: ["j1", "w", "t", "running"] })
    expect(f.ops[1]).toMatchObject({ limit: 1 })
  })

  it("a stale token, another worker or a lapsed lease is fenced-out", async () => {
    const f = build(() => [])
    expect(await f.store.start!({ jobId: "j1", fence: jobFence("j1", "w", "stale")})).toEqual({ applied: false, reason: "fenced-out" })
  })

  it("validates the worker id before touching the database", async () => {
    const f = build(() => [])
    await expect(f.store.start!({ jobId: "j1", fence: jobFence("j1", "w".repeat(101), "t")})).rejects.toThrow('workerId refused: it exceeds the maximum of 100 bytes. Fix: shrink the value, and keep bulk data elsewhere.')
    expect(f.ops).toEqual([])
    await expect(f.store.start!({ jobId: "j1", fence: jobFence("j1", "w".repeat(100), "t")})).resolves.toMatchObject({ applied: false })
  })
})

describe("PostgreSQL job store: dead-lettering an exhausted expired lease in claimDue", () => {
  const expiredRow = (overrides: Record<string, unknown> = {}) => jobRow({ id: "stuck", status: "running", attempts: 3, maxAttempts: 3, leaseOwner: "w-old", claimToken: "tok", leaseExpiresAt: RUN_AT, startedAt: RUN_AT, ...overrides })
  const sweepHandler = (rows: unknown[], rest: ScriptedHandler = () => affected(1)): ScriptedHandler => (op) => (op.kind === "select" ? (op.limit === 100 || op.limit === 7 ? rows : []) : op.returning ? [] : rest(op))
  const claim = (store: ReturnType<typeof build>["store"]) => store.claimDue({ workerId: "w", leaseDurationMs: 1_000, limit: 1, requester: system, now: RUN_AT })

  it("deadLetterSweepLimit sets the sweep size, and a value outside 1 to 1000 is refused at startup with a Fix", async () => {
    const f = build(sweepHandler([]), { sweep: 7 })
    await claim(f.store)
    expect(f.ops[0]).toMatchObject({ kind: "select", limit: 7 })
    for (const bad of [0, 1001, 1.5, Number.NaN]) expect(() => build(() => [], { sweep: bad })).toThrow(/deadLetterSweepLimit must be a whole number from 1 to 1000 \(default 100\).*Fix:/)
  })

  it("reads at most 100 expired final attempts in the requester's scope before claiming", async () => {
    const f = build(sweepHandler([]))
    await claim(f.store)
    const [sweep, claimUpdate] = f.ops
    expect(sweep).toMatchObject({ kind: "select", limit: 100 })
    expect(whereOf(sweep)).toEqual({ sql: `(${EXPIRED} and ${J}"scope" = $2)`, params: ["running", "system"] })
    expect(claimUpdate).toMatchObject({ kind: "update", returning: true })
  })

  it("best effort: a fenced UPDATE per row, then its history row with the previous worker and attempt", async () => {
    const f = build(sweepHandler([expiredRow()]))
    await claim(f.store)
    const [, update, history] = f.ops
    expect(update).toMatchObject({ kind: "update" })
    expect(whereOf(update)).toEqual({
      sql: `((${EXPIRED} and ${J}"scope" = $2) and ${J}"id" = $3 and ${J}"claim_token" = $4)`,
      params: ["running", "system", "stuck", "tok"],
    })
    expect(Object.keys(update!.set as object)).toEqual(["status", "lastError", "completedAt", "leaseOwner", "claimToken", "leaseExpiresAt"])
    expect(update!.set).toMatchObject({ status: "dead_letter", lastError: LEASE_EXPIRED_ON_FINAL_ATTEMPT, leaseOwner: null, claimToken: null, leaseExpiresAt: null })
    expect(sqlOf((update!.set as { completedAt: unknown }).completedAt)).toEqual({ sql: "now()", params: [] })
    expect(history).toMatchObject({ kind: "insert" })
    expect(history!.values).toEqual({ id: expect.any(String), jobId: "stuck", attempt: 3, workerId: "w-old", status: "dead_letter", errorMessage: LEASE_EXPIRED_ON_FINAL_ATTEMPT, startedAt: expect.any(Date), finishedAt: expect.any(Date) })
  })

  it("best effort: a row another claimer already dead-lettered gets no history row", async () => {
    const f = build(sweepHandler([expiredRow()], () => affected(0)))
    await claim(f.store)
    expect(f.ops.map((op) => op.kind)).toEqual(["select", "update", "update"])
  })

  it("best effort: a history failure never blocks the claim", async () => {
    const f = build((op) => { if (op.kind === "insert") throw new Error("history down"); return sweepHandler([expiredRow()])(op) })
    await expect(claim(f.store)).resolves.toEqual([])
    expect(f.ops.map((op) => op.kind)).toEqual(["select", "update", "insert", "update"])
  })

  it("a row without a lease owner is attributed to lease-expiry, and one without a token is fenced on a NULL token", async () => {
    const f = build(sweepHandler([expiredRow({ leaseOwner: null, claimToken: null })]))
    await claim(f.store)
    expect(whereOf(f.ops[1])).toEqual({ sql: `((${EXPIRED} and ${J}"scope" = $2) and ${J}"id" = $3 and ${J}"claim_token" is null)`, params: ["running", "system", "stuck"] })
    expect(f.ops[2]!.values).toMatchObject({ workerId: "lease-expiry" })
  })

  it("every expired row is handled on its own", async () => {
    const f = build(sweepHandler([expiredRow({ id: "a", claimToken: "ta" }), expiredRow({ id: "b", claimToken: "tb", attempts: 5, maxAttempts: 5 })]))
    await claim(f.store)
    expect(f.ops.map((op) => op.kind)).toEqual(["select", "update", "insert", "update", "insert", "update"])
    expect(f.ops[2]!.values).toMatchObject({ jobId: "a", attempt: 3 })
    expect(f.ops[4]!.values).toMatchObject({ jobId: "b", attempt: 5 })
  })

  it("required: the dead-lettering and its history row go through one atomic transition", async () => {
    const requests: Record<string, unknown>[] = []
    const f = build(sweepHandler([expiredRow()]), { history: "required", atomic: (request) => { requests.push(request); return { applied: true, historyId: (request.historyValues as { id: string }).id } } })
    await claim(f.store)
    expect(f.ops.map((op) => op.kind)).toEqual(["select", "update"])
    expect(requests).toHaveLength(1)
    const request = requests[0]!
    const history = request.historyValues as Record<string, unknown>
    expect(request.updateTable).toBe(jobs)
    expect(request.historyTable).toBe(executions)
    expect(sqlOf(request.updateWhere)).toEqual({ sql: `((${EXPIRED} and ${J}"scope" = $2) and ${J}"id" = $3 and ${J}"claim_token" = $4)`, params: ["running", "system", "stuck", "tok"] })
    expect(request.updateSet).toMatchObject({ status: "dead_letter", lastError: LEASE_EXPIRED_ON_FINAL_ATTEMPT, leaseOwner: null, claimToken: history.id, leaseExpiresAt: null })
    expect(sqlOf((request.updateSet as { completedAt: unknown }).completedAt)).toEqual({ sql: "now()", params: [] })
    expect(sqlOf(request.historyWhere)).toEqual({ sql: `${J}"claim_token" = $1`, params: [history.id] })
    expect(history).toEqual({ id: expect.any(String), jobId: "stuck", attempt: 3, workerId: "w-old", status: "dead_letter", errorMessage: LEASE_EXPIRED_ON_FINAL_ATTEMPT, startedAt: expect.any(Date), finishedAt: expect.any(Date) })
  })

  it("required: a failing atomic transition leaves the job for the next claim and the claim proceeds", async () => {
    const f = build(sweepHandler([expiredRow()]), { history: "required", atomic: () => { throw Object.assign(new Error("history constraint"), { code: "23514" }) } })
    await expect(claim(f.store)).resolves.toEqual([])
    expect(f.ops.map((op) => op.kind)).toEqual(["select", "update"])
  })
})

describe("PostgreSQL job store: release and the started-attempt fence", () => {
  it("only a started claim gives its attempt back", async () => {
    const f = build(() => affected(1))
    await f.store.release({ jobId: "j", fence: jobFence("j", "w", "t"), nextAttemptAt: RUN_AT, reason: "r" })
    expect(sqlOf((f.ops[0]!.set as { attempts: unknown }).attempts).sql).toBe(`CASE WHEN ${J}"started_at" IS NOT NULL AND ${J}"attempts" > 0 THEN ${J}"attempts" - 1 ELSE ${J}"attempts" END`)
  })

  it("completing, retrying and failing are fenced on a started attempt in every history mode", async () => {
    const requests: Record<string, unknown>[] = []
    const atomic = (request: Record<string, unknown>) => { requests.push(request); return { applied: true, historyId: (request.historyValues as { id: string }).id } }
    const args = { jobId: "j", fence: jobFence("j", "w", "t"), attempt: 1 }
    const best = build(() => affected(1))
    await best.store.markSucceeded(args)
    await best.store.markRetrying({ ...args, error: "e", nextAttemptAt: RUN_AT })
    await best.store.markFailed({ ...args, error: "e", status: "failed" })
    const required = build(() => [], { history: "required", atomic })
    await required.store.markSucceeded(args)
    await required.store.markRetrying({ ...args, error: "e", nextAttemptAt: RUN_AT })
    await required.store.markFailed({ ...args, error: "e", status: "failed" })
    const wheres = [...[0, 2, 4].map((index) => whereOf(best.ops[index]).sql), ...requests.map((request) => sqlOf(request.updateWhere).sql)]
    expect(wheres).toHaveLength(6)
    for (const where of wheres) expect(where).toContain(`${J}"attempts" = $4 and ${J}"started_at" is not null and`)
  })
})
