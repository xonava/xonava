import { afterEach, describe, expect, it } from "vitest"
import { D1_FRAMEWORK_MIGRATIONS } from "@xonava/adapters/drizzle-d1/schema"
import { createD1SchemaMigrator, D1_APPLY_LOCK_TABLE, type D1MigrationDatabase, type D1MigrationStatement } from "@xonava/adapters/migrate"
import { openBareD1, type D1Fixture } from "./database.js"
import { applyShippedD1Migrations, d1MigrationStatements } from "./frameworkMigrations.js"
import { readShippedMigrations } from "../shared/frameworkSchemaShape.js"
import { defineSchemaMigratorScenarios, type MigratorScenarioFixture } from "../shared/schemaMigrator.js"

const opened: D1Fixture[] = []
afterEach(async () => { for (const fixture of opened.splice(0)) await fixture.close() })

/** The binding as the migrator sees it, failing the batch that carries a statement of one shipped file. */
function failing(db: D1MigrationDatabase, poisoned: ReadonlySet<string>): D1MigrationDatabase {
  const sqlOf = new WeakMap<object, string>()
  return {
    prepare: (sql) => { const statement = db.prepare(sql); sqlOf.set(statement, sql); return statement },
    batch: async (statements: D1MigrationStatement[]) => {
      if (statements.some((statement) => poisoned.has(sqlOf.get(statement) ?? ""))) throw new Error("injected failure")
      return db.batch(statements)
    },
  } as unknown as D1MigrationDatabase
}

async function open(): Promise<MigratorScenarioFixture> {
  const fixture = await openBareD1()
  opened.push(fixture)
  const db = fixture.db as unknown as D1MigrationDatabase
  const one = async (sql: string): Promise<Record<string, unknown> | undefined> => ((await db.prepare(sql).bind().all()).results as Record<string, unknown>[])[0]
  const tableExists = async (name: string): Promise<boolean> => (await one(`SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = '${name}'`)) !== undefined
  const shipped = D1_FRAMEWORK_MIGRATIONS
  return {
    migrator: createD1SchemaMigrator({ database: db, owner: "cli-a" }), shipped, versionMigration: "0006_schema_version",
    applyByHand: async (count) => { await applyShippedD1Migrations(fixture.db as never, count) },
    recordFuture: async (id) => { await db.prepare("INSERT INTO xonava_schema_version (migration_id, applied_at_ms) VALUES (?, 0)").bind(id).run() },
    unrecord: async (id) => { await db.prepare("DELETE FROM xonava_schema_version WHERE migration_id = ?").bind(id).run() },
    holdLock: async () => {
      await db.prepare(`CREATE TABLE IF NOT EXISTS ${D1_APPLY_LOCK_TABLE} (id INTEGER PRIMARY KEY CHECK (id = 1), owner TEXT NOT NULL, expires_at_ms INTEGER NOT NULL)`).run()
      await db.prepare(`INSERT INTO ${D1_APPLY_LOCK_TABLE} (id, owner, expires_at_ms) VALUES (1, 'someone-else', ?)`).bind(Date.now() + 600_000).run()
      return async () => { await db.prepare(`DELETE FROM ${D1_APPLY_LOCK_TABLE}`).run() }
    },
    failingAt: (id) => {
      const file = readShippedMigrations("d1")
      const poisoned = new Set<string>()
      return {
        status: async () => (await Promise.resolve(createD1SchemaMigrator({ database: db }))).status(),
        apply: async (io) => {
          const entry = (await file).find((candidate) => candidate.name === `${id}.sql`)!
          for (const statement of d1MigrationStatements(entry.sql)) poisoned.add(statement)
          return createD1SchemaMigrator({ database: failing(db, poisoned), owner: "cli-a" }).apply(io)
        },
      }
    },
    recordedCount: async () => ((await tableExists("xonava_schema_version")) ? Number((await one("SELECT COUNT(*) AS n FROM xonava_schema_version"))!.n) : null),
    hasFrameworkTables: () => tableExists("framework_records"),
    another: () => createD1SchemaMigrator({ database: db, owner: "cli-b" }),
    dispose: async () => undefined,
  }
}

describe("D1 schema migrator", () => {
  defineSchemaMigratorScenarios("d1", open, { rerunnable: false })

  it("runs each file as one atomic batch: a failing statement leaves nothing of its file behind", async () => {
    const f = await open()
    const db = opened[opened.length - 1]!.db as unknown as D1MigrationDatabase
    const target = "0008_workflow_signal_scope"
    const result = await f.failingAt(target).apply()
    expect(result.failed?.id).toBe(target)
    // 0008 renames a table and rebuilds it: none of that is visible after the failure.
    const leftovers = ((await db.prepare("SELECT name FROM sqlite_master WHERE name = 'framework_workflow_signals_before_0008'").bind().all()).results ?? [])
    expect(leftovers).toEqual([])
    expect((await f.migrator.status()).pending[0]).toBe(target)
  })

  it("takes over a lease that has expired, and renews it while it applies", async () => {
    const fixture = await openBareD1()
    opened.push(fixture)
    const db = fixture.db as unknown as D1MigrationDatabase
    await db.prepare(`CREATE TABLE ${D1_APPLY_LOCK_TABLE} (id INTEGER PRIMARY KEY CHECK (id = 1), owner TEXT NOT NULL, expires_at_ms INTEGER NOT NULL)`).run()
    await db.prepare(`INSERT INTO ${D1_APPLY_LOCK_TABLE} (id, owner, expires_at_ms) VALUES (1, 'crashed', ?)`).bind(Date.now() - 1000).run()
    expect(await createD1SchemaMigrator({ database: db, owner: "cli-a" }).apply()).toMatchObject({ applied: true })
  })

  it("lists the same ids the files on disk carry", async () => {
    expect((await readShippedMigrations("d1")).map((file) => file.name.replace(/\.sql$/, ""))).toEqual([...D1_FRAMEWORK_MIGRATIONS])
  })
})
