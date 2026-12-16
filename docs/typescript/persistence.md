# Persistence API

`@xonava/core/persistence` exports datasource/routing, provider/repository, tenant-scoping, transaction/batch, bulk, streaming, and capability contracts. Applications should obtain a provider from a public adapter subpath, scope it with trusted tenant authority, and pass it through operation services. Use capability guards before interactive transactions or atomic batches. Versioned writes require `expectedVersion`; scoped wrappers brand validated providers. Provider-specific setup lives in `@xonava/adapters/drizzle-pg`, `@xonava/adapters/drizzle-mysql`, or `@xonava/adapters/drizzle-d1`. Each of those subpaths exports `defineDrizzleEntity(table, options)`, which derives the entity descriptor, registry column map and default validation from a Drizzle table and compiles it with `defineEntity`; see [declare an entity once](../guides/declare-an-entity-once.md). Never import `drizzle-shared` or private source paths.

## Managing the framework schema with drizzle-kit

The framework's own tables ship as reference SQL in `@xonava/adapters/migrations/<postgres|mysql|d1>/`. If you manage your schema with drizzle-kit, export the same tables as Drizzle schema objects instead of copying the SQL:

| Subpath | Factory | Default tables |
| --- | --- | --- |
| `@xonava/adapters/drizzle-pg/schema` | `createPgFrameworkSchema({ schema?, tables? })` | `xonavaWorkflows`, `xonavaWorkflowSignals`, `xonavaJobs`, `xonavaJobExecutions`, `xonavaJobProgress`, `xonavaSchedules`, `xonavaIdempotencyReceipts`, `xonavaAuditRecords`, `xonavaOutboxEvents`, `xonavaTagGenerations`, `xonavaInboxRecords`, `xonavaOutboxDeliveryRecords`, `xonavaLeaseRecords`, `xonavaTemporalHeads`, `xonavaTemporalRevisions`, `xonavaTemporalSnapshots`, `xonavaSequences`, `xonavaSchemaVersion` |
| `@xonava/adapters/drizzle-mysql/schema` | `createMySqlFrameworkSchema({ database?, tables? })` | the PostgreSQL set without inbox, outbox delivery and lease records, with `xonavaAudit`, `xonavaOutbox`, `xonavaCacheGenerations` and `xonavaIdempotency` in place of the `Receipts`/`Records`/`Events`/`Generations` tables, plus `xonavaAtomicRecords` and `xonavaLeases` |
| `@xonava/adapters/drizzle-d1/schema` | `createD1FrameworkSchema({ tables? })` | the PostgreSQL set (the workflow, progress, record, lease, temporal, sequence and schema version tables with the `framework_` table prefix; the job, schedule, idempotency, audit, outbox and tag generation tables unprefixed) plus `xonavaIdempotencyAssertions` (with its ownership-fence capability) (the job progress table is `job_progress`; the progress store fences on the live claim of `jobs`) |

The job, schedule, idempotency, audit, outbox and tag generation stores take these tables as Drizzle objects: pass the table and, where the store asks for one, `getTableColumns(table)` as the column map. For example, on PostgreSQL:

```ts
import { getTableColumns } from "drizzle-orm"
import { createDrizzleJobStore, createDrizzlePgIdempotencyStore, createDrizzleAuditSinkFactory, createPgSession } from "@xonava/adapters/drizzle-pg"
import { xonavaJobs, xonavaJobExecutions, xonavaIdempotencyReceipts, xonavaAuditRecords } from "@xonava/adapters/drizzle-pg/schema"

const jobStore = createDrizzleJobStore(createPgSession(db), { jobsTable: xonavaJobs, executionsTable: xonavaJobExecutions, columnMap: { jobs: getTableColumns(xonavaJobs), executions: getTableColumns(xonavaJobExecutions) } })
const idempotency = createDrizzlePgIdempotencyStore(createPgSession(db), xonavaIdempotencyReceipts)
const auditSinks = createDrizzleAuditSinkFactory(xonavaAuditRecords)
```

The outbox table (`xonavaOutbox` on MySQL, `xonavaOutboxEvents` on PostgreSQL and D1) holds one column per outbox field; map the framework record onto it in the sink's `mapRecord`: `({ type, version, aggregateType, aggregateId, payload, occurredAt }) => ({ eventType: type, eventVersion: version, aggregateType, aggregateId, payload, occurredAt })`.

The tables match the shipped migrations column for column: names, types, collations, nullability, defaults, keys, indexes and checks. An integration test compares them with the catalog of a database migrated with the shipped files, on every database. The default tables use the default names (PostgreSQL schema `public`, the stores' default). Use the factory to place them in another schema or database, or to rename the tables whose store takes a table name; index and constraint names follow the table names. Re-export the tables from a file in your drizzle-kit `schema`:

```ts
// db/framework.ts, listed in drizzle.config.ts `schema`
export * from "@xonava/adapters/drizzle-pg/schema"

// or, in another PostgreSQL schema:
import { createPgFrameworkSchema } from "@xonava/adapters/drizzle-pg/schema"
export const { workflows, workflowSignals, jobProgress, temporalHeads, temporalRevisions, temporalSnapshots, sequences, leaseRecords, inboxRecords, outboxDeliveryRecords, schemaVersion } = createPgFrameworkSchema({ schema: "framework" })
```

drizzle-kit creates a new database in the final shape. For a database created with earlier reference migrations, apply the remaining reference files first: they carry data backfills and table rebuilds (the workflow signal backfill, MySQL `0002` and `0006`) that drizzle-kit would not reproduce, then let drizzle-kit diff from there. On D1, keep the two `framework_temporal_heads` triggers from `0001` in a custom drizzle-kit migration; Drizzle cannot declare triggers. [Known limitations](../KNOWN-LIMITATIONS.md#framework-schema-in-drizzle-kit) lists what is and is not covered.

### Schema version check

The reference migrations record themselves in `xonava_schema_version` (one row per migration id, the file name without `.sql`; PostgreSQL and D1 `0006`, MySQL `0007`). If drizzle-kit creates your tables, insert the rows for the reference migrations your schema matches (the `PG_FRAMEWORK_MIGRATIONS`, `MYSQL_FRAMEWORK_MIGRATIONS` or `D1_FRAMEWORK_MIGRATIONS` ids), for example in a custom migration. `assertPgFrameworkSchemaVersion(pool, { schema? })`, `assertMySqlFrameworkSchemaVersion(pool, { database? })` and `assertD1FrameworkSchemaVersion(db)` throw a `ConfigurationError` that names the missing table or the missing migrations. Each takes `requiredMigrations` to check a subset of the ids instead of all of them.

**The check is required to reach READY, once per datasource.** `compileFramework` adds one readiness requirement per datasource, `framework-schema-version:<datasource key>` (`frameworkSchemaCheckKey(key)` in `@xonava/core/bootstrap`). Only a passed startup check with that key satisfies it, and a check for datasource A never satisfies B, so start the runtime with the adapter's check for each datasource:

```ts
import { createPgFrameworkSchemaCheck } from "@xonava/adapters/drizzle-pg"
// MySQL: createMySqlFrameworkSchemaCheck(pool); D1: createD1FrameworkSchemaCheck(env.DB)

await runtime.readyAfterStartupChecks({
  startupChecks: [createPgFrameworkSchemaCheck(pool, { datasourceKey: "primary" })],
  satisfiedReadiness: new Set(["database"]), // your plan's other requirements, if any
})
```

Without the check, `ready()` and `readyAfterStartupChecks()` throw `framework readiness requirements missing: framework-schema-version:primary` (every datasource without a passed check is listed). A failing check names its datasource: `framework schema check failed for datasource reporting: ...`. A failing check rejects with its own error (for example `PostgreSQL framework schema is missing reference migrations: 0006_schema_version (not recorded in public.xonava_schema_version)`) and the runtime stays `SEALED`; fix the database and call `readyAfterStartupChecks` again. The key cannot be claimed through `satisfiedReadiness` (that throws), and a definition cannot declare a readiness requirement with that key: the compiler owns it. There is no opt-out. A plan without a datasource has no such requirement.

A check created without `datasourceKey` carries the bare `framework-schema-version` key (the prefix `FRAMEWORK_SCHEMA_VERSION_CHECK_KEY`). It satisfies no plan: since 0.5.0 the legacy mapping of that key to the only datasource is gone, so always pass `datasourceKey`. Such a check is still useful as a plain `assert()` guard for stores and handlers.

### Legacy idempotency scope check

Since 0.5.0 `compileFramework` also adds `framework-idempotency-scopes:<datasource key>` (`frameworkIdempotencyScopesCheckKey(key)`) for every datasource. Pass the adapter's check next to the schema check; it fails closed, naming `migrateLegacyIdempotencyScopes`, while an idempotency or job row still has an idempotency scope in the encoding 0.4.x wrote (`tenant:...`, or the bare job scopes `platform` and `system`):

```ts
import { createPgFrameworkSchemaCheck, createPgLegacyIdempotencyScopeCheck, migrateLegacyIdempotencyScopes } from "@xonava/adapters/drizzle-pg"
// MySQL: createMySqlLegacyIdempotencyScopeCheck(pool); D1: createD1LegacyIdempotencyScopeCheck(env.DB)

// Once, in the maintenance window after deploying 0.5.0: { rewritten, conflicts, conflictSamples }
const { rewritten, conflicts } = await migrateLegacyIdempotencyScopes(pool, { schema: "public" })

await runtime.readyAfterStartupChecks({
  startupChecks: [
    createPgFrameworkSchemaCheck(pool, { datasourceKey: "primary" }),
    createPgLegacyIdempotencyScopeCheck(pool, { datasourceKey: "primary" }),
  ],
})
```

The options name the tables when they are not the framework defaults (`tables: { idempotency, jobs }`, `null` skips one, `additionalIdempotencyTables` adds custom idempotency tables with `scope` and `key` columns) and the PostgreSQL `schema` or MySQL `database`. [Upgrading to 0.5.0: idempotency scopes](../KNOWN-LIMITATIONS.md#upgrading-to-050-idempotency-scopes) has the full procedure and what a conflict means.

### Column comparison

The migration ids say which files ran, not what the tables look like. Pass `columns: true` to the check, the guard or `assert*FrameworkSchemaVersion` to also compare the live catalog (`pg_catalog`, `information_schema`, `pragma_table_info`) with the shipped Drizzle schema of the dialect (`createPgFrameworkSchema`, `createMySqlFrameworkSchema`, `createD1FrameworkSchema`): every framework table and column must exist with the same type, nullability and primary key. A difference throws a `ConfigurationError` that lists names only, for example `PostgreSQL framework schema differs from the shipped schema (missing columns: schedules.last_error; column types differ: jobs.priority)`; types, defaults and values are never printed. Extra tables and columns are ignored, indexes, defaults and checks are not compared, and the option is off by default (one more catalog query at startup). If you renamed tables, pass the same `tables` (and `schema` / `database`) you gave the schema factory.

### Schema guard

`CRUD()` handlers and plain stores have no READY state, so they never ran the check. Create a guard and hand it to them:

```ts
import { createPgSchemaGuard } from "@xonava/adapters/drizzle-pg"
// MySQL: createMySqlSchemaGuard(pool, { database?, columns? }); D1: createD1SchemaGuard(env.DB, { columns? })

const schemaGuard = createPgSchemaGuard(pool, { datasourceKey: "primary", columns: true })

const handlers = CRUD(orders, { ...runtime, schemaGuard })
const jobs = createDrizzleJobStore(db, { ...config, schemaGuard })        // also schedule stores and repositories (PostgreSQL, D1; MySQL repositories)
await runtime.readyAfterStartupChecks({ startupChecks: [schemaGuard.startupCheck] }) // the same check, same memo
```

Every handler or store method awaits the guard before it does anything else. A passed check is remembered, so no query is added after the first success; a failed check is never remembered, so every call re-checks and rejects with the check's `ConfigurationError` until the schema is fixed. Concurrent first calls share one check. The guard is recommended wherever a plan is not compiled (an HTTP-only service, a worker that builds stores directly), and `columns: true` is recommended after hand-written or drizzle-kit migrations. Share one guard per datasource. For stores that take no `schemaGuard` option (the MySQL job and schedule stores, idempotency, outbox and audit sinks), wrap them: `withSchemaGuard(store, schemaGuard)` from `@xonava/core/bootstrap` returns the store with every method guarded (all wrapped methods return promises).
