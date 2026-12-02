import { randomUUID } from "node:crypto"
import mysql from "mysql2/promise"
import type { Pool, RowDataPacket } from "mysql2/promise"
import { drizzle } from "drizzle-orm/mysql2"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { encodeExecutionScopeId } from "@xonava/core/domain"
import { createDrizzleMySqlIdempotencyStore, createDrizzleMySqlPersistenceProvider, DrizzleMySqlEntityRegistry, DrizzleMySqlJobStore } from "@xonava/adapters/drizzle-mysql"
import { mysqlIdempotency } from "../../fixtures/mysql/schema.js"
import { mysqlCertificationUrl } from "./database.js"
import { applyShippedMySqlMigrations, mysqlPoolFor } from "./frameworkMigrations.js"

// Migration 0013 applied through the shipped files, in a throwaway database.
const DATABASE = `lg_scope_width_${process.pid}`

describe("MySQL: idempotency scopes longer than 255 characters (migration 0013)", () => {
  const pool: Pool = mysqlPoolFor(DATABASE)
  const db = drizzle(pool)
  const store = createDrizzleMySqlIdempotencyStore<unknown>(db as never, mysqlIdempotency)
  const provider = createDrizzleMySqlPersistenceProvider({ db: db as never, registry: new DrizzleMySqlEntityRegistry() })
  const jobStore = new DrizzleMySqlJobStore(pool)
  const rows = async (sql: string, params: unknown[] = []) => (await pool.query<RowDataPacket[]>(sql, params))[0] as Record<string, unknown>[]

  beforeAll(async () => {
    const admin = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 2 })
    await admin.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``)
    await admin.query(`CREATE DATABASE \`${DATABASE}\``)
    await admin.end()
    await applyShippedMySqlMigrations(pool)
  })
  afterAll(async () => {
    await pool.end()
    const admin = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 2 })
    await admin.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``)
    await admin.end()
  })

  it("widens the three idempotency scope columns to 512 and records the migration", async () => {
    const columns = await rows("SELECT TABLE_NAME AS t, COLUMN_NAME AS c, CHARACTER_MAXIMUM_LENGTH AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND ((TABLE_NAME = 'idempotency' AND COLUMN_NAME = 'scope') OR (TABLE_NAME IN ('jobs', 'outbox') AND COLUMN_NAME = 'idempotency_scope'))")
    expect(columns.map((row) => `${String(row.t)}.${String(row.c)}=${Number(row.n)}`).sort()).toEqual(["idempotency.scope=512", "jobs.idempotency_scope=512", "outbox.idempotency_scope=512"])
    expect((await rows("SELECT 1 FROM xonava_schema_version WHERE migration_id = '0013_idempotency_scope_width'")).length).toBe(1)
  })

  it("writes and replays a tenant HTTP write scope built from UUID tenant, actor and subject ids", async () => {
    const tenantScopeId = encodeExecutionScopeId({ kind: "tenant", tenantId: randomUUID() })
    const scope = `${tenantScopeId}:orders.write:create:principal:${tenantScopeId}:human:${randomUUID()}:human:${randomUUID()}`
    expect(scope.length).toBeGreaterThan(255)
    expect(scope.length).toBeLessThanOrEqual(512)
    const request = { scope, key: "idem-uuid", fingerprint: "fp", leaseDurationMs: 30_000 }

    const acquired = await store.acquire(request)
    if (acquired.outcome !== "acquired") throw new Error("expected a reservation")
    await provider.runInTransaction((transaction) => store.markCommittedInTransaction({ scope, key: request.key, fingerprint: "fp", token: acquired.token }, transaction))
    await store.complete({ ...request, token: acquired.token, result: { status: 201, body: { id: "created" } } })

    expect(await store.acquire(request)).toEqual({ outcome: "replay", result: { status: 201, body: { id: "created" } } })
    expect((await store.acquire({ ...request, fingerprint: "other" })).outcome).toBe("conflict")
    expect((await rows("SELECT CHAR_LENGTH(`scope`) AS n FROM idempotency WHERE `key` = 'idem-uuid'"))[0]!.n).toBe(scope.length)
  })

  it("fails loudly, without truncating, when a scope is longer than 512 characters", async () => {
    const scope = `${encodeExecutionScopeId({ kind: "tenant", tenantId: "t1" })}:${"m".repeat(500)}`
    expect(scope.length).toBeGreaterThan(512)
    await expect(store.acquire({ scope, key: "too-long", fingerprint: "fp", leaseDurationMs: 30_000 })).rejects.toThrow()
    expect(await rows("SELECT 1 FROM idempotency WHERE `key` = 'too-long'")).toEqual([])
  })

  it("stores and replays the job scope id of a tenant id of 100 three-byte characters (454 characters)", async () => {
    const tenantId = "中".repeat(100)
    const job = { jobType: "probe", jobVersion: 1, payload: {}, runAt: new Date("2026-01-01T00:00:00.000Z"), executionScope: { kind: "tenant", tenantId }, idempotencyKey: "wide-job" } as never
    const first = await jobStore.enqueue({ job, requester: { scope: "system" } })
    const second = await jobStore.enqueue({ job, requester: { scope: "system" } })
    expect(second.id).toBe(first.id)
    const [stored] = await rows("SELECT idempotency_scope AS s FROM jobs WHERE id = ?", [first.id])
    expect(String(stored!.s).length).toBe(encodeExecutionScopeId({ kind: "tenant", tenantId }).length)
    expect(String(stored!.s).length).toBeGreaterThan(255)
    expect((await jobStore.getByIdempotencyKey({ key: "wide-job", requester: { scope: "tenant", tenantId, actorId: "it" } }))?.id).toBe(first.id)
  })
})
