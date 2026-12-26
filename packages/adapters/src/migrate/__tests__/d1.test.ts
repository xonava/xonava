import { afterEach, describe, expect, it } from "vitest"
import { createD1SchemaMigrator, D1_APPLY_LOCK_TABLE, type D1MigrationDatabase } from "../d1"
import { createFakeD1, type FakeD1 } from "../../__tests__/support/fakeD1"
import { D1_FRAMEWORK_MIGRATIONS } from "../../drizzle-d1/schema/frameworkSchema"

const opened: FakeD1[] = []
const fresh = (): FakeD1 => { const d1 = createFakeD1(); opened.push(d1); return d1 }
afterEach(() => { for (const d1 of opened.splice(0)) d1.close() })

describe("D1 schema migrator", () => {
  it("applies a fresh database in order and is a no-op the second time", async () => {
    const d1 = fresh()
    const migrator = createD1SchemaMigrator({ database: d1 as unknown as D1MigrationDatabase })
    const before = await migrator.status()
    expect(before.state).toBe("uninitialised")
    expect(before.pending).toEqual(D1_FRAMEWORK_MIGRATIONS)
    const applied = await migrator.apply()
    expect(applied).toMatchObject({ applied: true, state: "current", remaining: [] })
    expect(applied.migrations).toEqual(D1_FRAMEWORK_MIGRATIONS)
    const after = await migrator.status()
    expect(after.state).toBe("current")
    expect(after.columns).toEqual({ ok: true })
    expect(await migrator.apply()).toMatchObject({ applied: true, migrations: [] })
    expect(d1.sqlite.prepare(`SELECT count(*) AS n FROM ${D1_APPLY_LOCK_TABLE}`).get()).toEqual({ n: 0 })
  })

  it("is refused while another applier holds a live lease, and leaves that lease alone", async () => {
    const d1 = fresh()
    const database = d1 as unknown as D1MigrationDatabase
    let now = 1_000
    d1.sqlite.exec(`CREATE TABLE ${D1_APPLY_LOCK_TABLE} (id INTEGER PRIMARY KEY CHECK (id = 1), owner TEXT NOT NULL, expires_at_ms INTEGER NOT NULL)`)
    d1.sqlite.exec(`INSERT INTO ${D1_APPLY_LOCK_TABLE} VALUES (1, 'other', 5000)`)
    const migrator = createD1SchemaMigrator({ database, owner: "me", now: () => now })
    expect(await migrator.apply()).toEqual({ applied: false, reason: "SCHEMA_LOCKED", migrations: [], remaining: D1_FRAMEWORK_MIGRATIONS })
    expect(d1.sqlite.prepare(`SELECT owner FROM ${D1_APPLY_LOCK_TABLE}`).get()).toEqual({ owner: "other" })
    expect(d1.sqlite.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'jobs'").get()).toEqual({ n: 0 })
    // The lease ends: the next applier takes it over and releases it when done.
    now = 5_000
    expect(await migrator.apply()).toMatchObject({ applied: true })
    expect(d1.sqlite.prepare(`SELECT count(*) AS n FROM ${D1_APPLY_LOCK_TABLE}`).get()).toEqual({ n: 0 })
  })

  it("stops when its lease is taken over between migrations, and does not delete the new owner's lease", async () => {
    const d1 = fresh()
    const database = d1 as unknown as D1MigrationDatabase
    let batches = 0
    const stealing = new Proxy(database, { get: (target, key) => key === "batch"
      ? async (statements: unknown[]) => { const out = await target.batch(statements as never); if (++batches === 2) d1.sqlite.exec(`UPDATE ${D1_APPLY_LOCK_TABLE} SET owner = 'thief'`); return out }
      : (target as never)[key] })
    const result = await createD1SchemaMigrator({ database: stealing, owner: "me" }).apply()
    expect(result).toMatchObject({ applied: false, reason: "SCHEMA_LOCKED" })
    expect(result.migrations.length).toBe(2)
    expect(d1.sqlite.prepare(`SELECT owner FROM ${D1_APPLY_LOCK_TABLE}`).get()).toEqual({ owner: "thief" })
  })

  it("renews the lease before every migration", async () => {
    const d1 = fresh()
    const times: number[] = []
    let now = 0
    const migrator = createD1SchemaMigrator({ database: d1 as unknown as D1MigrationDatabase, owner: "me", lockTtlMs: 100, now: () => { now += 10; times.push(now); return now } })
    await migrator.apply()
    // One call to take the lease (twice: the expiry and the takeover test), then one per migration.
    expect(times.length).toBeGreaterThanOrEqual(D1_FRAMEWORK_MIGRATIONS.length)
  })

  it("applies only the selected domains and what they need", async () => {
    const d1 = fresh()
    expect(await createD1SchemaMigrator({ database: d1 as unknown as D1MigrationDatabase, domains: ["leases"] }).apply()).toMatchObject({ applied: true, migrations: ["base/0001_baseline", "leases/0001_baseline"] })
    expect(d1.sqlite.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'jobs'").get()).toEqual({ n: 0 })
  })
})
