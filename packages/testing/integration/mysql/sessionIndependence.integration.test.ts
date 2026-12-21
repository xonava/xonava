import mysql from "mysql2/promise"
import { jobFence } from "../../src/fence-fixtures"
import type { Pool, RowDataPacket } from "mysql2/promise"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { drizzle } from "drizzle-orm/mysql2"
import { datetime, int, mysqlTable, timestamp, varchar } from "drizzle-orm/mysql-core"
import { Predicate, encodeExecutionScopeId, type PredicateNode } from "@xonava/core/domain"
import { DrizzleMySqlJobStore, DrizzleMySqlScheduleStore, compileDrizzlePredicate, createDrizzleMySqlIdempotencyStore, createMySqlLeaseStore } from "@xonava/adapters/drizzle-mysql"
import { mysqlIdempotency } from "../../fixtures/mysql/schema.js"
import { bootstrapMySqlFixture } from "../../fixtures/mysql/bootstrap.js"
import { mysqlCertificationUrl, uniqueMySqlDatabase } from "./database.js"

/**
 * The framework's MySQL SQL does not depend on the session `time_zone`: every pooled connection below runs in a non-UTC zone (set
 * on each new connection, as an application pool configured that way would), and lease expiry, job claim and lease visibility,
 * schedule due checks, idempotency expiry, retention cutoffs, column defaults and predicates on TIMESTAMP columns behave exactly
 * as in UTC. With CURRENT_TIMESTAMP(3) the lease, job, schedule and idempotency scenarios failed by the zone offset. The driver is
 * `timezone: "Z"`, which is what a deployment binding JavaScript instants as UTC uses.
 */
const DATABASE = uniqueMySqlDatabase("session_independence")
const SECOND = 1000
const HOUR = 3600 * SECOND
const DAY = 24 * HOUR
const SYSTEM = { scope: "system" as const, actorId: "tz-test" }
const SCOPE = { kind: "system" as const, systemKey: "framework" }

const stamps = mysqlTable("fw_session_stamps", { id: int("id").primaryKey(), ts: timestamp("ts", { mode: "date", fsp: 3 }), dt: datetime("dt", { mode: "date", fsp: 3 }), name: varchar("name", { length: 20 }) })
const stampMap = { id: stamps.id, ts: stamps.ts, dt: stamps.dt }
// Named-zone cases need the server's time-zone tables (mysql_tzinfo_to_sql). Locally they skip without them; in CI (CI is set by
// GitHub Actions) they fail, so a missing load step can never turn the DST coverage into a silent skip.
const IN_CI = Boolean(process.env.CI)
const ZONE_TABLES_MISSING = "MySQL time-zone tables are not loaded (CONVERT_TZ with a named zone returns NULL). Load them with mysql_tzinfo_to_sql; in CI the named-zone cases fail rather than skip."

async function hasZoneTables(pool: Pool): Promise<boolean> {
  const [rows] = await pool.query<RowDataPacket[]>("SELECT CONVERT_TZ('2024-07-01 12:00:00','+00:00','America/New_York') AS v")
  return rows[0]!.v !== null
}

const ZONES = ["+05:30", "-07:00", "+14:00", "America/New_York"]

describe.each(ZONES)("MySQL framework with session time_zone %s", (zone) => {
  const url = new URL(mysqlCertificationUrl())
  url.pathname = `/${DATABASE}`
  const pool: Pool = mysql.createPool({ uri: url.toString(), connectionLimit: 8, timezone: "Z" })
  const query = async <T extends RowDataPacket>(sql: string, params: unknown[] = []) => (await pool.query<T[]>(sql, params))[0]
  const scalar = async (sql: string, params: unknown[] = []) => Number(Object.values((await query(sql, params))[0]!)[0])
  let usable = true

  beforeAll(async () => {
    const admin = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 2 })
    await admin.query(`CREATE DATABASE IF NOT EXISTS \`${DATABASE}\``)
    if (zone.includes("/") && !(await hasZoneTables(admin))) usable = false
    await admin.end()
    if (!usable) return
    // Every connection this pool ever opens starts in the zone under test.
    pool.pool.on("connection", (connection) => { connection.query(`SET time_zone = '${zone}'`) })
    await bootstrapMySqlFixture(pool)
    for (const table of ["jobs", "job_executions", "schedules", "idempotency", "leases"]) await pool.query(`DELETE FROM ${table}`)
    await pool.query("DROP TABLE IF EXISTS fw_session_stamps")
    await pool.query("CREATE TABLE fw_session_stamps (id INT PRIMARY KEY, ts TIMESTAMP(3) NULL, dt DATETIME(3) NULL, name VARCHAR(20) NULL)")
  }, 60_000)
  afterAll(async () => { await pool.query("DROP TABLE IF EXISTS fw_session_stamps").catch(() => undefined); await pool.end() })

  const run = (name: string, body: () => Promise<void>) => it(name, async (context) => {
    if (!usable) {
      if (IN_CI) throw new Error(ZONE_TABLES_MISSING)
      context.skip()
    }
    await body()
  })

  run("the session really runs in the zone under test", async () => {
    expect(String((await query<RowDataPacket>("SELECT @@session.time_zone AS tz"))[0]!.tz)).toBe(zone)
    expect(Math.abs(await scalar("SELECT TIMESTAMPDIFF(MINUTE, UTC_TIMESTAMP(), CURRENT_TIMESTAMP())"))).toBeGreaterThan(0)
  })

  run("lease: a live lease excludes other owners, and expires on the database's UTC clock", async () => {
    const store = createMySqlLeaseStore(pool)
    const resource = { scopeId: encodeExecutionScopeId(SCOPE), namespace: "lease", resourceId: `r-${zone}` }
    const held = await store.acquire(resource, "owner-a", 60 * SECOND)
    expect(held).not.toBeNull()
    expect(await store.acquire(resource, "owner-b", 60 * SECOND)).toBeNull()
    await store.assertCurrent(held!.resource, held!.fence)
    await store.release(held!.resource, held!.fence)
    const shortLived = await store.acquire(resource, "owner-a", 300)
    expect(shortLived).not.toBeNull()
    await new Promise((resolve) => setTimeout(resolve, 900))
    expect(await store.acquire(resource, "owner-b", 60 * SECOND)).not.toBeNull()
  })

  run("jobs: due claims, lease expiry and reclaim, completion stamps and prune cutoff", async () => {
    const store = new DrizzleMySqlJobStore(pool)
    const enqueue = (key: string, runAt: Date) => store.enqueue({ requester: SYSTEM, job: { executionScope: SCOPE, jobType: "tz", jobVersion: 1, payload: { key }, idempotencyKey: key, runAt, maxAttempts: 5 } })
    const due = await enqueue("due", new Date(Date.now() - 5 * SECOND))
    const later = await enqueue("later", new Date(Date.now() + HOUR))
    const claimed = await store.claimDue({ limit: 10, workerId: "w1", leaseDurationMs: 60 * SECOND, requester: SYSTEM, now: new Date() })
    expect(claimed.map((job) => job.id)).toEqual([due.id])
    const leaseLeft = await scalar("SELECT TIMESTAMPDIFF(SECOND, UTC_TIMESTAMP(3), lease_expires_at) FROM jobs WHERE id = ?", [due.id])
    expect(leaseLeft).toBeGreaterThanOrEqual(55)
    expect(leaseLeft).toBeLessThanOrEqual(60)
    // A live lease is not reclaimed; the future job stays invisible.
    expect(await store.claimDue({ limit: 10, workerId: "w2", leaseDurationMs: 60 * SECOND, requester: SYSTEM, now: new Date() })).toEqual([])
    expect(await store.getById({ id: later.id, requester: SYSTEM })).toMatchObject({ status: "pending" })
    const started = await store.start!({ jobId: due.id, fence: jobFence(due.id, "w1", claimed[0]!.claimToken!)})
    expect(started.applied).toBe(true)
    expect(Math.abs(await scalar("SELECT TIMESTAMPDIFF(SECOND, started_at, UTC_TIMESTAMP(3)) FROM jobs WHERE id = ?", [due.id]))).toBeLessThan(10)
    // An expired lease (judged on the UTC clock) is reclaimed by another worker.
    await pool.query("UPDATE jobs SET lease_expires_at = TIMESTAMPADD(SECOND, -1, UTC_TIMESTAMP(3)) WHERE id = ?", [due.id])
    const reclaimed = await store.claimDue({ limit: 10, workerId: "w2", leaseDurationMs: 60 * SECOND, requester: SYSTEM, now: new Date() })
    expect(reclaimed.map((job) => job.id)).toEqual([due.id])
    const restarted = await store.start!({ jobId: due.id, fence: jobFence(due.id, "w2", reclaimed[0]!.claimToken!)})
    await store.markSucceeded({ jobId: due.id, fence: jobFence(due.id, "w2", reclaimed[0]!.claimToken!), attempt: restarted.job!.currentAttempt })
    expect(Math.abs(await scalar("SELECT TIMESTAMPDIFF(SECOND, completed_at, UTC_TIMESTAMP(3)) FROM jobs WHERE id = ?", [due.id]))).toBeLessThan(10)
    // Retention: a just-finished job is inside a one-day TTL, one finished three days ago is outside it.
    expect(await store.prune({ completedTtlMs: DAY })).toEqual({ deleted: 0 })
    await pool.query("UPDATE jobs SET completed_at = TIMESTAMPADD(DAY, -3, UTC_TIMESTAMP(3)) WHERE id = ?", [due.id])
    expect(await store.prune({ completedTtlMs: DAY })).toEqual({ deleted: 1 })
    expect(await store.getById({ id: later.id, requester: SYSTEM })).not.toBeNull()
  })

  run("column defaults are UTC (migration 0011)", async () => {
    await pool.query("INSERT INTO jobs(id,job_type,job_version,scope,payload,status,run_at,idempotency_scope,fingerprint) VALUES('default-stamp','t',1,'system',JSON_OBJECT(),'queued',UTC_TIMESTAMP(3),'s','f')")
    expect(Math.abs(await scalar("SELECT TIMESTAMPDIFF(SECOND, created_at, UTC_TIMESTAMP(3)) FROM jobs WHERE id = 'default-stamp'"))).toBeLessThan(10)
    await pool.query("DELETE FROM jobs WHERE id = 'default-stamp'")
  })

  run("schedules: only a due schedule is claimed", async () => {
    const insert = (id: string, nextRunAt: string) => pool.query(`INSERT INTO schedules(id,scope,job_type,job_version,tenant_id,payload,cron_expression,timezone,overlap_policy,misfire_policy,next_run_at) VALUES('${id}','tenant','job',1,'t1',JSON_OBJECT(),'0 * * * *','UTC','allow','fire_now',${nextRunAt})`)
    await insert("due", "TIMESTAMPADD(SECOND,-1,UTC_TIMESTAMP(3))")
    await insert("later", "TIMESTAMPADD(HOUR,1,UTC_TIMESTAMP(3))")
    const store = new DrizzleMySqlScheduleStore(pool)
    const claims = await store.claimDueSchedules({ workerId: "a", limit: 10, leaseDurationMs: 60 * SECOND })
    expect(claims.map((claim) => claim.scheduleId)).toEqual(["due"])
    expect(await scalar("SELECT TIMESTAMPDIFF(SECOND, UTC_TIMESTAMP(3), lease_expires_at) FROM schedules WHERE id = 'due'")).toBeGreaterThanOrEqual(55)
    expect(await store.claimDueSchedules({ workerId: "b", limit: 10, leaseDurationMs: 60 * SECOND })).toEqual([])
    await pool.query("UPDATE schedules SET lease_expires_at = TIMESTAMPADD(SECOND,-1,UTC_TIMESTAMP(3)) WHERE id = 'due'")
    expect((await store.claimDueSchedules({ workerId: "b", limit: 10, leaseDurationMs: 60 * SECOND })).map((claim) => claim.scheduleId)).toEqual(["due"])
  })

  run("idempotency: a live receipt blocks, an expired one is reacquired, abandoned receipts prune by TTL", async () => {
    const store = createDrizzleMySqlIdempotencyStore<{ id: string }>(drizzle(pool), mysqlIdempotency)
    const request = { scope: "tenant:tz:create", key: `key-${zone}`, fingerprint: "fp", leaseDurationMs: 60 * SECOND }
    const first = await store.acquire(request)
    expect(first.outcome).toBe("acquired")
    expect((await store.acquire(request)).outcome).toBe("in-progress")
    await pool.query("UPDATE idempotency SET created_at = TIMESTAMPADD(SECOND, -61, UTC_TIMESTAMP(3)) WHERE `scope` = ? AND `key` = ?", [request.scope, request.key])
    const second = await store.acquire(request)
    expect(second.outcome).toBe("acquired")
    // Retention: an abandoned in-progress receipt older than the TTL (on the UTC clock) is pruned, a fresh one is kept.
    expect(await store.prune({ retention: { completedTtlMs: DAY, abandonedTtlMs: DAY }, limit: 10 })).toEqual({ deleted: 0 })
    await pool.query("UPDATE idempotency SET created_at = TIMESTAMPADD(DAY, -3, UTC_TIMESTAMP(3)) WHERE `scope` = ? AND `key` = ?", [request.scope, request.key])
    expect(await store.prune({ retention: { completedTtlMs: DAY, abandonedTtlMs: DAY }, limit: 10 })).toEqual({ deleted: 1 })
  })

  run("predicates compare TIMESTAMP and DATETIME columns by instant", async () => {
    await pool.query("DELETE FROM fw_session_stamps")
    await pool.query("INSERT INTO fw_session_stamps VALUES (1, FROM_UNIXTIME(1704103200), '2024-01-01 10:00:00.000', 'a'), (2, FROM_UNIXTIME(1704099600), '2024-01-01 09:00:00.000', 'b'), (3, FROM_UNIXTIME(1704106800.123), '2024-01-01 11:00:00.123', 'c'), (4, NULL, NULL, 'd')")
    // DATETIME holds UTC text (as the framework writes it); its literal is UTC, while the TIMESTAMP rows above are instants.
    await pool.query("UPDATE fw_session_stamps SET dt = CONVERT_TZ(ts, @@session.time_zone, '+00:00') WHERE ts IS NOT NULL")
    const ids = async (filter: PredicateNode) => (await drizzle(pool).select({ id: stamps.id }).from(stamps).where(compileDrizzlePredicate(filter, stampMap)).orderBy(stamps.id)).map((row) => row.id)
    for (const column of ["ts", "dt"]) {
      expect(await ids(Predicate.eq(column, "2024-01-01T10:00:00Z")), `${column} eq`).toEqual([1])
      expect(await ids(Predicate.eq(column, new Date("2024-01-01T10:00:00Z"))), `${column} eq Date`).toEqual([1])
      expect(await ids(Predicate.eq(column, "2024-01-01T15:30:00+05:30")), `${column} eq offset`).toEqual([1])
      expect(await ids(Predicate.gt(column, "2024-01-01T10:00:00Z")), `${column} gt`).toEqual([3])
      expect(await ids(Predicate.lte(column, "2024-01-01T10:00:00Z")), `${column} lte`).toEqual([1, 2])
      expect(await ids(Predicate.between(column, ["2024-01-01T09:30:00Z", "2024-01-01T11:00:00.123Z"])), `${column} between`).toEqual([1, 3])
      expect(await ids(Predicate.in(column, ["2024-01-01T09:00:00Z", "2024-01-01T11:00:00.123Z"])), `${column} in`).toEqual([2, 3])
      expect(await ids(Predicate.eq(column, "2024-01-01T11:00:00.123Z")), `${column} millis`).toEqual([3])
    }
    // Beyond TIMESTAMP's 1970-2038 range: compared as constants, never an error.
    expect(await ids(Predicate.gt("ts", "1960-01-01T00:00:00Z"))).toEqual([1, 2, 3])
    expect(await ids(Predicate.lt("ts", "4000-01-01T00:00:00Z"))).toEqual([1, 2, 3])
    expect(await ids(Predicate.gt("ts", "4000-01-01T00:00:00Z"))).toEqual([])
  })
})
