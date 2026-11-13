# Persistence API

`@xonava/core/persistence` exports datasource/routing, provider/repository, tenant-scoping, transaction/batch, bulk, streaming, and capability contracts. Applications should obtain a provider from a public adapter subpath, scope it with trusted tenant authority, and pass it through operation services. Use capability guards before interactive transactions or atomic batches. Versioned writes require `expectedVersion`; scoped wrappers brand validated providers. Provider-specific setup lives in `@xonava/adapters/drizzle-pg`, `@xonava/adapters/drizzle-mysql`, or `@xonava/adapters/drizzle-d1`. Each of those subpaths exports `defineDrizzleEntity(table, options)`, which derives the entity descriptor, registry column map and default validation from a Drizzle table and compiles it with `defineEntity`; see [declare an entity once](../guides/declare-an-entity-once.md). Never import `drizzle-shared` or private source paths.

## Managing the framework schema with drizzle-kit

The framework's own tables ship as reference SQL in `@xonava/adapters/migrations/<postgres|mysql|d1>/`. If you manage your schema with drizzle-kit, export the same tables as Drizzle schema objects instead of copying the SQL:

| Subpath | Factory | Default tables |
| --- | --- | --- |
| `@xonava/adapters/drizzle-pg/schema` | `createPgFrameworkSchema({ schema?, tables? })` | `xonavaWorkflows`, `xonavaWorkflowSignals`, `xonavaJobProgress`, `xonavaInboxRecords`, `xonavaOutboxDeliveryRecords`, `xonavaLeaseRecords`, `xonavaTemporalHeads`, `xonavaTemporalRevisions`, `xonavaTemporalSnapshots`, `xonavaSequences`, `xonavaSchemaVersion` |
| `@xonava/adapters/drizzle-mysql/schema` | `createMySqlFrameworkSchema({ database?, tables? })` | the PostgreSQL set without inbox, outbox delivery and lease records, plus `xonavaAudit`, `xonavaOutbox`, `xonavaCacheGenerations`, `xonavaIdempotency`, `xonavaAtomicRecords`, `xonavaLeases`, `xonavaJobs`, `xonavaJobExecutions`, `xonavaSchedules` |
| `@xonava/adapters/drizzle-d1/schema` | `createD1FrameworkSchema({ tables? })` | the PostgreSQL set (with the `framework_` table prefix) plus `xonavaJobFences` (`framework_j1_jobs`) |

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

The reference migrations record themselves in `xonava_schema_version` (one row per migration id, the file name without `.sql`; PostgreSQL and D1 `0006`, MySQL `0007`). If drizzle-kit creates your tables, insert the rows for the reference migrations your schema matches (the `PG_FRAMEWORK_MIGRATIONS`, `MYSQL_FRAMEWORK_MIGRATIONS` or `D1_FRAMEWORK_MIGRATIONS` ids), for example in a custom migration. `assertPgFrameworkSchemaVersion(pool, { schema? })`, `assertMySqlFrameworkSchemaVersion(pool, { database? })` and `assertD1FrameworkSchemaVersion(db)` throw a `ConfigurationError` that names the missing table or the missing migrations. The startup check is opt-in:

```ts
import { createPgFrameworkSchemaCheck } from "@xonava/adapters/drizzle-pg"

await runtime.readyAfterStartupChecks({
  satisfiedReadiness: new Set(["database"]),
  startupChecks: [createPgFrameworkSchemaCheck(pool)],
})
```

Without `startupChecks`, `readyAfterStartupChecks` is `ready()`. A failing check rejects and the runtime stays `SEALED`. The check key, `framework-schema-version`, also satisfies a readiness requirement of that name.
