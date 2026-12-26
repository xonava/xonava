import { afterEach, describe, expect, it } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { createAdminRunner, defineOperationsConfig, isDestructiveAdminAction, type AdminAuthorizer } from "@xonava/core/admin"
import { createUnrestrictedMutationPlan } from "@xonava/core/security"
import { createOperationContext } from "@xonava/core/operation"
import { D1_ADMIN_WRITABLE_FIELDS, DrizzleEntityRegistry, createDrizzleD1Adapter, createDrizzlePersistenceProvider } from "@xonava/adapters/drizzle-d1"
import { createD1FrameworkSchema } from "@xonava/adapters/drizzle-d1/schema"
import { requestFor } from "../../../core/src/admin/__tests__/adminFixtures.js"
import { D1_FRAMEWORK_MIGRATIONS } from "@xonava/adapters/drizzle-d1/schema"
import { createD1SchemaMigrator, D1_APPLY_LOCK_TABLE, type D1MigrationDatabase, type D1MigrationStatement } from "@xonava/adapters/migrate"
import { openBareD1, type D1Fixture } from "./database.js"
import { d1MigrationStatements } from "./frameworkMigrations.js"
import { readShippedMigrations } from "../shared/frameworkSchemaShape.js"
import { defineSchemaMigratorScenarios, type MigratorScenarioFixture } from "../shared/schemaMigrator.js"
import { readSqliteCatalog } from "../shared/schemaCatalog.js"

const opened: D1Fixture[] = []
afterEach(async () => { for (const fixture of opened.splice(0)) await fixture.close() })

/** The binding as the migrator sees it, failing the batch that carries a statement of one shipped file. */
function failing(db: D1MigrationDatabase, poisoned: ReadonlySet<string>): D1MigrationDatabase {
  const sqlOf = new WeakMap<object, string>()
  return {
    prepare: (sql: string) => { const statement = db.prepare(sql); sqlOf.set(statement, sql); return statement },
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
  const over = (owner: string): MigratorScenarioFixture["migrator"] => (domains) => createD1SchemaMigrator({ database: db, owner, ...(domains === undefined ? {} : { domains }) })
  const rows = async (sql: string) => ((await db.prepare(sql).bind().all()).results ?? []) as Record<string, unknown>[]
  return {
    dialect: "d1", shipped: D1_FRAMEWORK_MIGRATIONS, migrator: over("cli-a"), another: over("cli-b"),
    run: async (sql) => { for (const statement of d1MigrationStatements(sql)) await db.prepare(statement).run() },
    rows,
    record: async (id) => { await db.prepare("INSERT INTO xonava_schema_version (migration_id, applied_at_ms) VALUES (?, 0)").bind(id).run() },
    catalog: () => readSqliteCatalog(rows, (name) => name === D1_APPLY_LOCK_TABLE),
    holdLock: async () => {
      await db.prepare(`CREATE TABLE IF NOT EXISTS ${D1_APPLY_LOCK_TABLE} (id INTEGER PRIMARY KEY CHECK (id = 1), owner TEXT NOT NULL, expires_at_ms INTEGER NOT NULL)`).run()
      await db.prepare(`INSERT INTO ${D1_APPLY_LOCK_TABLE} (id, owner, expires_at_ms) VALUES (1, 'someone-else', ?)`).bind(Date.now() + 600_000).run()
      return async () => { await db.prepare(`DELETE FROM ${D1_APPLY_LOCK_TABLE}`).run() }
    },
    failingAt: (id) => {
      const poisoned = async () => new Set(d1MigrationStatements((await readShippedMigrations("d1")).find((file) => file.name === id)!.sql))
      return { status: (request) => over("cli-a")().status(request), apply: async (request, io) => createD1SchemaMigrator({ database: failing(db, await poisoned()), owner: "cli-a" }).apply(request, io) }
    },
    dispose: async () => { opened.splice(opened.indexOf(fixture), 1); await fixture.close() },
  }
}

describe("D1 schema migrator", () => {
  defineSchemaMigratorScenarios(open)

  it("runs each file as one atomic batch: a failing last statement leaves nothing of its file behind", async () => {
    const fixture = await openBareD1()
    opened.push(fixture)
    const db = fixture.db as unknown as D1MigrationDatabase
    await createD1SchemaMigrator({ database: db, domains: ["cache"] }).apply()
    // The database itself refuses the last statement of the file, the record of the migration.
    await db.prepare("CREATE TRIGGER refuse BEFORE INSERT ON xonava_schema_version WHEN NEW.migration_id = 'leases/0001_baseline' BEGIN SELECT RAISE(ABORT, 'refused'); END").run()
    expect(await createD1SchemaMigrator({ database: db, domains: ["leases"] }).apply()).toMatchObject({ applied: false, failed: { id: "leases/0001_baseline" } })
    expect((await db.prepare("SELECT name FROM sqlite_master WHERE name = 'framework_lease_records'").bind().all()).results).toEqual([])
    expect((await db.prepare("SELECT migration_id FROM xonava_schema_version WHERE migration_id LIKE 'leases%'").bind().all()).results).toEqual([])
  })

  it("takes over a lease that has expired, and renews it while it applies", async () => {
    const fixture = await openBareD1()
    opened.push(fixture)
    const db = fixture.db as unknown as D1MigrationDatabase
    await db.prepare(`CREATE TABLE ${D1_APPLY_LOCK_TABLE} (id INTEGER PRIMARY KEY CHECK (id = 1), owner TEXT NOT NULL, expires_at_ms INTEGER NOT NULL)`).run()
    await db.prepare(`INSERT INTO ${D1_APPLY_LOCK_TABLE} (id, owner, expires_at_ms) VALUES (1, 'crashed', ?)`).bind(Date.now() - 1000).run()
    expect(await createD1SchemaMigrator({ database: db, owner: "cli-a" }).apply()).toMatchObject({ applied: true })
  })

  it("the first apply on an empty database succeeds and its batch writes the audit record to the table that apply created", async () => {
    const fixture = await openBareD1()
    opened.push(fixture)
    const schema = createD1FrameworkSchema()
    const persistence = createDrizzlePersistenceProvider({ db: createDrizzleD1Adapter(drizzle(fixture.db as never) as never), registry: new DrizzleEntityRegistry(), auditTable: schema.auditRecords, mutationAssertionTable: schema.idempotencyAssertions })
    const environment = createOperationContext({
      persistence: persistence as never, runtimeCapabilities: { deferredExecution: false, cache: false },
      clock: { now: () => new Date() }, idGenerator: (() => { let n = 0; return () => `first-apply-${++n}` })(),
      auditSinkFactory: { create: () => ({ write: async () => undefined }) },
    } as never)
    const authorize: AdminAuthorizer = ({ action, operation }) => isDestructiveAdminAction(action)
      ? { allowed: true, plan: createUnrestrictedMutationPlan({ identity: operation.request!.identity, scope: operation.request!.scope, writableFields: new Set(D1_ADMIN_WRITABLE_FIELDS) }) }
      : { allowed: true }
    const config = defineOperationsConfig({ environment, operator: (request) => requestFor(request, undefined, "2020-01-01T00:00:00.000Z"), authorize, schema: createD1SchemaMigrator({ database: fixture.db as unknown as D1MigrationDatabase }) })
    expect(await createAdminRunner(config).run({ action: "schema.apply", confirm: true })).toMatchObject({ applied: true, remaining: [] })
    const rows = (await (fixture.db as unknown as D1MigrationDatabase).prepare("SELECT action, resource_type FROM audit_records").bind().all()).results
    expect(rows).toEqual([{ action: "admin.schema.apply", resource_type: "framework-schema" }])
  })
})
