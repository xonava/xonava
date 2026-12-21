import pg from "pg"
import { afterAll, beforeAll, describe } from "vitest"
import { DrizzlePgSequenceStore, DrizzlePgTemporalHistoryStore, DrizzlePgWorkflowStore } from "@xonava/adapters/drizzle-pg"
import { openPgFixture, pgCertificationUrl } from "./database.js"
import { registerHistoryRetentionTests, type HistoryRetentionHarness } from "../shared/historyRetention.js"
import { registerWorkflowInstanceRetentionTests, type WorkflowInstanceRetentionHarness } from "../shared/workflowInstanceRetention.js"

const SCHEMA = "framework_test"

describe("PostgreSQL history and instance retention", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 8 })
  const history: HistoryRetentionHarness = {
    temporal: new DrizzlePgTemporalHistoryStore(pool, SCHEMA),
    sequences: new DrizzlePgSequenceStore(pool, SCHEMA),
    history: async (target) => {
      const keys = [target.scopeId, target.entityType, target.entityId]
      const numbers = async (table: string) => (await pool.query(`SELECT revision FROM ${SCHEMA}.${table} WHERE scope_id=$1 AND entity_type=$2 AND entity_id=$3 ORDER BY revision`, keys)).rows.map((row) => Number(row.revision))
      return { revisions: await numbers("temporal_revisions"), snapshots: await numbers("temporal_snapshots") }
    },
    periods: async (name) => (await pool.query(`SELECT period FROM ${SCHEMA}.sequences WHERE name=$1 ORDER BY period`, [name])).rows.map((row) => String(row.period)),
  }
  const store = new DrizzlePgWorkflowStore(pool, { schema: SCHEMA })
  const instances: WorkflowInstanceRetentionHarness = {
    store,
    age: async (ids, ageMs) => { await pool.query(`UPDATE ${SCHEMA}.workflows SET updated_at = clock_timestamp() - ($2 * interval '1 millisecond') WHERE id = ANY($1)`, [ids as string[], ageMs]) },
    existing: async (ids) => (await pool.query(`SELECT id FROM ${SCHEMA}.workflows WHERE id = ANY($1) ORDER BY id`, [ids as string[]])).rows.map((row) => String(row.id)),
    receipts: async (ids) => Number((await pool.query(`SELECT count(*) AS n FROM ${SCHEMA}.workflow_signals WHERE instance_id = ANY($1)`, [ids as string[]])).rows[0]!.n),
    cleanup: async (prefix) => {
      await pool.query(`DELETE FROM ${SCHEMA}.workflow_signals WHERE instance_id LIKE $1`, [`%${prefix}%`])
      await pool.query(`DELETE FROM ${SCHEMA}.workflows WHERE id LIKE $1`, [`%${prefix}%`])
    },
  }
  beforeAll(async () => { const fixture = await openPgFixture(); await fixture.end() })
  afterAll(() => pool.end())

  registerHistoryRetentionTests(() => history, `hrpg${Date.now()}`)
  registerWorkflowInstanceRetentionTests(() => instances, `irpg${Date.now()}`)
})
