import { describe, expect, it } from "vitest"
import { jobFence } from "../../drizzle-shared/__tests__/fenceFixtures"
import { DrizzleMySqlJobStore } from "../drizzleJobStore"
import { createScriptedMySqlPool, type PoolCall } from "../../__tests__/support/scriptedPool"

const RUN_AT = new Date("2026-01-01T00:00:00.000Z")
const STARTED_AT = new Date("2026-01-01T00:00:05.000Z")
const system = { scope: "system" } as never
const header = (affectedRows: number) => ({ affectedRows })
const isSelect = (call: PoolCall) => /^\s*SELECT/i.test(call.sql)
const isUpdate = (call: PoolCall) => call.sql.startsWith("UPDATE")
const lockError = (errno = 1213) => Object.assign(new Error("deadlock text"), { errno })
const jobRow = (overrides: Record<string, unknown> = {}) => ({
  id: "j1", job_type: "mail", job_version: 1, tenant_id: null, scope: "system", scope_key: null, payload: '{"a":1}', status: "pending", priority: 0, attempt: 0, max_attempts: 3,
  run_at: RUN_AT, next_attempt_at: RUN_AT, worker_id: null, lease_expires_at: null, claim_token: null, idempotency_key: null, fingerprint: "v1:abc", correlation_id: null,
  last_error: null, result_payload: null, metadata: null, partition_key: null, created_at: RUN_AT, started_at: null, completed_at: null, ...overrides,
})
const startedRow = jobRow({ status: "running", attempt: 1, worker_id: "w", claim_token: "t", started_at: STARTED_AT })

const OWNED = "id=? AND worker_id=? AND claim_token=? AND status='running'"
const START_UPDATE = `UPDATE \`jobs\` SET attempt=attempt+1,started_at=COALESCE(?,UTC_TIMESTAMP(3)) WHERE ${OWNED} AND started_at IS NULL AND attempt<max_attempts AND lease_expires_at>UTC_TIMESTAMP(3)`
const START_READ = `SELECT * FROM \`jobs\` WHERE ${OWNED}`
const START_CLASSIFY = `SELECT id FROM \`jobs\` WHERE ${OWNED} AND lease_expires_at>UTC_TIMESTAMP(3)`
const args = { jobId: "j1", fence: jobFence("j1", "w", "t")}

describe("MySQL job store: capabilities", () => {
  it("always reserves and starts, and writes terminal history atomically exactly in required mode (the default)", () => {
    const { pool } = createScriptedMySqlPool(() => [])
    expect(new DrizzleMySqlJobStore(pool as never).capabilities).toEqual({ reserveStart: true, atomicTerminalHistory: true, tenantFairness: true })
    expect(new DrizzleMySqlJobStore(pool as never, { executionHistory: "required" }).capabilities).toEqual({ reserveStart: true, atomicTerminalHistory: true, tenantFairness: true })
    expect(new DrizzleMySqlJobStore(pool as never, { executionHistory: "best_effort" }).capabilities).toEqual({ reserveStart: true, atomicTerminalHistory: false, tenantFairness: true })
  })
})

describe("MySQL job store: reservations in decoded rows", () => {
  const read = async (row: Record<string, unknown>) => (await new DrizzleMySqlJobStore(createScriptedMySqlPool(() => [row]).pool as never).getById({ id: "j1", requester: system }))!

  it("a running row without started_at is a reservation: no attempt is counted for it yet", async () => {
    expect(await read(jobRow({ status: "running", attempt: 2, started_at: null }))).toMatchObject({ reserved: true, currentAttempt: 2, attemptsCompleted: 2, startedAt: null })
    expect(await read(jobRow({ status: "running", attempt: 2, started_at: undefined }))).toMatchObject({ reserved: true })
  })

  it("a started or non-running row is not a reservation and keeps the attempts-minus-one rule", async () => {
    expect(await read(jobRow({ status: "running", attempt: 2, started_at: STARTED_AT }))).toMatchObject({ reserved: false, currentAttempt: 2, attemptsCompleted: 1 })
    expect(await read(jobRow({ status: "pending", attempt: 1, started_at: null }))).toMatchObject({ reserved: false, attemptsCompleted: 0 })
  })
})

describe("MySQL job store: start", () => {
  it("counts the attempt and stamps started_at with one fenced UPDATE, then reads the started row back", async () => {
    const scripted = createScriptedMySqlPool((call) => (isSelect(call) ? [startedRow] : header(1)))
    const result = await new DrizzleMySqlJobStore(scripted.pool as never).start!({ ...args, now: STARTED_AT })
    expect(result).toMatchObject({ applied: true, job: { id: "j1", reserved: false, currentAttempt: 1, attemptsCompleted: 0, claimToken: "t", startedAt: STARTED_AT } })
    expect(scripted.calls.map((call) => [call.sql, call.params])).toEqual([
      [START_UPDATE, [STARTED_AT, "j1", "w", "t"]],
      [START_READ, ["j1", "w", "t"]],
    ])
  })

  it("reads the started row back inside the transaction of its UPDATE, so no other write can slip in between", async () => {
    const scripted = createScriptedMySqlPool((call) => (isSelect(call) ? [startedRow] : header(1)))
    await new DrizzleMySqlJobStore(scripted.pool as never).start!(args)
    expect(scripted.calls.map((call) => call.via)).toEqual(["connection", "connection"])
    expect(scripted.events).toEqual(["begin", "commit", "release"])
  })

  it("stamps the database clock when no instant is given", async () => {
    const scripted = createScriptedMySqlPool((call) => (isSelect(call) ? [startedRow] : header(1)))
    await new DrizzleMySqlJobStore(scripted.pool as never).start!(args)
    expect(scripted.calls[0]!.params).toEqual([null, "j1", "w", "t"])
  })

  it("a read-back that finds no row (unreachable while the UPDATE's lock is held) is still reported as INVALID_STATE, never as applied", async () => {
    const scripted = createScriptedMySqlPool((call) => (isSelect(call) ? [] : header(1)))
    expect(await new DrizzleMySqlJobStore(scripted.pool as never).start!(args)).toEqual({ applied: false, reason: "INVALID_STATE" })
  })

  it("a current claim that is already started is INVALID_STATE, a stale or lapsed one fenced-out", async () => {
    const started = createScriptedMySqlPool((call) => (isSelect(call) ? [{ id: "j1" }] : header(0)))
    expect(await new DrizzleMySqlJobStore(started.pool as never).start!(args)).toEqual({ applied: false, reason: "INVALID_STATE" })
    expect(started.calls.map((call) => [call.sql, call.params])).toEqual([
      [START_UPDATE, [null, "j1", "w", "t"]],
      [START_CLASSIFY, ["j1", "w", "t"]],
    ])
    const stale = createScriptedMySqlPool((call) => (isSelect(call) ? [] : header(0)))
    expect(await new DrizzleMySqlJobStore(stale.pool as never).start!({ ...args, fence: { ...args.fence, token: "stale" } })).toEqual({ applied: false, reason: "fenced-out" })
  })

  it("repeats the UPDATE after up to five deadlocks and gives up after the sixth", async () => {
    let left = 5
    const recovering = createScriptedMySqlPool((call) => { if (isUpdate(call) && left-- > 0) throw lockError(1213); return isSelect(call) ? [startedRow] : header(1) })
    expect(await new DrizzleMySqlJobStore(recovering.pool as never).start!(args)).toMatchObject({ applied: true })
    expect(recovering.calls.filter(isUpdate)).toHaveLength(6)
    expect(recovering.events.filter((event) => event === "rollback")).toHaveLength(5)
    expect(recovering.events.filter((event) => event === "commit")).toHaveLength(1)
    let more = 6
    const hopeless = createScriptedMySqlPool((call) => { if (isUpdate(call) && more-- > 0) throw lockError(1213); return header(1) })
    await expect(new DrizzleMySqlJobStore(hopeless.pool as never).start!(args)).rejects.toMatchObject({ errno: 1213 })
    expect(hopeless.calls.filter(isUpdate)).toHaveLength(6)
    const other = createScriptedMySqlPool(() => { throw lockError(1146) })
    await expect(new DrizzleMySqlJobStore(other.pool as never).start!(args)).rejects.toMatchObject({ errno: 1146 })
    expect(other.calls).toHaveLength(1)
  })

  it("validates the worker id before touching the database", async () => {
    const scripted = createScriptedMySqlPool(() => [])
    await expect(new DrizzleMySqlJobStore(scripted.pool as never).start!({ ...args, fence: { ...args.fence, owner: "w".repeat(101) } })).rejects.toThrow('workerId refused: it exceeds the maximum of 100 bytes. Fix: shrink the value, and keep bulk data elsewhere.')
    expect(scripted.calls).toEqual([])
  })
})
