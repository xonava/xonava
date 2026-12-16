import { expect, it } from "vitest"
import type { AdminSchemaPorts } from "@xonava/core/admin"

/** What a dialect gives the shared migrator scenarios: a database nobody has touched, and the few things only its SQL can do. */
export interface MigratorScenarioFixture {
  readonly migrator: AdminSchemaPorts
  /** The ids the build ships for this dialect, in order. */
  readonly shipped: readonly string[]
  /** The id of the migration that creates the schema version table. */
  readonly versionMigration: string
  /** Applies the first `count` shipped files outside the migrator, as an operator would by hand. */
  applyByHand(count: number): Promise<void>
  /** Records a migration id this build does not ship. */
  recordFuture(id: string): Promise<void>
  unrecord(id: string): Promise<void>
  /** A second applier that holds the apply lock until released. */
  holdLock(): Promise<() => Promise<void>>
  /** A migrator over the same database whose connection fails while applying `id`, as a database error would. */
  failingAt(id: string): AdminSchemaPorts
  /** Number of rows in the schema version table, or null when it does not exist. */
  recordedCount(): Promise<number | null>
  /** Whether the table of the first reference migration exists. */
  hasFrameworkTables(): Promise<boolean>
  /** A migrator that applies at the same time as `migrator` (its own connections). */
  another(): AdminSchemaPorts
  /** Closes the connections and drops the database or schema. */
  dispose(): Promise<void>
}

/**
 * The scenarios every dialect must pass: a fresh database shows everything pending, one apply applies it in order, status then shows
 * everything applied, a second apply is a no-op; a concurrent apply is refused; a failure is reported by migration and stops the run;
 * a newer schema, records out of order and unrecorded tables are refused before anything runs.
 */
export function defineSchemaMigratorScenarios(label: string, open: () => Promise<MigratorScenarioFixture>, options: { readonly rerunnable: boolean }): void {
  const scenario = (name: string, body: (fixture: MigratorScenarioFixture) => Promise<void>) => it(`${label}: ${name}`, async () => {
    const fixture = await open()
    try { await body(fixture) } finally { await fixture.dispose() }
  })

  scenario("a fresh database lists every migration as pending, apply applies them in order, status shows all applied, apply again is a no-op", async (f) => {
    const before = await f.migrator.status()
    expect(before).toMatchObject({ dialect: label, state: "uninitialised", canApply: true, unknown: [] })
    expect(before.pending).toEqual(f.shipped)
    expect(before.migrations.map((m) => m.id)).toEqual(f.shipped)
    expect(before.migrations.every((m) => !m.applied)).toBe(true)
    expect(before.columns).toBeUndefined()
    expect(await f.recordedCount()).toBeNull()

    const result = await f.migrator.apply()
    expect(result).toEqual({ applied: true, state: "current", migrations: f.shipped, remaining: [] })

    const after = await f.migrator.status()
    expect(after).toMatchObject({ state: "current", pending: [], unknown: [], canApply: true, columns: { ok: true } })
    expect(after.migrations.every((m) => m.applied)).toBe(true)
    expect(await f.recordedCount()).toBe(f.shipped.length)

    expect(await f.migrator.apply()).toEqual({ applied: true, state: "current", migrations: [], remaining: [] })
    expect(await f.recordedCount()).toBe(f.shipped.length)
  })

  scenario("a partly migrated database applies only the missing migrations", async (f) => {
    const upTo = f.shipped.indexOf(f.versionMigration) + 3
    await f.applyByHand(upTo)
    const status = await f.migrator.status()
    expect(status).toMatchObject({ state: "pending", canApply: true })
    expect(status.pending).toEqual(f.shipped.slice(upTo))
    const result = await f.migrator.apply()
    expect(result).toMatchObject({ applied: true, state: "current", migrations: f.shipped.slice(upTo) })
    expect((await f.migrator.status()).state).toBe("current")
  })

  scenario("a concurrent apply is refused while another applier holds the lock, and changes nothing", async (f) => {
    const release = await f.holdLock()
    const refused = await f.migrator.apply()
    expect(refused).toMatchObject({ applied: false, reason: "SCHEMA_LOCKED", migrations: [] })
    expect(refused.remaining).toEqual(f.shipped)
    expect(await f.recordedCount()).toBeNull()
    expect(await f.hasFrameworkTables()).toBe(false)
    // Reading never needs the lock.
    expect((await f.migrator.status()).state).toBe("uninitialised")
    await release()
    expect(await f.migrator.apply()).toMatchObject({ applied: true, migrations: f.shipped })
  })

  scenario("two appliers started together apply each migration once and both end on a current schema", async (f) => {
    const [first, second] = await Promise.all([f.migrator.apply(), f.another().apply()])
    const outcomes = [first, second]
    for (const outcome of outcomes) expect(outcome.reason === undefined || outcome.reason === "SCHEMA_LOCKED").toBe(true)
    const done = outcomes.flatMap((outcome) => outcome.migrations)
    expect(new Set(done).size).toBe(done.length)
    expect(done.length === 0 ? 0 : done.length).toBeLessThanOrEqual(f.shipped.length)
    expect(outcomes.some((outcome) => outcome.applied && outcome.migrations.length === f.shipped.length)).toBe(true)
    expect((await f.migrator.status()).state).toBe("current")
  })

  scenario("a failing migration is reported by id, the run stops there and earlier migrations stay applied", async (f) => {
    const failing = f.shipped[f.shipped.indexOf(f.versionMigration) + 2]!
    const result = await f.failingAt(failing).apply()
    expect(result).toMatchObject({ applied: false, reason: "MIGRATION_FAILED", failed: { id: failing } })
    expect(result.failed!.message.length).toBeGreaterThan(0)
    const index = f.shipped.indexOf(failing)
    expect(result.migrations).toEqual(f.shipped.slice(0, index))
    expect(result.remaining).toEqual(f.shipped.slice(index))
    const status = await f.migrator.status()
    expect(status).toMatchObject({ state: "pending" })
    expect(status.pending).toEqual(f.shipped.slice(index))
    // The next run continues from the failed migration.
    expect(await f.migrator.apply()).toMatchObject({ applied: true, migrations: f.shipped.slice(index) })
  })

  scenario("a failure before the schema version table exists leaves a database the next run handles by its dialect's rule", async (f) => {
    const failing = f.shipped[1]!
    const result = await f.failingAt(failing).apply()
    expect(result).toMatchObject({ applied: false, reason: "MIGRATION_FAILED", failed: { id: failing }, migrations: [f.shipped[0]] })
    const status = await f.migrator.status()
    expect(status.state).toBe("unversioned")
    if (options.rerunnable) {
      expect(status.canApply).toBe(true)
      expect(await f.migrator.apply()).toMatchObject({ applied: true, migrations: f.shipped })
    } else {
      expect(status).toMatchObject({ canApply: false })
      expect(await f.migrator.apply()).toMatchObject({ applied: false, reason: "SCHEMA_UNVERSIONED", migrations: [] })
    }
  })

  scenario("a database that records a migration this build does not ship is refused as a downgrade", async (f) => {
    await f.migrator.apply()
    await f.recordFuture("9999_from_the_future")
    const status = await f.migrator.status()
    expect(status).toMatchObject({ state: "ahead", canApply: false, unknown: ["9999_from_the_future"], pending: [] })
    expect(status.reason).toContain("newer framework schema")
    const count = await f.recordedCount()
    expect(await f.migrator.apply()).toMatchObject({ applied: false, reason: "SCHEMA_AHEAD", migrations: [] })
    expect(await f.recordedCount()).toBe(count)
  })

  scenario("a record missing before a later one is refused as out of order", async (f) => {
    await f.migrator.apply()
    const middle = f.shipped[f.shipped.length - 3]!
    await f.unrecord(middle)
    const status = await f.migrator.status()
    expect(status).toMatchObject({ state: "inconsistent", canApply: false, pending: [middle] })
    expect(await f.migrator.apply()).toMatchObject({ applied: false, reason: "SCHEMA_INCONSISTENT", migrations: [] })
  })

  scenario("framework tables that no schema version records are never guessed at on a dialect whose files cannot be re-run", async (f) => {
    await f.applyByHand(1)
    expect(await f.hasFrameworkTables()).toBe(true)
    const status = await f.migrator.status()
    expect(status.state).toBe("unversioned")
    expect(status.canApply).toBe(options.rerunnable)
    const result = await f.migrator.apply()
    if (options.rerunnable) expect(result).toMatchObject({ applied: true, migrations: f.shipped })
    else expect(result).toMatchObject({ applied: false, reason: "SCHEMA_UNVERSIONED", migrations: [], remaining: f.shipped })
  })

  scenario("a stopped run reports what is left and applies nothing more", async (f) => {
    const controller = new AbortController()
    controller.abort()
    const result = await f.migrator.apply({ signal: controller.signal })
    expect(result).toMatchObject({ applied: false, reason: "ABORTED", migrations: [] })
    expect(result.remaining).toEqual(f.shipped)
    expect(await f.hasFrameworkTables()).toBe(false)
  })
}
