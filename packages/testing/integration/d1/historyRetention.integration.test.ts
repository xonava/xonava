import { afterAll, beforeAll, describe } from "vitest"
import { DrizzleD1SequenceStore, DrizzleD1TemporalHistoryStore, DrizzleD1WorkflowStore } from "@xonava/adapters/drizzle-d1"
import { temporaryD1Fixture, type D1Fixture } from "./database.js"
import { registerHistoryRetentionTests, type HistoryRetentionHarness } from "../shared/historyRetention.js"
import { registerWorkflowInstanceRetentionTests, type WorkflowInstanceRetentionHarness } from "../shared/workflowInstanceRetention.js"

describe("D1 history and instance retention", () => {
  let fixture: (D1Fixture & { cleanup(): Promise<void> }) | undefined
  let history: HistoryRetentionHarness
  let instances: WorkflowInstanceRetentionHarness
  beforeAll(async () => {
    fixture = await temporaryD1Fixture()
    const db = fixture.db
    const marks = (ids: readonly string[]) => ids.map(() => "?").join(",")
    history = {
      temporal: new DrizzleD1TemporalHistoryStore(db as never),
      sequences: new DrizzleD1SequenceStore(db as never),
      history: async (target) => {
        const keys = [target.scopeId, target.entityType, target.entityId]
        const numbers = async (table: string) => ((await db.prepare(`SELECT revision FROM ${table} WHERE scope_id=? AND entity_type=? AND entity_id=? ORDER BY revision`).bind(...keys).all()).results as Record<string, unknown>[]).map((row) => Number(row.revision))
        return { revisions: await numbers("framework_temporal_revisions"), snapshots: await numbers("framework_temporal_snapshots") }
      },
      periods: async (name) => ((await db.prepare("SELECT period FROM framework_sequences WHERE name=? ORDER BY period").bind(name).all()).results as Record<string, unknown>[]).map((row) => String(row.period)),
    }
    instances = {
      store: new DrizzleD1WorkflowStore(db as never),
      age: async (ids, ageMs) => { await db.prepare(`UPDATE framework_workflows SET updated_at_ms = CAST(unixepoch('subsec')*1000 AS INTEGER) - ? WHERE id IN (${marks(ids)})`).bind(ageMs, ...ids).run() },
      existing: async (ids) => ((await db.prepare(`SELECT id FROM framework_workflows WHERE id IN (${marks(ids)}) ORDER BY id`).bind(...ids).all()).results as Record<string, unknown>[]).map((row) => String(row.id)),
      receipts: async (ids) => Number(((await db.prepare(`SELECT count(*) AS n FROM framework_workflow_signals WHERE instance_id IN (${marks(ids)})`).bind(...ids).first()) as Record<string, unknown>).n),
      cleanup: async (prefix) => {
        await db.prepare("DELETE FROM framework_workflow_signals WHERE instance_id LIKE ?").bind(`%${prefix}%`).run()
        await db.prepare("DELETE FROM framework_workflows WHERE id LIKE ?").bind(`%${prefix}%`).run()
      },
    }
  })
  afterAll(async () => { await fixture?.close(); await fixture?.cleanup() })

  registerHistoryRetentionTests(() => history, `hrd1${Date.now()}`)
  registerWorkflowInstanceRetentionTests(() => instances, `ird1${Date.now()}`)
})
