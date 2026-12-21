import type { Pool, RowDataPacket } from "mysql2/promise"
import { afterAll, beforeAll, describe } from "vitest"
import { DrizzleMySqlSequenceStore, DrizzleMySqlTemporalHistoryStore, DrizzleMySqlWorkflowStore } from "@xonava/adapters/drizzle-mysql"
import { openMySqlFixture } from "./database.js"
import { registerHistoryRetentionTests, type HistoryRetentionHarness } from "../shared/historyRetention.js"
import { registerWorkflowInstanceRetentionTests, type WorkflowInstanceRetentionHarness } from "../shared/workflowInstanceRetention.js"

describe("MySQL history and instance retention", () => {
  let pool: Pool
  let history: HistoryRetentionHarness
  let instances: WorkflowInstanceRetentionHarness
  beforeAll(async () => {
    pool = (await openMySqlFixture()).pool
    history = {
      temporal: new DrizzleMySqlTemporalHistoryStore(pool as never),
      sequences: new DrizzleMySqlSequenceStore(pool as never),
      history: async (target) => {
        const keys = [target.scopeId, target.entityType, target.entityId]
        const numbers = async (table: string) => (await pool.query<RowDataPacket[]>(`SELECT revision FROM ${table} WHERE scope_hash=UNHEX(SHA2(?,256)) AND entity_type=? AND entity_id=? ORDER BY revision`, keys))[0].map((row) => Number(row.revision))
        return { revisions: await numbers("temporal_revisions"), snapshots: await numbers("temporal_snapshots") }
      },
      periods: async (name) => (await pool.query<RowDataPacket[]>("SELECT period FROM sequences WHERE name=? ORDER BY period", [name]))[0].map((row) => String(row.period)),
    }
    instances = {
      store: new DrizzleMySqlWorkflowStore(pool),
      age: async (ids, ageMs) => { await pool.query("UPDATE workflows SET updated_at = TIMESTAMPADD(MICROSECOND, -? * 1000, UTC_TIMESTAMP(3)) WHERE id IN (?)", [ageMs, ids]) },
      existing: async (ids) => (await pool.query<RowDataPacket[]>("SELECT id FROM workflows WHERE id IN (?) ORDER BY id", [ids]))[0].map((row) => String(row.id)),
      receipts: async (ids) => Number((await pool.query<RowDataPacket[]>("SELECT count(*) AS n FROM workflow_signals WHERE instance_id IN (?)", [ids]))[0][0]!.n),
      cleanup: async (prefix) => {
        await pool.query("DELETE FROM workflow_signals WHERE instance_id LIKE ?", [`%${prefix}%`])
        await pool.query("DELETE FROM workflows WHERE id LIKE ?", [`%${prefix}%`])
      },
    }
  })
  afterAll(() => pool.end())

  registerHistoryRetentionTests(() => history, `hrmy${Date.now()}`)
  registerWorkflowInstanceRetentionTests(() => instances, `irmy${Date.now()}`)
})
