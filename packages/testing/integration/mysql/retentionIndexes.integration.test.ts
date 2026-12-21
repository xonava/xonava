import type { Pool, RowDataPacket } from "mysql2/promise"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { mysqlTable, varchar } from "drizzle-orm/mysql-core"
import { mysqlCursorSortIndexSql } from "@xonava/adapters/drizzle-mysql"
import { openMySqlFixture } from "./database.js"

/**
 * The indexes of migration 0015 are usable by the queries the stores run: EXPLAIN lists the index among `possible_keys` (the indexes the
 * optimizer can use for the predicate), which does not depend on the table's size the way the chosen `key` does.
 */
const cases: ReadonlyArray<readonly [string, string, string]> = [
  ["job execution prune by job", "SELECT 1 FROM job_executions WHERE job_id IN ('a','b')", "job_executions_job_idx"],
  ["audit prune", "SELECT id FROM audit WHERE created_at < DATE_SUB(NOW(3), INTERVAL 1 DAY) LIMIT 10", "audit_created_idx"],
  ["idempotency completed prune", "SELECT 1 FROM idempotency WHERE status = 'completed' AND completed_at < DATE_SUB(NOW(3), INTERVAL 1 DAY) LIMIT 10", "idempotency_completed_idx"],
  ["idempotency abandoned prune", "SELECT 1 FROM idempotency WHERE status = 'in-progress' AND created_at < DATE_SUB(NOW(3), INTERVAL 1 DAY) LIMIT 10", "idempotency_abandoned_idx"],
  ["idempotency finalizer poll", "SELECT 1 FROM idempotency WHERE status = 'business-committed' AND pending_invalidations IS NOT NULL AND (finalizer_claim_expires_at IS NULL OR finalizer_claim_expires_at < DATE_SUB(NOW(3), INTERVAL 1 DAY)) LIMIT 10", "idempotency_finalizer_idx"],
  ["job prune", "SELECT id FROM jobs WHERE status IN ('succeeded','failed','dead_letter','cancelled') AND completed_at < DATE_SUB(NOW(3), INTERVAL 1 DAY) ORDER BY id LIMIT 10", "jobs_completed_idx"],
  ["outbox table prune", "SELECT id FROM outbox WHERE created_at < 1 ORDER BY created_at, id LIMIT 10", "outbox_created_idx"],
  ["inbox delivery prune", "SELECT record_key FROM atomic_records WHERE record_state = 'processed' AND record_processed_at < '2026-01-01T00:00:00.000Z' ORDER BY record_state, record_processed_at, record_key LIMIT 10", "atomic_records_processed_idx"],
  ["outbox delivery prune", "SELECT record_key FROM atomic_records WHERE record_state = 'published' AND record_published_at < '2026-01-01T00:00:00.000Z' ORDER BY record_state, record_published_at, record_key LIMIT 10", "atomic_records_published_idx"],
  ["job claim order", "SELECT id FROM jobs WHERE claimable = 1 ORDER BY priority, run_at, id LIMIT 10", "jobs_claim_idx"],
  ["delivery due discovery", "SELECT record_key FROM atomic_records WHERE record_state = 'pending' AND record_next_attempt_at <= '2026-01-01T00:00:00.000Z' ORDER BY record_next_attempt_at, record_key LIMIT 10", "atomic_records_due_idx"],
  ["job list", "SELECT id FROM jobs WHERE scope = 'tenant' AND tenant_id = 't1' AND id < 'z' ORDER BY id DESC LIMIT 11", "jobs_list_idx"],
  ["job list by status", "SELECT id FROM jobs WHERE scope = 'tenant' AND tenant_id = 't1' AND status = 'failed' AND id < 'z' ORDER BY id DESC LIMIT 11", "jobs_list_status_idx"],
  ["workflow claim", "SELECT id FROM workflows WHERE (status = 'pending' OR (status = 'waiting' AND wake_at <= NOW(3))) AND (lease_expires_at IS NULL OR lease_expires_at < NOW(3)) ORDER BY updated_at LIMIT 10", "workflows_due_idx"],
  ["workflow list by status", "SELECT id FROM workflows WHERE status = 'failed' AND id > 'a' ORDER BY id LIMIT 11", "workflows_status_id_idx"],
  ["workflow list by type", "SELECT id FROM workflows WHERE workflow_type = 'order' AND id > 'a' ORDER BY id LIMIT 11", "workflows_type_id_idx"],
  ["workflow instance prune", "SELECT id FROM workflows WHERE status IN ('succeeded','failed','cancelled','compensation_failed') AND updated_at < DATE_SUB(NOW(3), INTERVAL 1 DAY) ORDER BY updated_at, id LIMIT 10", "workflows_status_updated_idx"],
  ["temporal snapshot floors", "SELECT scope_hash, MAX(revision) FROM temporal_snapshots WHERE occurred_at < DATE_SUB(NOW(3), INTERVAL 1 DAY) GROUP BY scope_hash, entity_type, entity_id", "temporal_snapshots_occurred_idx"],
  ["sequence period prune", "SELECT scope_hash FROM sequences WHERE name = 'inv' AND period < '2026-03' LIMIT 10", "sequences_name_period_idx"],
]

describe("MySQL retention and admin indexes (0015)", () => {
  let pool: Pool
  beforeAll(async () => { pool = (await openMySqlFixture()).pool })
  afterAll(async () => { await pool.query("DROP TABLE IF EXISTS cursor_items"); await pool.end() })

  const possibleKeys = async (sql: string): Promise<string> => (await pool.query<RowDataPacket[]>(`EXPLAIN ${sql}`))[0].map((row) => `${row.possible_keys ?? ""},${row.key ?? ""}`).join(",")

  it.each(cases)("%s can use its index", async (_label, sql, index) => { expect(await possibleKeys(sql)).toContain(index) })

  it("serves a text cursor page from the generated code-point functional index", async () => {
    const items = mysqlTable("cursor_items", { id: varchar("id", { length: 100 }).primaryKey(), name: varchar("name", { length: 100 }).notNull() })
    await pool.query("DROP TABLE IF EXISTS cursor_items")
    await pool.query("CREATE TABLE cursor_items (id VARCHAR(100) NOT NULL PRIMARY KEY, name VARCHAR(100) NOT NULL) ENGINE=InnoDB")
    for (let row = 0; row < 200; row++) await pool.query("INSERT INTO cursor_items VALUES (?, ?)", [`i${row}`, `n${String(row).padStart(4, "0")}`])
    await pool.query("ANALYZE TABLE cursor_items")
    const entity = { definition: { name: "Item", pagination: { strategy: "cursor", uniqueFields: ["name"] } }, table: items, columnMap: { id: items.id, name: items.name } }
    const statements = mysqlCursorSortIndexSql(entity)
    expect(statements).toHaveLength(1)
    const page = "SELECT id FROM cursor_items WHERE (CONVERT(`name` USING utf8mb4) COLLATE utf8mb4_0900_bin) > 'n0150' ORDER BY (CONVERT(`name` USING utf8mb4) COLLATE utf8mb4_0900_bin) LIMIT 11"
    expect(await possibleKeys(page)).not.toContain("cursor_items_name_cursor_idx")
    for (const statement of statements) await pool.query(statement)
    expect(await possibleKeys(page)).toContain("cursor_items_name_cursor_idx")
  })
})
