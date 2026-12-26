import { Miniflare, convertV4MiniflareOptions } from "miniflare"
import { ASYNC_D1_WORKER_SCRIPT, asyncD1Binding } from "./asyncD1.js"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { DrizzleD1WorkflowStore } from "@xonava/adapters/drizzle-d1"
import { temporaryD1Fixture, type D1Fixture } from "./database.js"
import { tolerateStaleConnections } from "./staleConnection.js"
import { applyWorkflowStep } from "@xonava/core/workflow"
import { claim, ledgerViolations, registerWorkflowSignalBufferingTests, startInstance, type DbReceipt, type SignalBufferingHarness } from "../shared/workflowSignalBuffering.js"

const scope = { kind: "tenant", tenantId: "t1" } as const

describe("D1 buffered workflow signals", () => {
  let fixture: (D1Fixture & { cleanup(): Promise<void> }) | undefined
  let harness: SignalBufferingHarness
  beforeAll(async () => {
    fixture = await temporaryD1Fixture()
    const db = fixture.db
    harness = {
      store: new DrizzleD1WorkflowStore(db as never),
      // D1 serializes writes, so more iterations only add Miniflare round trips (each store call is a synchronous worker-thread fetch).
      raceRuns: 30,
      expireLease: async (id) => { await db.prepare("UPDATE framework_workflows SET lease_expires_at_ms = 0 WHERE id = ?").bind(id).run() },
      receipts: async (ids) => {
        const rows = await db.prepare(`SELECT id,instance_id,name,seq,consumed_at_ms,consumed_revision FROM framework_workflow_signals WHERE instance_id IN (${ids.map(() => "?").join(",")}) ORDER BY seq`).bind(...ids).all()
        return (rows.results as Record<string, unknown>[]).map((row): DbReceipt => ({ id: String(row.id), instanceId: String(row.instance_id), name: String(row.name), seq: Number(row.seq), consumed: row.consumed_at_ms != null, consumedRevision: row.consumed_revision == null ? null : Number(row.consumed_revision) }))
      },
    }
  })
  afterAll(async () => { await fixture?.close(); await fixture?.cleanup() })

  registerWorkflowSignalBufferingTests(() => harness, `sbd1${Date.now()}`)

  it("a lease that lapses between the consume and the update of a wait's commit consumes nothing (the receipt is not orphaned)", async () => {
    // SQLite reads 'now' once per statement, so the fence can pass for the consume and fail for the update inside one batch.
    // A trigger that expires the lease as the receipt is consumed reproduces that interleaving deterministically.
    const db = fixture!.db
    const store = new DrizzleD1WorkflowStore(db as never)
    const id = `sbd1-lapse-${Date.now()}`
    await startInstance(store, id)
    const { claim: running, fence } = await claim(store, id)
    expect(await store.deliverSignal({ id: `${id}-sig`, instanceId: id, name: "go", payload: { n: 1 } })).toEqual({ delivered: true, duplicate: false })
    await db.exec("CREATE TRIGGER sb_lease_lapses AFTER UPDATE OF consumed_at_ms ON framework_workflow_signals WHEN NEW.consumed_at_ms IS NOT NULL BEGIN UPDATE framework_workflows SET lease_expires_at_ms = 0 WHERE id = NEW.instance_id; END")
    try {
      expect(await store.commit(fence, applyWorkflowStep(running.instance, { kind: "wait", signal: "go" }, new Date()))).toBe(false)
    } finally { await db.exec("DROP TRIGGER sb_lease_lapses") }
    const rejected = await store.get(id)
    expect(rejected).toMatchObject({ status: "pending", revision: fence.revision, leaseOwner: "signals", resumeSignalId: null })
    expect(await harness.receipts([id])).toMatchObject([{ id: `${id}-sig`, consumed: false, consumedRevision: null }])
    // Once the wait has completed, a repeated commit with the old fence is rejected and must not un-consume the receipt the completed transition consumed.
    const next = await claim(store, id, "signals-2")
    expect(await store.commit(next.fence, applyWorkflowStep(next.claim.instance, { kind: "wait", signal: "go" }, new Date()))).toBe(true)
    expect(await store.get(id)).toMatchObject({ status: "pending", resumeSignalId: `${id}-sig`, revision: next.fence.revision + 1 })
    expect(await store.commit(next.fence, applyWorkflowStep(next.claim.instance, { kind: "wait", signal: "go" }, new Date()))).toBe(false)
    expect(await harness.receipts([id])).toMatchObject([{ id: `${id}-sig`, consumed: true, consumedRevision: next.fence.revision + 1 }])
    expect(await ledgerViolations(harness, [id])).toEqual([])
  })
})
