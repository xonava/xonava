import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { DrizzlePgWorkflowStore } from "@xonava/adapters/drizzle-pg"
import { bootstrapPostgresFixture } from "../../fixtures/postgres/bootstrap.js"
import { openPgFixture, pgCertificationUrl } from "./database.js"
import { registerWorkflowSignalBufferingTests, type DbReceipt, type SignalBufferingHarness } from "../shared/workflowSignalBuffering.js"

const toReceipts = (rows: Record<string, unknown>[]): DbReceipt[] => rows.map((row) => ({ id: String(row.id), instanceId: String(row.instance_id), name: String(row.name), seq: Number(row.seq), consumed: row.consumed_at != null, consumedRevision: row.consumed_revision == null ? null : Number(row.consumed_revision) }))

describe("PostgreSQL buffered workflow signals", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 8 })
  const harness: SignalBufferingHarness = {
    store: new DrizzlePgWorkflowStore(pool, { schema: "framework_test" }),
    expireLease: async (id) => { await pool.query("UPDATE framework_test.workflows SET lease_expires_at = now() - interval '1 minute' WHERE id = $1", [id]) },
    receipts: async (ids) => toReceipts((await pool.query("SELECT id,instance_id,name,seq,consumed_at,consumed_revision FROM framework_test.workflow_signals WHERE instance_id = ANY($1) ORDER BY seq", [ids])).rows),
  }
  beforeAll(async () => { const fixture = await openPgFixture(); await fixture.end() })
  afterAll(() => pool.end())

  registerWorkflowSignalBufferingTests(() => harness, `sbpg${Date.now()}`)

  it("bootstrapping the shared fixture again keeps pending receipts pending", async () => {
    const id = `sbpg-boot-${Date.now()}`
    await harness.store.start({ id, workflowType: "t", workflowVersion: 1, executionScope: { kind: "tenant", tenantId: "t1" }, initialStep: "approve", variables: {} })
    await harness.store.deliverSignal({ id: `${id}-sig`, instanceId: id, name: "go", payload: {} })
    const client = new pg.Client({ connectionString: pgCertificationUrl() })
    await client.connect()
    try { await bootstrapPostgresFixture(client) } finally { await client.end() }
    expect((await harness.receipts([id]))[0]).toMatchObject({ consumed: false })
  })
})
