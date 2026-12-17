import { describe, expect, it } from "vitest"
import { getTableColumns } from "drizzle-orm"
import { integer, pgTable, text, timestamp } from "drizzle-orm/pg-core"
import { integer as sqliteInteger, sqliteTable, text as sqliteText } from "drizzle-orm/sqlite-core"
import { ConfigurationError } from "@xonava/core/domain"
import { createDrizzleJobStore } from "../drizzle-pg/drizzleJobStore"
import { DrizzlePgJobProgressStore } from "../drizzle-pg/drizzleJobProgressStore"
import { DrizzleMySqlJobStore } from "../drizzle-mysql/drizzleJobStore"
import { DrizzleMySqlJobProgressStore } from "../drizzle-mysql/drizzleJobProgressStore"
import { createDrizzleJobStore as createD1JobStore } from "../drizzle-d1/drizzleJobStore"
import { createScriptedDb } from "./support/scriptedDb"
import { createScriptedMySqlPool, createScriptedPgPool, type PoolCall } from "./support/scriptedPool"

const DAY = 86_400_000
const squash = (sql: string) => sql.replace(/\s+/g, " ").trim()
const columns = <T extends Record<string, unknown>>(make: (name: string) => unknown, extra: T) => ({
  id: make("id"), jobType: make("job_type"), jobVersion: make("job_version"), tenantId: make("tenant_id"), scope: make("scope"), payload: make("payload"), status: make("status"),
  priority: make("priority"), attempts: make("attempts"), maxAttempts: make("max_attempts"), leaseOwner: make("lease_owner"), claimToken: make("claim_token"),
  idempotencyKey: make("idempotency_key"), idempotencyScope: make("idempotency_scope"), fingerprint: make("fingerprint"), correlationId: make("correlation_id"),
  lastError: make("last_error"), resultPayload: make("result_payload"), metadata: make("metadata"), partitionKey: make("partition_key"), ...extra,
})

describe("PostgreSQL job store prune", () => {
  const ts = (name: string) => timestamp(name)
  const jobs = pgTable("jobs", columns((name) => text(name), { runAt: ts("run_at"), nextAttemptAt: ts("next_attempt_at"), leaseExpiresAt: ts("lease_expires_at"), createdAt: ts("created_at"), startedAt: ts("started_at"), completedAt: ts("completed_at") }) as never)
  const execs = pgTable("job_executions", { id: text("id"), jobId: text("job_id"), attempt: integer("attempt"), workerId: text("worker_id"), status: text("status"), errorMessage: text("error_message"), startedAt: ts("started_at"), finishedAt: ts("finished_at") })
  const build = (removed: string[]) => {
    const scripted = createScriptedDb("pg", (op) => (op.kind === "delete" && op.returning ? removed.map((id) => ({ id })) : { rowCount: 0 }))
    return { scripted, store: createDrizzleJobStore(scripted.db as never, { jobsTable: jobs, executionsTable: execs, columnMap: { jobs: getTableColumns(jobs) as never, executions: getTableColumns(execs) as never } }) }
  }

  it("deletes a once-evaluated SKIP LOCKED batch of aged terminal jobs, then their history and a bounded orphan sweep", async () => {
    const { scripted, store } = build(["j1", "j2"])
    expect(await store.prune({ completedTtlMs: DAY, limit: 5 })).toEqual({ deleted: 2 })
    const deletes = scripted.ops.filter((op) => op.kind === "delete")
    expect(deletes.map((op) => op.where!.sql)).toEqual([
      "\"jobs\".\"id\" = ANY(ARRAY(SELECT \"jobs\".\"id\" FROM \"jobs\" WHERE (\"jobs\".\"status\" in ($1, $2, $3, $4) and \"jobs\".\"completed_at\" < now() - ($5 * interval '1 millisecond')) LIMIT $6 FOR UPDATE SKIP LOCKED)) AND (\"jobs\".\"status\" in ($7, $8, $9, $10) and \"jobs\".\"completed_at\" < now() - ($11 * interval '1 millisecond'))",
      "\"job_executions\".\"job_id\" in ($1, $2)",
      "\"job_executions\".\"id\" = ANY(ARRAY(SELECT \"job_executions\".\"id\" FROM \"job_executions\" WHERE NOT EXISTS (SELECT 1 FROM \"jobs\" WHERE \"jobs\".\"id\" = \"job_executions\".\"job_id\") LIMIT $1))",
    ])
    expect(deletes[0]!.where!.params).toEqual(["succeeded", "failed", "dead_letter", "cancelled", DAY, 5, "succeeded", "failed", "dead_letter", "cancelled", DAY])
    expect(deletes[1]!.where!.params).toEqual(["j1", "j2"])
    expect(deletes[0]!.returning).toBe(true)
    expect(Object.keys(deletes[0]!.returningFields as object)).toEqual(["id"])
    expect(deletes[2]!.where!.params).toEqual([5])
  })

  it("skips the history delete when nothing was pruned, still sweeps orphans, and validates first", async () => {
    const { scripted, store } = build([])
    expect(await store.prune({ completedTtlMs: DAY })).toEqual({ deleted: 0 })
    expect(scripted.ops.filter((op) => op.kind === "delete")).toHaveLength(2)
    expect(scripted.ops.at(-1)!.where!.params).toEqual([1000])
    const refused = build(["j1"])
    await expect(refused.store.prune({ completedTtlMs: DAY - 1 })).rejects.toBeInstanceOf(ConfigurationError)
    expect(refused.scripted.ops).toEqual([])
  })
})

describe("PostgreSQL job progress prune", () => {
  it("deletes a SKIP LOCKED batch of rows whose job is missing or terminal", async () => {
    const { pool, calls } = createScriptedPgPool(() => ({ rowCount: 2 }))
    expect(await new DrizzlePgJobProgressStore(pool, { schema: "app", jobsTable: "jobs", statusColumn: "state" }).prune({ limit: 4 })).toEqual({ deleted: 2 })
    const idle = (alias: string) => `NOT EXISTS (SELECT 1 FROM app.jobs j WHERE j."id" = ${alias}.job_id AND j."state" IN ('pending', 'retrying', 'running'))`
    expect(calls.map((call) => [squash(call.sql), call.params])).toEqual([[`DELETE FROM app.job_progress p WHERE p.job_id = ANY(ARRAY(SELECT q.job_id FROM app.job_progress q WHERE ${idle("q")} LIMIT $1 FOR UPDATE SKIP LOCKED)) AND ${idle("p")}`, [4]]])
  })

  it("takes the status column from the job store's columns, defaults it, refuses an unsafe one and validates first", async () => {
    const jobs = pgTable("jobs", { id: text("job_id_col"), status: text("job_status"), leaseOwner: text("w"), claimToken: text("c"), attempts: integer("a"), leaseExpiresAt: timestamp("l") })
    const mapped = createScriptedPgPool(() => ({ rowCount: 0 }))
    expect(await new DrizzlePgJobProgressStore(mapped.pool, { jobColumns: getTableColumns(jobs) as never }).prune()).toEqual({ deleted: 0 })
    expect(mapped.calls[0]!.sql).toContain('j."job_status" IN')
    expect(mapped.calls[0]!.sql).toContain('j."job_id_col" = p.job_id')
    expect(mapped.calls[0]!.params).toEqual([1000])
    const defaults = createScriptedPgPool(() => ({ rows: [] }))
    expect(await new DrizzlePgJobProgressStore(defaults.pool).prune()).toEqual({ deleted: 0 })
    expect(defaults.calls[0]!.sql).toContain('j."status" IN')
    expect(() => new DrizzlePgJobProgressStore(defaults.pool, { statusColumn: "x; DROP" })).toThrow(expect.objectContaining({ code: "CONFIGURATION_ERROR", message: expect.stringContaining("Unsafe or missing PostgreSQL column name for job progress 'status'") }))
    const refused = createScriptedPgPool(() => ({ rowCount: 0 }))
    await expect(new DrizzlePgJobProgressStore(refused.pool).prune({ limit: 0 })).rejects.toBeInstanceOf(ConfigurationError)
    expect(refused.calls).toEqual([])
  })
})

describe("MySQL job store prune", () => {
  const respond = (ids: string[], deleted: number) => (call: PoolCall) => (call.sql.startsWith("SELECT id") ? ids.map((id) => ({ id })) : { affectedRows: call.sql.startsWith("DELETE FROM `jobs`") ? deleted : 0 })

  it("selects, deletes and drops history in one transaction, then sweeps orphans", async () => {
    const scripted = createScriptedMySqlPool(respond(["a", "b"], 2))
    expect(await new DrizzleMySqlJobStore(scripted.pool as never).prune({ completedTtlMs: DAY, limit: 3 })).toEqual({ deleted: 2 })
    const expired = "status IN ('succeeded','failed','dead_letter','cancelled') AND completed_at<TIMESTAMPADD(MICROSECOND,?*-1000,UTC_TIMESTAMP(3))"
    expect(scripted.calls.map((call) => [call.sql, call.params])).toEqual([
      [`SELECT id FROM \`jobs\` WHERE ${expired} ORDER BY id LIMIT 3 FOR UPDATE SKIP LOCKED`, [DAY]],
      [`DELETE FROM \`jobs\` WHERE id IN (?) AND ${expired}`, [["a", "b"], DAY]],
      ["DELETE FROM `job_executions` WHERE job_id IN (?)", [["a", "b"]]],
      ["DELETE FROM `job_executions` WHERE id IN (SELECT id FROM (SELECT e.id FROM `job_executions` e LEFT JOIN `jobs` j ON j.id=e.job_id WHERE j.id IS NULL ORDER BY e.id LIMIT 3) orphans)", []],
    ])
    expect(scripted.events.slice(0, 3)).toEqual(["begin", "commit", "release"])
  })

  it("commits without deleting when nothing is old enough, retries deadlocks a bounded number of times, and validates first", async () => {
    const empty = createScriptedMySqlPool(respond([], 0))
    expect(await new DrizzleMySqlJobStore(empty.pool as never).prune({ completedTtlMs: DAY })).toEqual({ deleted: 0 })
    expect(empty.calls.map((call) => call.sql.split(" ")[0])).toEqual(["SELECT", "DELETE"])
    let failures = 5
    const flaky = createScriptedMySqlPool((call) => { if (call.sql.startsWith("SELECT id") && failures-- > 0) throw Object.assign(new Error("deadlock"), { errno: 1213 }); return respond(["a"], 1)(call) })
    expect(await new DrizzleMySqlJobStore(flaky.pool as never).prune({ completedTtlMs: DAY })).toEqual({ deleted: 1 })
    expect(flaky.events.filter((event) => event === "rollback")).toHaveLength(5)
    const stuck = createScriptedMySqlPool(() => { throw Object.assign(new Error("deadlock"), { errno: 1213 }) })
    await expect(new DrizzleMySqlJobStore(stuck.pool as never).prune({ completedTtlMs: DAY })).rejects.toThrow("deadlock")
    expect(stuck.events.filter((event) => event === "begin")).toHaveLength(6)
    const broken = createScriptedMySqlPool(() => { throw new Error("boom") })
    await expect(new DrizzleMySqlJobStore(broken.pool as never).prune({ completedTtlMs: DAY })).rejects.toThrow("boom")
    expect(broken.events).toEqual(["begin", "rollback", "release"])
    const refused = createScriptedMySqlPool(respond([], 0))
    await expect(new DrizzleMySqlJobStore(refused.pool as never).prune({ completedTtlMs: 1 })).rejects.toBeInstanceOf(ConfigurationError)
    expect(refused.calls).toEqual([])
  })
  it("repeats the orphan sweep after a deadlock, a bounded number of times, without repeating the committed batch", async () => {
    const deadlock = () => Object.assign(new Error("sweep deadlock"), { errno: 1213 })
    const isSweep = (call: PoolCall) => call.sql.includes("orphans)")
    let failures = 5
    const flaky = createScriptedMySqlPool((call) => { if (isSweep(call) && failures-- > 0) throw deadlock(); return respond(["a"], 1)(call) })
    expect(await new DrizzleMySqlJobStore(flaky.pool as never).prune({ completedTtlMs: DAY })).toEqual({ deleted: 1 })
    expect(flaky.calls.filter(isSweep)).toHaveLength(6)
    expect(flaky.calls.filter((call) => call.sql.startsWith("SELECT id"))).toHaveLength(1)
    const stuck = createScriptedMySqlPool((call) => { if (isSweep(call)) throw deadlock(); return respond(["a"], 1)(call) })
    await expect(new DrizzleMySqlJobStore(stuck.pool as never).prune({ completedTtlMs: DAY })).rejects.toThrow("sweep deadlock")
    expect(stuck.calls.filter(isSweep)).toHaveLength(6)
    const broken = createScriptedMySqlPool((call) => { if (isSweep(call)) throw new Error("sweep boom"); return respond(["a"], 1)(call) })
    await expect(new DrizzleMySqlJobStore(broken.pool as never).prune({ completedTtlMs: DAY })).rejects.toThrow("sweep boom")
    expect(broken.calls.filter(isSweep)).toHaveLength(1)
  })
})

describe("MySQL job progress prune", () => {
  it("deletes a bounded batch of rows whose job is missing or terminal", async () => {
    const scripted = createScriptedMySqlPool(() => ({ affectedRows: 3 }))
    expect(await new DrizzleMySqlJobProgressStore(scripted.pool as never).prune({ limit: 6 })).toEqual({ deleted: 3 })
    const idle = (alias: string) => `NOT EXISTS (SELECT 1 FROM \`jobs\` j WHERE j.id=${alias}.job_id AND j.status IN ('pending','retrying','running'))`
    expect(scripted.calls.map((call) => call.sql)).toEqual([`DELETE p FROM \`job_progress\` p JOIN (SELECT job_id FROM (SELECT q.job_id FROM \`job_progress\` q WHERE ${idle("q")} ORDER BY q.job_id LIMIT 6) picked) chosen ON chosen.job_id=p.job_id WHERE ${idle("p")}`])
    const refused = createScriptedMySqlPool(() => ({ affectedRows: 0 }))
    await expect(new DrizzleMySqlJobProgressStore(refused.pool as never).prune({ limit: 10_001 })).rejects.toBeInstanceOf(ConfigurationError)
    expect(refused.calls).toEqual([])
    const defaulted = createScriptedMySqlPool(() => ({ affectedRows: 0 }))
    await new DrizzleMySqlJobProgressStore(defaulted.pool as never).prune()
    expect(defaulted.calls[0]!.sql).toContain("LIMIT 1000)")
  })

  it("repeats the DELETE after a deadlock, a bounded number of times, and rethrows anything else", async () => {
    const deadlock = () => Object.assign(new Error("progress deadlock"), { code: "ER_LOCK_DEADLOCK" })
    let failures = 5
    const flaky = createScriptedMySqlPool(() => { if (failures-- > 0) throw deadlock(); return { affectedRows: 2 } })
    expect(await new DrizzleMySqlJobProgressStore(flaky.pool as never).prune()).toEqual({ deleted: 2 })
    expect(flaky.calls).toHaveLength(6)
    const stuck = createScriptedMySqlPool(() => { throw deadlock() })
    await expect(new DrizzleMySqlJobProgressStore(stuck.pool as never).prune()).rejects.toThrow("progress deadlock")
    expect(stuck.calls).toHaveLength(6)
    const broken = createScriptedMySqlPool(() => { throw new Error("progress boom") })
    await expect(new DrizzleMySqlJobProgressStore(broken.pool as never).prune()).rejects.toThrow("progress boom")
    expect(broken.calls).toHaveLength(1)
  })
})

describe("D1 job store prune", () => {
  const ts = (name: string) => sqliteInteger(name, { mode: "timestamp_ms" })
  const jobs = sqliteTable("jobs", columns((name) => sqliteText(name), { runAt: ts("run_at"), nextAttemptAt: ts("next_attempt_at"), leaseExpiresAt: sqliteInteger("lease_expires_at"), createdAt: ts("created_at"), startedAt: ts("started_at"), completedAt: ts("completed_at") }) as never)
  const execs = sqliteTable("execs", { id: sqliteText("id"), jobId: sqliteText("job_id"), attempt: sqliteInteger("attempt"), workerId: sqliteText("worker_id"), status: sqliteText("status"), errorMessage: sqliteText("error_message"), startedAt: ts("started_at"), finishedAt: ts("finished_at") })
  const build = (ids: string[], deleted: number) => {
    const scripted = createScriptedDb("sqlite", (op) => (op.kind === "select" ? ids.map((id) => ({ id })) : { meta: { changes: op.kind === "delete" && op.table === jobs ? deleted : 0 } }))
    return { scripted, store: createD1JobStore(scripted.db as never, { jobsTable: jobs, executionsTable: execs, columnMap: { jobs: getTableColumns(jobs) as never, executions: getTableColumns(execs) as never } }) }
  }
  const now = "CAST((julianday('now') - 2440587.5) * 86400000 + ? AS INTEGER)"
  const expired = `("jobs"."status" in (?, ?, ?, ?) and "jobs"."completed_at" < ${now})`

  it("selects a bounded batch, deletes the still-aged jobs, then their history and orphans", async () => {
    const { scripted, store } = build(["a", "b"], 2)
    expect(await store.prune({ completedTtlMs: DAY, limit: 2 })).toEqual({ deleted: 2 })
    const [select, ...deletes] = scripted.ops
    expect(select!.where!.sql).toBe(expired)
    expect(select!.where!.params).toEqual(["succeeded", "failed", "dead_letter", "cancelled", -DAY])
    expect(deletes.map((op) => op.where!.sql)).toEqual([
      `("jobs"."id" in (?, ?) and ${expired})`,
      '("execs"."job_id" in (?, ?) and NOT EXISTS (SELECT 1 FROM "jobs" WHERE "jobs"."id" = "execs"."job_id"))',
      '"execs"."id" IN (SELECT "execs"."id" FROM "execs" WHERE NOT EXISTS (SELECT 1 FROM "jobs" WHERE "jobs"."id" = "execs"."job_id") LIMIT ?)',
    ])
    expect(deletes[0]!.where!.params).toEqual(["a", "b", "succeeded", "failed", "dead_letter", "cancelled", -DAY])
    expect(deletes[1]!.where!.params).toEqual(["a", "b"])
    expect(deletes[2]!.where!.params).toEqual([2])
  })

  it("refuses a completedAt column it cannot compare", async () => {
    const odd = sqliteTable("jobs", columns((name) => sqliteText(name), { runAt: ts("run_at"), nextAttemptAt: ts("next_attempt_at"), leaseExpiresAt: sqliteInteger("lease_expires_at"), createdAt: ts("created_at"), startedAt: ts("started_at"), completedAt: sqliteInteger("completed_at", { mode: "boolean" }) }) as never)
    const scripted = createScriptedDb("sqlite", () => [])
    const store = createD1JobStore(scripted.db as never, { jobsTable: odd, executionsTable: execs, columnMap: { jobs: getTableColumns(odd) as never, executions: getTableColumns(execs) as never } })
    await expect(store.prune({ completedTtlMs: DAY })).rejects.toThrow(expect.objectContaining({ code: "CONFIGURATION_ERROR", message: expect.stringContaining("D1 job retention requires an integer or timestamp completedAt column") }))
    expect(scripted.ops).toEqual([])
  })

  it("only sweeps orphans when nothing is old enough, and validates first", async () => {
    const { scripted, store } = build([], 0)
    expect(await store.prune({ completedTtlMs: DAY })).toEqual({ deleted: 0 })
    expect(scripted.ops.map((op) => op.kind)).toEqual(["select", "delete"])
    expect(scripted.ops[1]!.where!.params).toEqual([1000])
    const refused = build(["a"], 1)
    await expect(refused.store.prune({ completedTtlMs: DAY, limit: 0 })).rejects.toBeInstanceOf(ConfigurationError)
    expect(refused.scripted.ops).toEqual([])
  })
})
