import { Miniflare, convertV4MiniflareOptions } from "miniflare"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { DrizzleD1WorkflowStore } from "@xonava/adapters/drizzle-d1"
import { ASYNC_D1_WORKER_SCRIPT, asyncD1Binding } from "./asyncD1.js"
import { tolerateStaleConnections } from "./staleConnection.js"
import { applyD1Migration } from "../../fixtures/d1/bootstrap.js"
import { D1_FIXTURE_MIGRATIONS } from "../../fixtures/d1/schema.js"

// Own Miniflare instance: a database at 0007, where framework_workflow_signals still has `id` as its primary key.
describe("D1 migration 0008_workflow_signal_scope", () => {
  let mf: Miniflare
  let db: ReturnType<typeof asyncD1Binding>
  const all = async (sql: string) => ((await db.prepare(sql).all()).results as Record<string, unknown>[])

  beforeAll(async () => {
    mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: ASYNC_D1_WORKER_SCRIPT, compatibilityDate: "2025-09-01", d1Databases: { DB: "signal-scope" } }))
    db = tolerateStaleConnections(asyncD1Binding(mf))
    for (const name of D1_FIXTURE_MIGRATIONS.filter((file) => file < "0008")) await applyD1Migration(db, name)
    await db.exec(`INSERT INTO framework_workflows (id,workflow_type,workflow_version,execution_scope,status,current_step,variables,waiting_signal,created_at_ms,updated_at_ms) VALUES ('old-a','t',1,'{"kind":"tenant","tenantId":"t1"}','waiting','approve','{}','go',1,1)`)
    await db.exec(`INSERT INTO framework_workflows (id,workflow_type,workflow_version,execution_scope,status,current_step,variables,waiting_signal,created_at_ms,updated_at_ms) VALUES ('old-b','t',1,'{"kind":"tenant","tenantId":"t2"}','pending','approve','{}',NULL,1,1)`)
    await db.exec(`INSERT INTO framework_workflow_signals (id,instance_id,name,payload,delivered_at_ms,seq,consumed_at_ms,consumed_revision) VALUES ('pre-1','old-a','other','{"n":1}',1000,1,1500,4)`)
    await db.exec(`INSERT INTO framework_workflow_signals (id,instance_id,name,payload,delivered_at_ms,seq) VALUES ('pre-2','old-a','other','{"n":2}',2000,2)`)
    await db.exec(`INSERT INTO framework_workflow_signals (id,instance_id,name,payload,delivered_at_ms,seq) VALUES ('pre-3','old-b','go','{"n":3}',3000,3)`)
  })
  afterAll(async () => { await mf?.dispose() })

  const SELECT = "SELECT id,instance_id,name,payload,delivered_at_ms,seq,consumed_at_ms,consumed_revision FROM framework_workflow_signals ORDER BY seq"
  const indexes = async () => (await all("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'framework_workflow_signals' AND sql IS NOT NULL ORDER BY name")).map((row) => String(row.name))

  it("starts with the legacy global key: the same id on a second instance is rejected by the database", async () => {
    await expect(db.exec("INSERT INTO framework_workflow_signals (id,instance_id,name,payload,delivered_at_ms,seq) VALUES ('pre-1','old-b','other','{}',1,99)")).rejects.toThrow(/UNIQUE|constraint/i)
  })

  it("rebuilds the table with the (instance_id, id) key, keeps every row and its consumption state, keeps the old table, and is detected as applied the second time", async () => {
    const before = await all(SELECT)
    expect(before).toHaveLength(3)
    expect(await applyD1Migration(db, "0008_workflow_signal_scope.sql")).toBe(true)
    expect(await all(SELECT)).toEqual(before)
    // Nothing is destroyed: the old table stays with its rows (a published migration never drops a table).
    expect(await all(SELECT.replace("framework_workflow_signals", "framework_workflow_signals_before_0008"))).toEqual(before)
    // A second application is detected at its first statement and changes nothing.
    expect(await applyD1Migration(db, "0008_workflow_signal_scope.sql")).toBe(false)
    expect(await all(SELECT)).toEqual(before)
    expect(await indexes()).toEqual(["framework_workflow_signals_id_idx", "framework_workflow_signals_pending_idx", "framework_workflow_signals_seq_uq"])
    const columns = await all("SELECT name, \"notnull\" AS required, pk FROM pragma_table_info('framework_workflow_signals') ORDER BY cid")
    expect(columns.map((column) => [column.name, column.required, column.pk])).toEqual([
      ["id", 1, 2], ["instance_id", 1, 1], ["name", 1, 0], ["payload", 1, 0], ["delivered_at_ms", 1, 0], ["seq", 0, 0], ["consumed_at_ms", 0, 0], ["consumed_revision", 0, 0],
    ])
    expect(await all("SELECT \"table\" AS parent, \"on_delete\" AS onDelete FROM pragma_foreign_key_list('framework_workflow_signals')")).toEqual([{ parent: "framework_workflows", onDelete: "CASCADE" }])
        expect(await all("SELECT migration_id FROM xonava_schema_version WHERE migration_id = '0008_workflow_signal_scope'")).toHaveLength(1)
  })

  it("accepts the same id on another instance and still rejects it twice on one instance", async () => {
    await db.exec("INSERT INTO framework_workflow_signals (id,instance_id,name,payload,delivered_at_ms,seq) VALUES ('pre-1','old-b','other','{}',1,98)")
    await expect(db.exec("INSERT INTO framework_workflow_signals (id,instance_id,name,payload,delivered_at_ms,seq) VALUES ('pre-1','old-b','other','{}',1,97)")).rejects.toThrow(/UNIQUE|constraint/i)
    await db.exec("DELETE FROM framework_workflow_signals WHERE seq = 98")
  })

  it("keeps the cascade: deleting an instance removes its receipts only", async () => {
    await db.exec(`INSERT INTO framework_workflows (id,workflow_type,workflow_version,execution_scope,status,current_step,variables,created_at_ms,updated_at_ms) VALUES ('doomed','t',1,'{"kind":"tenant","tenantId":"t1"}','pending','approve','{}',1,1)`)
    await db.exec("INSERT INTO framework_workflow_signals (id,instance_id,name,payload,delivered_at_ms,seq) VALUES ('pre-1','doomed','other','{}',1,50)")
    await db.exec("PRAGMA foreign_keys = ON")
    await db.exec("DELETE FROM framework_workflows WHERE id = 'doomed'")
    expect((await all("SELECT instance_id FROM framework_workflow_signals WHERE id = 'pre-1'")).map((row) => row.instance_id)).toEqual(["old-a"])
  })

  it("lets the store deliver and consume per instance on the upgraded data, and enforce global dedupe against pre-upgrade receipts", async () => {
    // The store reads the columns later migrations add (closed receipts).
    for (const name of D1_FIXTURE_MIGRATIONS.filter((file) => file > "0008")) await applyD1Migration(db, name)
    const store = new DrizzleD1WorkflowStore(db as never)
    expect(await store.deliverSignal({ id: "pre-3", instanceId: "old-a", name: "go", payload: {} })).toEqual({ delivered: true, duplicate: false })
    expect(await store.get("old-a")).toMatchObject({ status: "pending", resumeSignalId: "pre-3" })
    expect(await store.deliverSignal({ id: "pre-3", instanceId: "old-b", name: "go", payload: {} })).toEqual({ delivered: false, duplicate: true })
    expect(await store.deliverSignal({ id: "pre-2", instanceId: "old-b", name: "go", payload: {} })).toEqual({ delivered: true, duplicate: false })
    expect(await store.deliverSignal({ id: "pre-2", instanceId: "old-b", name: "go", payload: {}, dedupe: "global" })).toEqual({ delivered: false, duplicate: true })
    expect(await store.deliverSignal({ id: "pre-1", instanceId: "old-b", name: "go", payload: {}, dedupe: "global" })).toEqual({ delivered: false, duplicate: true })
    expect(await store.getSignalById("old-a", "pre-3")).toMatchObject({ instanceId: "old-a" })
    expect(await store.getSignalById("old-b", "pre-3")).toMatchObject({ instanceId: "old-b" })
    const rows = await all("SELECT id,instance_id,consumed_at_ms IS NOT NULL AS consumed FROM framework_workflow_signals ORDER BY seq")
    expect(rows.map((row) => [row.id, row.instance_id, row.consumed])).toEqual([
      ["pre-1", "old-a", 1], ["pre-2", "old-a", 0], ["pre-3", "old-b", 0], ["pre-3", "old-a", 1], ["pre-2", "old-b", 0],
    ])
  })
})
