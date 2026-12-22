import { describe, expect, it } from "vitest"
import { jobFence } from "../../drizzle-shared/__tests__/fenceFixtures"
import { getTableColumns } from "drizzle-orm"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { createDrizzleJobStore } from "../drizzleJobStore"
import { createScriptedDb, renderSql, type ScriptedHandler, type ScriptedOp } from "../../__tests__/support/scriptedDb"

const ts = (name: string) => integer(name, { mode: "timestamp_ms" })
const jobs = sqliteTable("platform_jobs", {
  id: text("id").primaryKey(), jobType: text("job_type"), jobVersion: integer("job_version"), tenantId: text("tenant_id"), scope: text("scope"), scopeKey: text("scope_key"), payload: text("payload"),
  status: text("status"), priority: integer("priority"), attempts: integer("attempts"), maxAttempts: integer("max_attempts"), runAt: ts("run_at"), nextAttemptAt: ts("next_attempt_at"),
  leaseOwner: text("lease_owner"), leaseExpiresAt: ts("lease_expires_at"), claimToken: text("claim_token"), idempotencyKey: text("idempotency_key"), idempotencyScope: text("idempotency_scope"),
  fingerprint: text("fingerprint"), correlationId: text("correlation_id"), lastError: text("last_error"), resultPayload: text("result_payload"), metadata: text("metadata"),
  createdAt: ts("created_at"), startedAt: ts("started_at"), completedAt: ts("completed_at"), partitionKey: text("partition_key"),
})
const executions = sqliteTable("platform_job_executions", {
  id: text("id").primaryKey(), jobId: text("job_id"), attempt: integer("attempt"), workerId: text("worker_id"), status: text("status"), errorMessage: text("error_message"),
  startedAt: ts("started_at"), finishedAt: ts("finished_at"),
})
const jobColumns = getTableColumns(jobs) as Record<string, unknown>
const execColumns = getTableColumns(executions) as Record<string, unknown>

const RUN_AT = new Date("2026-01-01T00:00:00.000Z")
const STARTED_AT = new Date("2026-01-01T00:00:05.000Z")
const system = { scope: "system" } as never
const jobRow = (overrides: Record<string, unknown> = {}) => ({
  id: "j1", jobType: "mail", jobVersion: 1, tenantId: null, scope: "system", scopeKey: null, payload: '{"a":1}', status: "pending", priority: 0, attempts: 0, maxAttempts: 3,
  runAt: RUN_AT.getTime(), nextAttemptAt: RUN_AT.getTime(), leaseOwner: null, leaseExpiresAt: null, claimToken: null, idempotencyKey: null, fingerprint: "v1:abc", correlationId: null,
  lastError: null, resultPayload: null, metadata: null, partitionKey: null, createdAt: RUN_AT.getTime(), startedAt: null, completedAt: null, ...overrides,
})

interface BuildOptions { sweep?: number; history?: "best_effort" | "required"; atomic?: (request: Record<string, unknown>) => unknown; returning?: (table: unknown, data: unknown, where: unknown) => unknown[] }
function build(handler: ScriptedHandler, options: BuildOptions = {}) {
  const scripted = createScriptedDb("sqlite", handler, options.atomic ? { atomicJobTransition: options.atomic } : {})
  const db = options.returning ? { ...scripted.db, updateReturning: async (table: unknown, data: unknown, where: unknown) => options.returning!(table, data, where) } : scripted.db
  const store = createDrizzleJobStore(db as never, {
    jobsTable: jobs, executionsTable: executions,
    ...(options.history ? { executionHistory: options.history } : {}),
    ...(options.sweep !== undefined ? { deadLetterSweepLimit: options.sweep } : {}),
    columnMap: { jobs: jobColumns as never, executions: execColumns as never },
  })
  return { store, ops: scripted.ops }
}
const changes = (n: number) => ({ meta: { changes: n } })
const norm = (sql: string | undefined) => (sql ?? "").replace(/\s+/g, " ")
const whereOf = (op: ScriptedOp | undefined) => ({ sql: norm(op?.where?.sql), params: op?.where?.params })
const J = '"platform_jobs".'
const CUR = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)"
const sqlOf = (value: unknown) => { const r = renderSql("sqlite", value); return { sql: norm(r?.sql), params: r?.params } }
const EXPIRED = `${J}"status" = ? and ${J}"lease_expires_at" < ${CUR} and ${J}"attempts" >= ${J}"max_attempts"`
const nowMs = expect.any(Date)

describe("D1 job store: capabilities", () => {
  it("always reserves and starts, and writes terminal history atomically exactly in required mode", () => {
    expect(build(() => []).store.capabilities).toEqual({ reserveStart: true, atomicTerminalHistory: false, tenantFairness: true })
    expect(build(() => [], { history: "required", atomic: () => ({ applied: true }) }).store.capabilities).toEqual({ reserveStart: true, atomicTerminalHistory: true, tenantFairness: true })
  })
})

describe("D1 job store: reservations in decoded rows", () => {
  const read = async (row: Record<string, unknown>) => (await build(() => [row]).store.getById({ id: "j1", requester: system }))!

  it("a running row without startedAt is a reservation: no attempt is counted for it yet", async () => {
    expect(await read(jobRow({ status: "running", attempts: 2, startedAt: null }))).toMatchObject({ reserved: true, currentAttempt: 2, attemptsCompleted: 2 })
  })

  it("a started or non-running row is not a reservation and keeps the attempts-minus-one rule", async () => {
    expect(await read(jobRow({ status: "running", attempts: 2, startedAt: RUN_AT.getTime() }))).toMatchObject({ reserved: false, currentAttempt: 2, attemptsCompleted: 1 })
    expect(await read(jobRow({ status: "pending", attempts: 1, startedAt: null }))).toMatchObject({ reserved: false, attemptsCompleted: 0 })
  })
})

describe("D1 job store: start", () => {
  const OWNED = `(${J}"id" = ? and ${J}"lease_owner" = ? and ${J}"claim_token" = ? and ${J}"status" = ?)`
  const UNSTARTED = `${OWNED} and ${J}"started_at" is null and ${J}"attempts" < ${J}"max_attempts" and ${J}"lease_expires_at" > ${CUR}`
  const startedRow = jobRow({ status: "running", attempts: 1, startedAt: STARTED_AT.getTime(), leaseOwner: "w", claimToken: "t" })

  it("counts the attempt and stamps startedAt in one UPDATE ... RETURNING when the session offers it", async () => {
    const seen: { data: Record<string, unknown>; where: unknown }[] = []
    const f = build(() => [], { returning: (_table, data, where) => { seen.push({ data: data as Record<string, unknown>, where }); return [startedRow] } })
    const result = await f.store.start!({ jobId: "j1", fence: jobFence("j1", "w", "t"), now: STARTED_AT })
    expect(result).toMatchObject({ applied: true, job: { id: "j1", reserved: false, currentAttempt: 1, attemptsCompleted: 0, claimToken: "t", startedAt: STARTED_AT } })
    expect(f.ops).toEqual([])
    expect(Object.keys(seen[0]!.data)).toEqual(["attempts", "startedAt"])
    expect(sqlOf(seen[0]!.data.attempts)).toEqual({ sql: `${J}"attempts" + 1`, params: [] })
    expect(seen[0]!.data.startedAt).toBe(STARTED_AT)
    expect(sqlOf(seen[0]!.where)).toEqual({ sql: `(${UNSTARTED})`, params: ["j1", "w", "t", "running"] })
  })

  it("defaults the started instant to the current time", async () => {
    const seen: Record<string, unknown>[] = []
    const f = build(() => [], { returning: (_table, data) => { seen.push(data as Record<string, unknown>); return [startedRow] } })
    const before = Date.now()
    await f.store.start!({ jobId: "j1", fence: jobFence("j1", "w", "t")})
    const stamp = (seen[0]!.startedAt as Date).getTime()
    expect(stamp).toBeGreaterThanOrEqual(before)
    expect(stamp).toBeLessThanOrEqual(Date.now())
  })

  it("without RETURNING it updates, then reads the row back by its unchanged claim", async () => {
    const f = build((op) => (op.kind === "select" ? [startedRow] : changes(1)))
    const result = await f.store.start!({ jobId: "j1", fence: jobFence("j1", "w", "t"), now: STARTED_AT })
    expect(result).toMatchObject({ applied: true, job: { id: "j1", reserved: false, currentAttempt: 1 } })
    expect(f.ops.map((op) => op.kind)).toEqual(["update", "select"])
    expect(whereOf(f.ops[0])).toEqual({ sql: `(${UNSTARTED})`, params: ["j1", "w", "t", "running"] })
    expect(f.ops[0]!.set).toMatchObject({ startedAt: STARTED_AT })
    expect(whereOf(f.ops[1])).toEqual({ sql: OWNED, params: ["j1", "w", "t", "running"] })
    expect(f.ops[1]).toMatchObject({ limit: 1 })
  })

  it("a cancel that lands between the update and the read-back hides the job: INVALID_STATE", async () => {
    const f = build((op) => (op.kind === "select" ? [] : changes(1)))
    expect(await f.store.start!({ jobId: "j1", fence: jobFence("j1", "w", "t")})).toEqual({ applied: false, reason: "INVALID_STATE" })
  })

  it("a current claim that is already started is INVALID_STATE, a stale one fenced-out", async () => {
    const started = build((op) => (op.kind === "select" ? [startedRow] : changes(0)))
    expect(await started.store.start!({ jobId: "j1", fence: jobFence("j1", "w", "t")})).toEqual({ applied: false, reason: "INVALID_STATE" })
    expect(started.ops.map((op) => op.kind)).toEqual(["update", "select"])
    expect(whereOf(started.ops[1])).toEqual({ sql: `(${OWNED} and ${J}"lease_expires_at" > ${CUR})`, params: ["j1", "w", "t", "running"] })
    const stale = build((op) => (op.kind === "select" ? [] : changes(0)))
    expect(await stale.store.start!({ jobId: "j1", fence: jobFence("j1", "w", "stale")})).toEqual({ applied: false, reason: "fenced-out" })
    const noRows = build(() => [], { returning: () => [] })
    expect(await noRows.store.start!({ jobId: "j1", fence: jobFence("j1", "w", "stale")})).toEqual({ applied: false, reason: "fenced-out" })
  })

  it("validates the worker id before touching the database", async () => {
    const f = build(() => [])
    await expect(f.store.start!({ jobId: "j1", fence: jobFence("j1", "w".repeat(101), "t")})).rejects.toThrow('workerId refused: it exceeds the maximum of 100 bytes. Fix: shrink the value, and keep bulk data elsewhere.')
    expect(f.ops).toEqual([])
  })
})

describe("D1 job store: dead-lettering an exhausted expired lease in claimDue", () => {
  const expiredRow = (overrides: Record<string, unknown> = {}) => jobRow({ id: "stuck", status: "running", attempts: 3, maxAttempts: 3, leaseOwner: "w-old", claimToken: "tok", leaseExpiresAt: 1, startedAt: 1, ...overrides })
  const sweepHandler = (rows: unknown[], rest: ScriptedHandler = () => changes(1)): ScriptedHandler => (op) => (op.kind === "select" ? (op.limit === 100 ? rows : []) : rest(op))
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
    expect(f.ops[0]).toMatchObject({ kind: "select", limit: 100 })
    expect(whereOf(f.ops[0])).toEqual({ sql: `(${EXPIRED} and ${J}"scope" = ?)`, params: ["running", "system"] })
  })

  it("best effort: a fenced UPDATE per row, then its history row with the previous worker and attempt", async () => {
    const f = build(sweepHandler([expiredRow()]))
    await claim(f.store)
    const [, update, history] = f.ops
    expect(whereOf(update)).toEqual({ sql: `((${EXPIRED} and ${J}"scope" = ?) and ${J}"id" = ? and ${J}"claim_token" = ?)`, params: ["running", "system", "stuck", "tok"] })
    expect(Object.keys(update!.set as object)).toEqual(["status", "lastError", "completedAt", "leaseOwner", "leaseExpiresAt", "claimToken"])
    expect(update!.set).toMatchObject({ status: "dead_letter", lastError: "LEASE_EXPIRED_AFTER_FINAL_ATTEMPT", completedAt: RUN_AT, leaseOwner: null, leaseExpiresAt: null, claimToken: null })
    expect(history).toMatchObject({ kind: "insert" })
    expect(history!.values).toEqual({ id: expect.any(String), jobId: "stuck", attempt: 3, workerId: "w-old", status: "dead_letter", errorMessage: "LEASE_EXPIRED_AFTER_FINAL_ATTEMPT", startedAt: RUN_AT, finishedAt: RUN_AT })
  })

  it("best effort: a row another claimer already dead-lettered gets no history row", async () => {
    const f = build(sweepHandler([expiredRow()], () => changes(0)))
    await claim(f.store)
    expect(f.ops.map((op) => op.kind)).toEqual(["select", "update", "select"])
  })

  it("a row without a lease owner is attributed to lease-expiry, and one without a token is fenced on a NULL token", async () => {
    const f = build(sweepHandler([expiredRow({ leaseOwner: null, claimToken: null })]))
    await claim(f.store)
    expect(whereOf(f.ops[1])).toEqual({ sql: `((${EXPIRED} and ${J}"scope" = ?) and ${J}"id" = ? and ${J}"claim_token" is null)`, params: ["running", "system", "stuck"] })
    expect(f.ops[2]!.values).toMatchObject({ workerId: "lease-expiry" })
  })

  it("every expired row is handled on its own", async () => {
    const f = build(sweepHandler([expiredRow({ id: "a", claimToken: "ta" }), expiredRow({ id: "b", claimToken: "tb", attempts: 5, maxAttempts: 5 })]))
    await claim(f.store)
    expect(f.ops.slice(0, 5).map((op) => op.kind)).toEqual(["select", "update", "insert", "update", "insert"])
    expect(f.ops[2]!.values).toMatchObject({ jobId: "a", attempt: 3 })
    expect(f.ops[4]!.values).toMatchObject({ jobId: "b", attempt: 5 })
  })

  it("required: the dead-lettering and its history row go through one atomic batch", async () => {
    const requests: Record<string, unknown>[] = []
    const f = build(sweepHandler([expiredRow()]), { history: "required", atomic: (request) => { requests.push(request); return { applied: true, historyId: (request.historyValues as { id: string }).id } } })
    await claim(f.store)
    expect(f.ops.slice(0, 2).map((op) => op.kind)).toEqual(["select", "select"])
    expect(requests).toHaveLength(1)
    const request = requests[0]!
    const history = request.historyValues as Record<string, unknown>
    expect(request.updateTable).toBe(jobs)
    expect(request.historyTable).toBe(executions)
    expect(sqlOf(request.updateWhere)).toEqual({ sql: `((${EXPIRED} and ${J}"scope" = ?) and ${J}"id" = ? and ${J}"claim_token" = ?)`, params: ["running", "system", "stuck", "tok"] })
    expect(request.updateSet).toEqual({ status: "dead_letter", lastError: "LEASE_EXPIRED_AFTER_FINAL_ATTEMPT", completedAt: RUN_AT, leaseOwner: null, leaseExpiresAt: null, claimToken: history.id })
    expect(sqlOf(request.historyWhere)).toEqual({ sql: `${J}"claim_token" = ?`, params: [history.id] })
    expect(history).toEqual({ id: expect.any(String), jobId: "stuck", attempt: 3, workerId: "w-old", status: "dead_letter", errorMessage: "LEASE_EXPIRED_AFTER_FINAL_ATTEMPT", startedAt: RUN_AT, finishedAt: RUN_AT })
  })

  it("required: a failing atomic batch leaves the job for the next claim and the claim proceeds", async () => {
    const f = build(sweepHandler([expiredRow()]), { history: "required", atomic: () => { throw new Error("history constraint") } })
    await expect(claim(f.store)).resolves.toEqual([])
    expect(f.ops[0]).toMatchObject({ kind: "select", limit: 100 })
  })
})

describe("D1 job store: started-attempt fence", () => {
  it("completing, retrying and failing are fenced on a started attempt in every history mode", async () => {
    const requests: Record<string, unknown>[] = []
    const atomic = (request: Record<string, unknown>) => { requests.push(request); return { applied: true, historyId: (request.historyValues as { id: string }).id } }
    const args = { jobId: "j", fence: jobFence("j", "w", "t"), attempt: 1 }
    const best = build(() => changes(1))
    await best.store.markSucceeded(args)
    await best.store.markRetrying({ ...args, error: "e", nextAttemptAt: RUN_AT })
    await best.store.markFailed({ ...args, error: "e", status: "failed" })
    const required = build(() => [], { history: "required", atomic })
    await required.store.markSucceeded(args)
    await required.store.markRetrying({ ...args, error: "e", nextAttemptAt: RUN_AT })
    await required.store.markFailed({ ...args, error: "e", status: "failed" })
    const wheres = [...[0, 2, 4].map((index) => whereOf(best.ops[index]).sql), ...requests.map((request) => sqlOf(request.updateWhere).sql)]
    expect(wheres).toHaveLength(6)
    for (const where of wheres) expect(where).toContain(`${J}"attempts" = ? and ${J}"started_at" is not null and`)
    expect(nowMs).toBeDefined()
  })
})
