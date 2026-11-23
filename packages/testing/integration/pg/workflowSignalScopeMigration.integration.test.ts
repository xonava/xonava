import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { DrizzlePgWorkflowStore } from "@xonava/adapters/drizzle-pg"
import { pgCertificationUrl } from "./database.js"
import { readPostgresMigration } from "../../fixtures/postgres/bootstrap.js"
import { POSTGRES_FIXTURE_MIGRATIONS } from "../../fixtures/postgres/schema.js"

// Own schema: other suites share this server.
const SCHEMA = "mig_signal_scope"
const scope = { kind: "tenant", tenantId: "t1" } as const

// A database at 0007: every earlier migration applied, so workflow_signals still has `id` as its primary key.
describe("PostgreSQL migration 0008_workflow_signal_scope", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 4 })

  beforeAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`)
    await pool.query(`CREATE SCHEMA ${SCHEMA}`)
    for (const name of POSTGRES_FIXTURE_MIGRATIONS.filter((file) => file < "0008")) await pool.query(await readPostgresMigration(name, SCHEMA))
    await pool.query(`INSERT INTO ${SCHEMA}.workflows (id,workflow_type,workflow_version,execution_scope,status,current_step,variables,waiting_signal) VALUES
      ('old-a','t',1,'{"kind":"tenant","tenantId":"t1"}','waiting','approve','{}','go'), ('old-b','t',1,'{"kind":"tenant","tenantId":"t2"}','pending','approve','{}',NULL)`)
    await pool.query(`INSERT INTO ${SCHEMA}.workflow_signals (id,instance_id,name,payload) VALUES ('pre-1','old-a','other','{"n":1}'),('pre-2','old-a','other','{"n":2}'),('pre-3','old-b','go','{"n":3}')`)
    await pool.query(`UPDATE ${SCHEMA}.workflow_signals SET consumed_at = now(), consumed_revision = 4 WHERE id = 'pre-1'`)
  })
  afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })

  const keys = async () => (await pool.query("SELECT conname, contype FROM pg_constraint WHERE conrelid = $1::regclass ORDER BY conname", [`${SCHEMA}.workflow_signals`])).rows

  it("starts with the legacy global key: the same id on a second instance is rejected by the database", async () => {
    expect((await keys()).find((row) => row.contype === "p")).toMatchObject({ conname: "workflow_signals_pkey" })
    await expect(pool.query(`INSERT INTO ${SCHEMA}.workflow_signals (id,instance_id,name,payload) VALUES ('pre-1','old-b','other','{}')`)).rejects.toThrow(/duplicate key/)
  })

  it("swaps the primary key for (instance_id, id), keeps every row and its consumption state, and is safe to re-run", async () => {
    const before = (await pool.query(`SELECT id,instance_id,name,payload,seq,delivered_at,consumed_at,consumed_revision FROM ${SCHEMA}.workflow_signals ORDER BY seq`)).rows
    const migration = await readPostgresMigration("0008_workflow_signal_scope.sql", SCHEMA)
    await pool.query(migration)
    await pool.query(migration)
    expect((await pool.query(`SELECT id,instance_id,name,payload,seq,delivered_at,consumed_at,consumed_revision FROM ${SCHEMA}.workflow_signals ORDER BY seq`)).rows).toEqual(before)
    expect(await keys()).toEqual([
      { conname: "workflow_signals_instance_id_fkey", contype: "f" },
      { conname: "workflow_signals_pkey", contype: "p" },
      { conname: "workflow_signals_seq_uq", contype: "u" },
    ])
    const column = await pool.query("SELECT is_nullable FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'workflow_signals' AND column_name = 'id'", [SCHEMA])
    expect(column.rows).toEqual([{ is_nullable: "NO" }])
    const indexes = await pool.query("SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = 'workflow_signals' ORDER BY indexname", [SCHEMA])
    expect(indexes.rows.map((row) => row.indexname)).toEqual(["workflow_signals_id_idx", "workflow_signals_pending_idx", "workflow_signals_pkey", "workflow_signals_seq_uq"])
    expect((await pool.query(`SELECT migration_id FROM ${SCHEMA}.xonava_schema_version WHERE migration_id = '0008_workflow_signal_scope'`)).rows).toHaveLength(1)
  })

  it("accepts the same id on another instance and still rejects it twice on one instance", async () => {
    await pool.query(`INSERT INTO ${SCHEMA}.workflow_signals (id,instance_id,name,payload) VALUES ('pre-1','old-b','other','{}')`)
    await expect(pool.query(`INSERT INTO ${SCHEMA}.workflow_signals (id,instance_id,name,payload) VALUES ('pre-1','old-b','other','{}')`)).rejects.toThrow(/duplicate key/)
    await expect(pool.query(`INSERT INTO ${SCHEMA}.workflow_signals (id,instance_id,name,payload) VALUES (NULL,'old-b','other','{}')`)).rejects.toThrow(/null value/)
    await pool.query(`DELETE FROM ${SCHEMA}.workflow_signals WHERE id = 'pre-1' AND instance_id = 'old-b'`)
  })

  it("lets the store deliver and consume per instance on the upgraded data, and enforce global dedupe against pre-upgrade receipts", async () => {
    // The store reads the columns later migrations add (closed_at), so bring the upgraded database up to date first.
    for (const name of POSTGRES_FIXTURE_MIGRATIONS.filter((file) => file > "0008")) await pool.query(await readPostgresMigration(name, SCHEMA))
    const store = new DrizzlePgWorkflowStore(pool, { schema: SCHEMA })
    // A pre-upgrade receipt id on another instance is now a separate receipt; the old instance still dedupes it.
    expect(await store.deliverSignal({ id: "pre-3", instanceId: "old-a", name: "go", payload: {} })).toEqual({ delivered: true, duplicate: false })
    expect(await store.get("old-a")).toMatchObject({ status: "pending", resumeSignalId: "pre-3" })
    expect(await store.deliverSignal({ id: "pre-3", instanceId: "old-b", name: "go", payload: {} })).toEqual({ delivered: false, duplicate: true })
    expect(await store.deliverSignal({ id: "pre-2", instanceId: "old-b", name: "go", payload: {} })).toEqual({ delivered: true, duplicate: false })
    expect(await store.deliverSignal({ id: "pre-2", instanceId: "old-b", name: "go", payload: {}, dedupe: "global" })).toEqual({ delivered: false, duplicate: true })
    expect(await store.deliverSignal({ id: "pre-1", instanceId: "old-b", name: "go", payload: {}, dedupe: "global" })).toEqual({ delivered: false, duplicate: true })
    expect(await store.getSignalById("old-a", "pre-3")).toMatchObject({ instanceId: "old-a" })
    expect(await store.getSignalById("old-b", "pre-3")).toMatchObject({ instanceId: "old-b" })
    // The pre-upgrade consumed receipt stays consumed; the consuming statement addressed exactly one row.
    const rows = (await pool.query(`SELECT id,instance_id,consumed_at IS NOT NULL AS consumed FROM ${SCHEMA}.workflow_signals ORDER BY seq`)).rows
    expect(rows).toEqual([
      { id: "pre-1", instance_id: "old-a", consumed: true },
      { id: "pre-2", instance_id: "old-a", consumed: false },
      { id: "pre-3", instance_id: "old-b", consumed: false },
      { id: "pre-3", instance_id: "old-a", consumed: true },
      { id: "pre-2", instance_id: "old-b", consumed: false },
    ])
  })
})
