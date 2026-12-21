import mysql from "mysql2/promise"
import type { Pool, RowDataPacket } from "mysql2/promise"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { DrizzleMySqlJobStore, DrizzleMySqlScheduleStore, DrizzleMySqlWorkflowStore } from "@xonava/adapters/drizzle-mysql"
import { createJobRegistry, dispatchDueJobs, type JobExecutionContext } from "@xonava/core/execution"
import { mysqlCertificationUrl, uniqueMySqlDatabase } from "./database.js"
import {
  applyMySqlByteExactIdentifiersMigration, applyMySqlDurableExecutionAuthorityMigration, applyMySqlJobPartitionHeadIndexMigration, applyMySqlJobScopeKeyMigration, applyMySqlJobClaimOrderMigration,
  applyMySqlScheduleFailureCountMigration, applyMySqlScheduleNextRunNullableMigration, applyMySqlSchemaVersionMigration, applyMySqlSignalBufferingMigration,
  applyMySqlQuarantineAndRetentionMigration, applyMySqlWorkflowChildrenMigration, applyMySqlWorkflowSignalScopeMigration, readMySqlMigrationStatements,
} from "../../fixtures/mysql/bootstrap.js"
import { createDrizzleMySqlPersistenceProvider, DrizzleMySqlEntityRegistry } from "@xonava/adapters/drizzle-mysql"
import { drizzle } from "drizzle-orm/mysql2"
import { assertOperationEnqueuesWithItsOwnAuthority } from "../shared/executionAuthorityOperation.js"
import { encodeDurableExecutionAuthority } from "@xonava/core/security"
import { authorityFor } from "../shared/executionAuthority.js"
import { runAuthorityScenarios, tenantRequester, type AuthorityBackend } from "../shared/executionAuthorityScenarios.js"

// Own database: other suites share this server. It is built at 0009 (every reference migration before 0010), seeded with rows from
// before the migration, and 0010 is applied on top.
const DATABASE = uniqueMySqlDatabase("authority_it")
const LEGACY_TENANT = "pre-0010-tenant"

async function openDatabase(name: string): Promise<Pool> {
  const admin = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 1 })
  await admin.query(`DROP DATABASE IF EXISTS \`${name}\``)
  await admin.query(`CREATE DATABASE \`${name}\``)
  await admin.end()
  const url = new URL(mysqlCertificationUrl())
  url.pathname = `/${name}`
  return mysql.createPool({ uri: url.toString(), connectionLimit: 8 })
}

describe("MySQL durable execution authority (migration 0010)", () => {
  let pool: Pool
  let jobStore: DrizzleMySqlJobStore
  let workflowStore: DrizzleMySqlWorkflowStore
  let scheduleStore: DrizzleMySqlScheduleStore
  const rows = async (sql: string, params: unknown[] = []) => (await pool.query<RowDataPacket[]>(sql, params))[0]

  beforeAll(async () => {
    pool = await openDatabase(DATABASE)
    for (const statement of await readMySqlMigrationStatements("0001_framework.sql")) await pool.query(statement)
    await applyMySqlSignalBufferingMigration(pool)
    await applyMySqlScheduleNextRunNullableMigration(pool)
    await applyMySqlJobPartitionHeadIndexMigration(pool)
    await applyMySqlJobScopeKeyMigration(pool)
    await applyMySqlJobClaimOrderMigration(pool)
    await applyMySqlByteExactIdentifiersMigration(pool)
    await applyMySqlSchemaVersionMigration(pool)
    await applyMySqlScheduleFailureCountMigration(pool)
    await applyMySqlWorkflowSignalScopeMigration(pool)
    await pool.query("INSERT INTO jobs (id,job_type,job_version,tenant_id,scope,payload,status,priority,attempt,max_attempts,run_at,next_attempt_at,idempotency_key,idempotency_scope,fingerprint) VALUES ('pre-job','pre.job',1,?, 'tenant','{}','pending',0,0,3,UTC_TIMESTAMP(3)-INTERVAL 1 MINUTE,UTC_TIMESTAMP(3)-INTERVAL 1 MINUTE,'pre-k',?, 'fp')", [LEGACY_TENANT, `tenant:${LEGACY_TENANT}`])
    await pool.query("INSERT INTO schedules (id,scope,job_type,job_version,tenant_id,payload,cron_expression,timezone,overlap_policy,misfire_policy,next_run_at) VALUES ('pre-schedule','tenant','pre.scheduled',1,?, '{}','*/5 * * * *','UTC','allow','fire_now',UTC_TIMESTAMP(3)-INTERVAL 1 MINUTE)", [LEGACY_TENANT])
    await pool.query("INSERT INTO workflows (id,workflow_type,workflow_version,execution_scope,status,current_step,variables,compensation_stack) VALUES ('pre-workflow','pre.flow',1,?, 'pending','a','{}','[]')", [JSON.stringify({ kind: "tenant", tenantId: LEGACY_TENANT })])
    jobStore = new DrizzleMySqlJobStore(pool)
    workflowStore = new DrizzleMySqlWorkflowStore(pool)
    scheduleStore = new DrizzleMySqlScheduleStore(pool)
  })
  afterAll(async () => { await pool.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``); await pool.end() })

  it("adds a nullable MEDIUMTEXT authority column to jobs, schedules and workflows, keeps existing rows NULL; the fixture applies it once", async () => {
    expect(await rows("SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND COLUMN_NAME='authority'")).toEqual([])
    expect(await applyMySqlDurableExecutionAuthorityMigration(pool)).toBe(true)
    expect(await applyMySqlDurableExecutionAuthorityMigration(pool)).toBe(false)
    // The later migration adds the quarantine columns the schedule store now reads.
    await applyMySqlQuarantineAndRetentionMigration(pool)
    // And the linkage columns the workflow store reads (child workflows).
    await applyMySqlWorkflowChildrenMigration(pool)
    expect((await rows("SELECT TABLE_NAME AS t, DATA_TYPE AS d, IS_NULLABLE AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND COLUMN_NAME='authority' ORDER BY TABLE_NAME")).map((row) => ({ ...row }))).toEqual([
      { t: "jobs", d: "mediumtext", n: "YES" }, { t: "schedules", d: "mediumtext", n: "YES" }, { t: "workflows", d: "mediumtext", n: "YES" },
    ])
    expect((await rows("SELECT authority FROM jobs WHERE id='pre-job'"))[0]!.authority).toBeNull()
    expect((await rows("SELECT authority FROM schedules WHERE id='pre-schedule'"))[0]!.authority).toBeNull()
    expect((await rows("SELECT authority FROM workflows WHERE id='pre-workflow'"))[0]!.authority).toBeNull()
    expect(await rows("SELECT migration_id FROM xonava_schema_version WHERE migration_id='0010_durable_execution_authority'")).toHaveLength(1)
    const statements = await readMySqlMigrationStatements("0010_durable_execution_authority.sql")
    expect(statements).toHaveLength(4)
    expect(statements[3]).toBe("INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('0010_durable_execution_authority')")
  })

  it("leaves a pre-existing job untouched, ignores the removed legacy option, and runs it only once its authority is backfilled", async () => {
    const requester = tenantRequester(LEGACY_TENANT)
    const stored = await jobStore.getById({ id: "pre-job", requester })
    expect(stored!.authority ?? null).toBeNull()
    const seen: JobExecutionContext[] = []
    const registry = createJobRegistry()
    registry.register({ type: "pre.job", version: 1, scope: "tenant", maxAttempts: 3, retryDelayMs: 0, retryBackoffMultiplier: 1, decodePayload: (input) => input as Record<string, unknown>, execute: async (execution) => { seen.push(execution); return { success: true } } })
    const run = (extra: Record<string, unknown>) => dispatchDueJobs({ store: jobStore, registry, workerId: "pre-runner", leaseDurationMs: 30_000, claimLimit: 5, requester, ...extra } as never)
    expect(await run({})).toMatchObject({ claimed: 0, succeeded: 0, deadLettered: 0 })
    expect(seen).toHaveLength(0)
    expect(await jobStore.getById({ id: "pre-job", requester })).toMatchObject({ status: "pending", currentAttempt: 0, lastError: null })
    expect(await jobStore.countWithoutAuthority!({ requester })).toBe(1)
    // The removed legacyAuthority option has no effect: the row is still not claimed, run or consumed.
    expect(await run({ legacyAuthority: { mode: "system-identity", identityId: "migration-bot" } })).toMatchObject({ claimed: 0, succeeded: 0, deadLettered: 0 })
    expect(seen).toHaveLength(0)
    expect(await jobStore.countWithoutAuthority!({ requester })).toBe(1)
    // Backfilling the column from a trusted source is the migration path: the job then runs as that stored authority.
    await pool.query("UPDATE jobs SET authority=? WHERE id=?", [encodeDurableExecutionAuthority(authorityFor({ kind: "tenant", tenantId: LEGACY_TENANT })), "pre-job"])
    expect(await run({})).toMatchObject({ succeeded: 1 })
    expect(seen[0]!.authority).toMatchObject({ source: "stored", identity: { actor: { id: "integration-actor" } }, scope: { kind: "tenant", tenantId: LEGACY_TENANT } })
  })

  it("reads a pre-existing workflow instance as having no authority", async () => {
    expect((await workflowStore.get("pre-workflow"))!.authority ?? null).toBeNull()
  })

  it("persists, reads back and runs authority for jobs, workflows and schedules", async () => {
    const backend: AuthorityBackend = {
      jobStore, workflowStore, scheduleStore,
      insertSchedule: async (row) => { await pool.query("INSERT INTO schedules (id,scope,job_type,job_version,tenant_id,payload,cron_expression,timezone,overlap_policy,misfire_policy,next_run_at,authority) VALUES (?,'tenant',?,?,?,'{}','*/5 * * * *','UTC','allow','fire_now',UTC_TIMESTAMP(3)-INTERVAL 1 MINUTE,?)", [row.id, row.jobType, row.jobVersion, row.tenantId, row.authority]) },
      rawAuthority: async (table, id) => ((await rows(`SELECT authority FROM ${table} WHERE id=?`, [id]))[0]?.authority as string | null | undefined) ?? null,
      setRawAuthority: async (table, id, value) => { await pool.query(`UPDATE ${table} SET authority=? WHERE id=?`, [value, id]) },
    }
    await runAuthorityScenarios(backend, "my-auth")
  })

  it("an operation run through the pipeline enqueues a job and a workflow that run with exactly its identity and scope", async () => {
    const persistence = createDrizzleMySqlPersistenceProvider({ db: drizzle(pool as never) as never, registry: new DrizzleMySqlEntityRegistry() as never })
    await assertOperationEnqueuesWithItsOwnAuthority({ persistence, jobStore, workflowStore, scheduleStore, shape: "standard" }, "my-op")
  })

  it("stores a long authority exactly, without truncation", async () => {
    const { authorityFor } = await import("../shared/executionAuthority.js")
    const { decodeDurableExecutionAuthority } = await import("@xonava/core/security")
    const scope = { kind: "tenant", tenantId: "my-auth-big" } as const
    const authority = authorityFor(scope, { actorId: "big", basis: { kind: "system", reason: "r".repeat(400) } })
    const job = await jobStore.enqueue({ requester: tenantRequester("my-auth-big"), job: { executionScope: scope, jobType: "big", jobVersion: 1, payload: {} }, authority })
    expect(decodeDurableExecutionAuthority((await rows("SELECT authority FROM jobs WHERE id=?", [job.id]))[0]!.authority as string)).toEqual(authority)
  })
})
