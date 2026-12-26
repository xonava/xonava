# Upgrading Xonava

This guide holds what a deployment must do before it adopts a release: the framework's database migrations,
the schema checks and deployment order, and the breaking-change notes for each version. Read the migration
sections first, then the notes for every version between your current release and the one you install.
[Known limitations](../KNOWN-LIMITATIONS.md) lists what the framework does not do.

## Contents

- [Schema migrations and deployment](#schema-migrations-and-deployment)
  - [Apply the migrations first](#apply-the-migrations-first)
  - [Framework schema commands](#framework-schema-commands)
  - [After upgrading past D1 0008](#after-upgrading-past-d1-0008)
  - [Framework schema in drizzle-kit](#framework-schema-in-drizzle-kit)
  - [Rolling deployment order](#rolling-deployment-order)
  - [MySQL session time zone](#mysql-session-time-zone)
- [Upgrade notes by version](#upgrade-notes-by-version)
  - [Upgrading to 0.15.0: from 0.14.x](#upgrading-to-0150-from-014x)
  - [Upgrading to 0.14.0: from 0.13.x](#upgrading-to-0140-from-013x)
  - [Upgrading to 0.13.0: from 0.12.x](#upgrading-to-0130-from-012x)
  - [Upgrading to 0.12.0: from 0.11.x](#upgrading-to-0120-from-011x)
  - [Upgrading to 0.11.1: from 0.11.0](#upgrading-to-0111-from-0110)
  - [Upgrading to 0.11.0: from 0.10.x](#upgrading-to-0110-from-010x)
  - [Upgrading to 0.10.2: from 0.10.1](#upgrading-to-0102-from-0101)
  - [Upgrading to 0.10.1: from 0.10.0](#upgrading-to-0101-from-0100)
  - [Upgrading to 0.10.0: from 0.9.x](#upgrading-to-0100-from-09x)
  - [Upgrading to 0.10.0: ABAC list projection](#upgrading-to-0100-abac-list-projection)
  - [Upgrading to 0.10.0: refusals before the body](#upgrading-to-0100-refusals-before-the-body)
  - [Upgrading to 0.10.0: tenant fairness](#upgrading-to-0100-tenant-fairness)
  - [Upgrading to 0.9.0: from 0.8.x](#upgrading-to-090-from-08x)
  - [Upgrading to 0.9.0: cache keys and invalidation](#upgrading-to-090-cache-keys-and-invalidation)
  - [Upgrading to 0.9.0: settings](#upgrading-to-090-settings)
  - [Upgrading to 0.8.0: workflow definition pinning](#upgrading-to-080-workflow-definition-pinning)
  - [Upgrading to 0.7.0: strict effect typing](#upgrading-to-070-strict-effect-typing)
  - [Upgrading to 0.6.1: D1 guard row retention](#upgrading-to-061-d1-guard-row-retention)
  - [0.6.0: one fencing token](#060-one-fencing-token)
  - [Upgrading to 0.5.0: idempotency scopes](#upgrading-to-050-idempotency-scopes)
  - [Upgrading to 0.4.5: the schema check is per datasource](#upgrading-to-045-the-schema-check-is-per-datasource)
  - [Upgrading to 0.4.5: framework tables you created yourself](#upgrading-to-045-framework-tables-you-created-yourself)
  - [Upgrading to 0.4.5: quarantine and retention columns](#upgrading-to-045-quarantine-and-retention-columns)
  - [Breaking changes in 0.4.0](#breaking-changes-in-040)

## Schema migrations and deployment

### Apply the migrations first

The framework keeps its own tables in your database. They ship as SQL files in the package, one directory per domain:
`@xonava/adapters/migrations/<postgres|mysql|d1>/<domain>/`. Run them before you deploy the new code:

```sh
npx xonava migrate status
npx xonava migrate apply --yes
```

The command applies what is missing and nothing else. By default it applies every domain;
[persistence setup](persistence-setup.md#choose-the-domains-you-need) shows how to apply only the ones you use.

This version ships one new baseline per domain. It takes over a database that holds the complete schema of 0.14 (see
[upgrading to 0.15.0](#upgrading-to-0150-from-014x)). A database older than that goes to 0.14 first, with the 0.14 package and
the 0.14 edition of this guide (it ships inside that package). File names such as `0008_workflow_signal_scope.sql` in the version
notes below are files of those older packages.

### Framework schema commands

What `xonava migrate apply` can and cannot promise:

- **It refuses what it cannot prove.** An older or changed schema, records out of order, a newer schema, or a framework table that no
  record explains: nothing is changed, and the message says what was found. The [CLI reference](../reference/cli.md#framework-schema-commands) lists the refusals.
- **D1 has no session lock.** The migrator takes a lease row (`xonava_schema_apply_lock`, one atomic compare-and-set, renewed before each
  migration, 10 minutes by default). It excludes other `migrate apply` runs, not someone running the files by hand or with wrangler. A
  crashed applier's lease blocks the next run until it expires. Each D1 file runs as one atomic batch, so a failed file changes nothing.
- **MySQL files are not atomic.** Every MySQL statement commits on its own. A run that stops in the middle of a file leaves the
  earlier statements applied; the domain is then recorded as started. Run the command again: it continues that domain.
- **PostgreSQL schema name.** The shipped PostgreSQL files name the schema `framework_test`; the migrator rewrites it to its `schema`
  (default `public`). The migrator does not support tables or columns you renamed in your own copies of the files.
- **Audit after the change.** The migrator runs on its own connection, so the `admin.schema.apply` audit record is written after the
  schema changed. If that write fails, the command exits 1 although the schema changed. Run `xonava migrate status`. The audit table
  must exist by then: select the `audit` domain, or use a sink with its own table.
- `xonava doctor` compares what the project declares in the config module's `project` export; it cannot see features the code uses but the export omits.

### After upgrading past D1 0008

D1 `0008` keeps the old signal table as `framework_workflow_signals_before_0008`, because a published migration never drops a
table. The framework never reads or writes that table: it works on `framework_workflow_signals` only. Remove it yourself once
you have checked the copy:

1. Check that the new table holds every row of the old one. Run the anti-join first; it must return `0`:

   ```sql
   SELECT COUNT(*) AS missing
   FROM framework_workflow_signals_before_0008 AS old
   WHERE NOT EXISTS (
     SELECT 1 FROM framework_workflow_signals AS new
     WHERE new.instance_id = old.instance_id AND new.id = old.id
   );
   ```

   Then compare the counts. The new table can only be larger, because it keeps receiving signals after the upgrade and the
   old table does not change; it must never be smaller:

   ```sql
   SELECT
     (SELECT COUNT(*) FROM framework_workflow_signals_before_0008) AS old_rows,
     (SELECT COUNT(*) FROM framework_workflow_signals) AS new_rows;
   ```

2. Only when `missing` is `0` and `new_rows >= old_rows`, drop the old table. It cannot be undone, so take a D1 backup first
   if you need one:

   ```sql
   DROP TABLE framework_workflow_signals_before_0008;
   ```

Do not drop it if either check fails: the old table then holds the signals the new one lacks.

### Framework schema in drizzle-kit

`@xonava/adapters/drizzle-pg/schema`, `/drizzle-mysql/schema` and `/drizzle-d1/schema` export the framework
tables as Drizzle schema objects, so drizzle-kit can create and diff them (see
[Managing the framework schema with drizzle-kit](../typescript/persistence.md#managing-the-framework-schema-with-drizzle-kit)).
Integration tests check them against the shipped migrations on every database. Limits:

- **The shipped migrations stay the source of truth.** drizzle-kit creates a new database directly in the final shape. Bring an
  existing database up to date with `xonava migrate apply` first, then let drizzle-kit take over.
- **Every database covers every table a store reads or writes** (0.4.5): workflows, workflow signals, jobs, job
  executions, job progress, schedules, idempotency receipts, audit records, outbox events, tag generations,
  inbox and outbox delivery records, lease records, temporal history, sequences and the schema version table
  (on D1 also `idempotency_assertions`, the table of the idempotency commit batch item; D1 job progress is the
  table `job_progress`, fenced on the live claim of `jobs`). The job, schedule, idempotency, audit, outbox and tag generation
  stores take these tables as Drizzle objects, so map them with `getTableColumns(xonavaJobs)` and so on; the
  physical names are the defaults and `createPgFrameworkSchema({ tables })` renames them. A database from 0.14 also has
  tables that nothing uses any more; drizzle-kit would offer to drop them, so read
  [Old tables you can drop](#old-tables-you-can-drop) first.
- **The outbox table of every database has a `created_at` column** that the outbox table retention ages
  (`outbox_events` on PostgreSQL and D1, `outbox` on MySQL since `0012`), so retention targets the shipped table on all three.
- **D1 triggers are not in the Drizzle schema.** Drizzle cannot declare triggers; keep
  `framework_temporal_heads_initial` and `framework_temporal_heads_transition` from `d1/temporal/0001_baseline.sql` and the
  ownership trigger from `d1/idempotency/0001_baseline.sql` in a custom drizzle-kit migration.
- **D1 text primary keys** are declared `NOT NULL` by drizzle-kit; the reference files leave them nullable
  (SQLite's legacy rule). The stores never write a `NULL` key, so both behave the same.

### Rolling deployment order

Migrate, drain the old nodes, then deploy the new code. Receipts that old nodes insert after the
migration receive a `seq` and stay pending, so a later `wait` for the same name consumes them. On D1,
rows written by old nodes have a `NULL` `seq`.

Instances that resumed before the migration have no `resume_signal_id`. They fall back to the latest
receipt by name.

During a rolling deploy, expect these transitional effects:

- **Platform and system keys.** Apply `0005_job_scope_key.sql` before deploying; old code ignores the
  nullable column, so migrating first is safe. Rows written before `0005` was applied, and default-key rows written by
  new workers, have `scope_key = NULL` and decode to `default` / `framework` on every version. A job with a
  non-default key written by a new worker is read by an old worker as the default key, so its
  `executionScope` is wrong there (claims, leases and fencing are unaffected, because they never read the
  key). Old workers also treat all platform (or all system) jobs that share a partition key as one
  partition, which only serializes more than new workers do and never runs two jobs of one key at once.
  Drain old workers before enqueueing non-default keys.

- **Unknown job definitions.** Workers on older code read the "use the definition's `maxAttempts`"
  sentinel as a very large attempt budget for jobs enqueued without `maxAttempts`.
- **Rate-limit windows** restart once after the deploy.
- **List cursors** issued before the deploy are refused once, with HTTP 400 ("restart from the first
  page").

### MySQL session time zone

The framework does not depend on the MySQL session `time_zone`. Every framework time column is `DATETIME(3)` and holds a UTC
instant; the adapter's SQL uses `UTC_TIMESTAMP(3)` (never `CURRENT_TIMESTAMP`, which is evaluated in the session zone), reads the
database clock as UTC epoch milliseconds, and migration `0011` makes the column defaults UTC. Lease expiry, job claims, schedule due
checks, idempotency expiry and retention cutoffs therefore behave the same in a session set to any zone (an integration test runs them
under several non-UTC zones). Predicates on application `TIMESTAMP` columns bind an instant as `FROM_UNIXTIME(<epoch seconds>)`, which the
server renders in the session zone and compares with the column in the same zone, so they are exact in any session zone; `DATETIME` and
`DATE` columns compare against a UTC literal and are not affected. Two things remain your configuration, because they belong to the pool
you own and not to the session: create it with `timezone: "Z"` in `mysql2` (the driver converts JavaScript `Date` values to and from
`DATETIME` text in that zone; with the default `"local"` the process zone must be UTC), and keep your own SQL on `UTC_TIMESTAMP`. Two
limits: the engine's own text form of a `TIMESTAMP` (what a string-mode column hydrates, and so what a cursor value carries) is relative to the session
zone and round-trips only within one zone, and during the repeated hour of a daylight-saving change a named session zone cannot tell
two instants of a `TIMESTAMP` apart in its text form (use a fixed offset or UTC). A time-zone test with a named zone needs the server's
time zone tables loaded.

## Upgrade notes by version

Newest version first. Each note names what fails after the upgrade and the steps to take before it.

### Upgrading to 0.15.0: from 0.14.x

The framework's migrations are now one set per domain. Your data stays where it is.

1. **Finish 0.14 first.** With `@xonava/adapters` 0.14 still installed, run `npx xonava migrate status`. It must say `current`.
   If it does not, run `npx xonava migrate apply --yes` with 0.14.
2. **Install 0.15** and run `npx xonava migrate status`. It says `adoptable`.
3. **Run `npx xonava migrate apply --yes`.** It checks that the tables of 0.14 are there, records their domains, and creates the
   two new [quota](quotas.md) tables. It changes no existing table and no row.
4. Deploy the new code.

If the database is older than the end of 0.14, or its schema was changed, step 3 stops with `SCHEMA_OUTDATED` or names the missing
tables, and changes nothing. Go back to step 1.

What else changed:

| Before | Now |
|---|---|
| `migrations/<database>/0001_framework.sql` … | `migrations/<database>/<domain>/0001_baseline.sql` |
| Migration id `0007_job_partition_head_index` | Migration id `<domain>/<file>`, for example `jobs/0001_baseline` |
| `requiredMigrations: [...]` on the schema check | `domains: [...]` |
| `migrator.apply(io)`, `migrator.status(io)` | `migrator.apply(request?, io?)`, `migrator.status(request?, io?)`; `request` is `{ domains? }` |
| PostgreSQL re-ran every file on tables without records | Refused with `SCHEMA_UNVERSIONED` on every database |
| Scrub tables without the version table | `schemaVersion` is required; use `pgGovernanceScrubTables(schema)`, `mysqlGovernanceScrubTables(schema)` or `d1GovernanceScrubTables(schema)` |

If you run the SQL files with your own tool, do the adoption with the migrator once, then point your tool at the new files.

#### Old tables you can drop

The files of 0.14 and older also created a few tables for the framework's own tests. The framework no longer uses them, and 0.15 no
longer creates them. In an upgraded database they stay as they are, with their rows. `xonava migrate` does not check or
report them. You can keep them. To remove them:

1. Check that your own code does not use the table. The names are common ones, so be careful.
2. Check that it is empty: `SELECT COUNT(*) FROM records;` must return `0`. If it has rows, they came from your code: keep the table.
3. Drop it: `DROP TABLE records;`. This cannot be undone. Never add `CASCADE`.

| Database | Tables that nothing uses |
|---|---|
| PostgreSQL | `records`, `idempotency`, `outbox`, `audit`, `cache_generations`, `leases`, `finalizers`, `ev1_business_effects`, `j1_jobs` |
| MySQL | `records` |
| D1 and libSQL | `framework_records`, `framework_idempotency`, `framework_outbox`, `framework_audit`, `framework_cache_generations`, `framework_leases`, `framework_finalizers`, `framework_ev1_business_effects`, `framework_job_progress`, `framework_j1_jobs`, `framework_workflow_signals_before_0008` |

Only drop the names of **your** database. On MySQL the framework does use `idempotency`, `outbox`, `audit`, `cache_generations` and
`leases`. On D1, drop `framework_job_progress` before `framework_j1_jobs`, and read
[After upgrading past D1 0008](#after-upgrading-past-d1-0008) before you drop the old signal table; it can have rows.

Then change what 0.15.0 breaks:

| Before | Now |
|--------|-----|
| `createFrameworkWriteHandler({ ... })` | `defineMutation({ ... })`, then `createMutationHandler(runtime, mutation)` ([custom endpoints](custom-endpoints.md#a-custom-write)) |
| `validation`, `resolveInput`, `resolveExistingRecord`, `resolveResourceIdentity`, `recoverCommittedResponse`, `definition` | `contract`, `toInput`, `loadExisting`, `resource`, `recover`, `operation` |
| `invalidateTags` and `live.changed` on a custom write | `changes` |
| `getRateLimitStore` on a custom write | `adapterDeps.getRateLimitStore` |
| A route binding under the name of the action | `bindRoute(runtime, mutation)`, or `createApplication` |
| An empty list or relation for a caller whom no policy lets read | 403 |
| A missing idempotency or rate-limit store failed on the first request | Refused at startup |
| Two operations with one action shared an `Idempotency-Key` | The second is refused with 409 |

The keys of the rate limits changed, so running counters start again once.

**If you call the migrators or schema checks from code:**

| Before | Now |
|--------|-----|
| `migrations/<database>/0001_framework.sql` and later files | `migrations/<database>/<domain>/0001_baseline.sql` |
| `requiredMigrations` on a schema check | `domains` |
| `requiredFrameworkMigrations`, `assertAppliedFrameworkMigrations` | Removed. Use the schema check of your database with `domains` |
| `status(io?)`, `apply(io?)` | `status(request?, io?)`, `apply(request?, io?)` |
| `D1_DEFERRED_TABLES`, `applicableD1Statements` | Removed. Every file creates what it uses |
| Your own list of tables for erasure | `pgGovernanceScrubTables(schema)`, `mysqlGovernanceScrubTables(schema)` or `d1GovernanceScrubTables(schema)` |
| `D1AtomicDatabase.batch<T>()` | `batch()`, which returns `D1Result[]` |

**Removed because nothing needed them:** the `debug` option of `CacheService` (it did nothing), `assertEntityQueryLimits`,
`assertOffsetPaginationSettings`, `resolveLiveSettings`, `DEFAULT_MAX_FILTER_VALUE_BYTES`, `DEFAULT_MAX_SORT_KEYS`, and the helper
types that `createFrameworkWriteHandler` exported. `DEFAULT_WEBHOOK_TOLERANCE_SECONDS` is now `DEFAULT_WEBHOOK_TOLERANCE_MS`.

**Settings have one name each.** A time ends in `Ms`, a size ends in `Bytes`, a limit starts with `max`. Rename:

| Where | Before | Now |
|-------|--------|-----|
| `new CacheService()` | `defaultTtlMs` | `ttlMs` |
| custom write | `validation.bodyMaxBytes` | `maxBodyBytes` of `defineMutation()`, at most 64 MiB |
| entity | `queryLimits.maxOffset` | `pagination.maxOffset` |
| `limits` of a live endpoint | `connections`, `connectionsPerPrincipal`, `subscriptionsPerConnection` | `maxConnections`, `maxConnectionsPerPrincipal`, `maxSubscriptionsPerConnection` |
| `limits` of a live endpoint | `inboundBytes`, `inboundMessagesPer10s`, `outboundBytes` | `maxInboundBytes`, `maxInboundMessagesPer10s`, `maxOutboundBytes` |
| `createWebhookReceiver()` and a custom verifier | `toleranceSeconds: 300` | `toleranceMs: 300_000` |
| body of the webhook secret rotation | `overlapSeconds: 3600` | `overlapMs: 3_600_000` |
| `createDrizzleMySqlPersistenceProvider()` | `maxPageSize` | `limits.maxPageSize` |

**More values are checked.** Every setting now has a range, and an unknown name is refused when the application starts. The message
names the allowed range. All names and ranges are in the [settings reference](../reference/settings.md). The new `defaults` of the
runtime set a value once for all entities.

### Upgrading to 0.14.0: from 0.13.x

Apply one migration before deploying; the schema version check lists it. It creates `framework_notifications` and
`framework_notification_preferences` and changes no existing table. Apply it also when you do not use notifications.

| Database   | Notifications             | Notes               |
|------------|---------------------------|---------------------|
| PostgreSQL | `0024_notifications.sql`  | After `0023`        |
| MySQL      | `0026_notifications.sql`  | After `0025`        |
| D1, libSQL | `0025_notifications.sql`  | After `0024`        |

- **Record cache tags.** The tag of a single record no longer depends on the letter case of its id. For ids with upper-case letters
  (a ULID, for example), a write on an old instance does not retire a record cached by a new one, and the other way round. Clear the
  cache once after the rollout, or wait for its entries to expire. Ids in lower case are not affected.
- **Live updates, notifications and libSQL** are opt-in: [live updates](live-updates.md), [notifications](notifications.md),
  [libSQL](libsql.md).

### Upgrading to 0.13.0: from 0.12.x

No migration.

- **Approvals over HTTP on PostgreSQL or MySQL (0.11 and 0.12).** A retry could answer that a change was applied when it was not.
  After the upgrade, look for proposals that are still approved but not applied, and apply them again with a new idempotency key.
- **`auditGuarantee: "durable"`** works with the shipped outbox stores now. The queued `framework.audit.write` message is JSON:
  `occurredAt` is an ISO string.
- **Entity `cache` settings.** An unknown key is refused when the entity is defined. Correct or remove it.
- **Cache failures** in list and detail routes reach your `telemetry` as `cache.operation.failure`. If you alert on that event,
  expect it from these routes too.

### Upgrading to 0.12.0: from 0.11.x

Apply two migrations before deploying; the schema version check lists them.

| Database   | Trace context (first)    | Audit coverage            | Notes                                 |
|------------|--------------------------|---------------------------|---------------------------------------|
| PostgreSQL | `0022_trace_context.sql` | `0023_audit_coverage.sql` | Safe to re-run                        |
| MySQL      | `0024_trace_context.sql` | `0025_audit_coverage.sql` | Apply each exactly once, after `0023` |
| D1         | `0023_trace_context.sql` | `0024_audit_coverage.sql` | Apply each exactly once, after `0022` |

**Trace context** adds the nullable `trace_context` text column to the framework's job and workflow tables, for
[tracing](../spec/telemetry.md#distributed-tracing), and the `jobs_waiting_idx` index that
[queue metrics](../spec/telemetry.md#queue-depth-and-age) read. On PostgreSQL the index build blocks writes to `jobs` while it
runs; on a large table create it beforehand with `CREATE INDEX CONCURRENTLY IF NOT EXISTS`. If you declare these tables yourself
and map no `traceContext` column, nothing breaks: jobs and instances start new traces. Nothing else changes until you configure a
tracing or metrics port. If an exhaustive `switch` of yours covers `SpanKind`, add `server`.

**Audit coverage** creates the `audit_chain_heads` table (PostgreSQL and MySQL) and adds nullable seal columns to the framework
outbox table (`seal`, `seal_kid`; on MySQL also `sealed_provenance`). Both features are opt-in; without them rows and behaviour
are as in 0.11. Before an operation declares `audit.link: "transaction"`, upgrade every process, the chainer included: see
[linking in the transaction](../spec/audit-chain.md#linking-in-the-transaction-012). Before activating sealed outbox rows, run a
sealer on every writer and a verifier on every relay: see [outbox rows](../spec/audit-chain.md#outbox-rows).

**Cache.** Over `SharedGenerationCacheAdapter` or the in-memory adapter, a best-effort `invalidateTag` now throws when the
generation cannot be advanced: see [cache writes](../KNOWN-LIMITATIONS.md#cache-writes-012).

**Bulk routes.** Successful answers carry `x-correlation-id`, and an export download without `part` is a 400, not a 404.

### Upgrading to 0.11.1: from 0.11.0

Nothing to change: no default, migration or API differs.

### Upgrading to 0.11.0: from 0.10.x

Apply five migrations on your database before deploying; the schema version check lists them. The first adds the nullable
`audit_records.reason` column (`audit` on MySQL) for [audit reasons](../spec/audit-chain.md#reason). Earlier rows keep
`NULL` and their seals still verify. A custom audit table needs a mapped `reason` column only if an operation records one.

| Database   | Migration                 | Notes                                |
|------------|---------------------------|--------------------------------------|
| PostgreSQL | `0017_audit_reason.sql`   | Safe to re-run                       |
| MySQL      | `0019_audit_reason.sql`   | Apply exactly once, after `0018`     |
| D1         | `0018_audit_reason.sql`   | Apply exactly once, after `0017`     |

The second creates the two tables of [approvals](approvals.md), which stay empty unless you use the approval service:

| Database   | Migration             | Notes                            |
|------------|-----------------------|----------------------------------|
| PostgreSQL | `0018_approvals.sql`  | Safe to re-run                   |
| MySQL      | `0020_approvals.sql`  | Safe to re-run, after `0019`     |
| D1         | `0019_approvals.sql`  | Safe to re-run, after `0018`     |

Approvals are opt-in: nothing changes for an operation or entity that does not declare `approval`.

The third creates the tables of [machine identity](machine-identity.md), which stay empty unless you use it:
`0019_machine_identity.sql` (PostgreSQL),
`0021_machine_identity.sql` (MySQL, after `0020`) and `0020_machine_identity.sql` (D1, after `0019`).

The fourth creates the two tables of [webhooks](webhooks.md), which also stay empty unless you use them:
`0020_webhooks.sql` (PostgreSQL), `0022_webhooks.sql` (MySQL, after `0021`) and `0021_webhooks.sql` (D1, after `0020`).

The fifth, [data governance](data-governance.md), is safe to re-run and **required** even if you declare nothing: every
framework delete and prune reads the legal-holds table. `0021_data_governance.sql` (PostgreSQL, after `0020`),
`0023_data_governance.sql` (MySQL, after `0022`) and `0022_data_governance.sql` (D1, after `0021`). If you create only some
framework tables with the `*SchemaSql` helpers in a custom schema, create the holds tables there too. On MySQL, a delete
refused by a foreign key is now a `BusinessRuleError`, not a `PersistenceError`.

All but the MySQL and D1 audit reason migrations are safe to re-run. Apply all five whether or not you use the features: the
schema version check lists them.

[Bulk import and export](bulk-import-export.md) is opt-in and needs no migration.

### Upgrading to 0.10.2: from 0.10.1

Nothing to change: no default or migration differs. Audit records written before a field was declared `reveal` stay redacted.

### Upgrading to 0.10.1: from 0.10.0

Nothing to change: no default, migration or API differs. On D1, long `in` lists and includes that failed now work, so a
lowered `includeLimits.keysPerQuery` can be removed.

### Upgrading to 0.10.0: from 0.9.x

0.10.0 is a minor release: two defaults change and six migrations are new. Do the steps in this order.

1. **Apply the migrations before any 0.10 instance starts** (see [Apply the migrations first](#apply-the-migrations-first)): PostgreSQL `0015_audit_chain.sql` and `0016_tenant_fairness.sql`, MySQL `0017` and `0018`, D1 `0016` and `0017`. They are needed even if you use neither feature, because a compiled plan reaches READY only after the schema version check, which lists them.
2. **A refused write is answered before its body is read.** Error order changes, and steps that read the body must declare it. See [refusals before the body](#upgrading-to-0100-refusals-before-the-body).
3. **ABAC lists that name `fields` read only the columns they need.** `list: { abacProjection: "full" }` restores 0.9. See [ABAC list projection](#upgrading-to-0100-abac-list-projection).
4. Everything else (row-level security, field encryption, the audit chain, tenant fairness, overload protection, graceful shutdown, secrets providers and the new CLI commands) is opt-in; see the [changelog](../../CHANGELOG.md).

### Upgrading to 0.10.0: ABAC list projection

Projection pushdown on ABAC list routes is now the default. Responses are byte-identical to 0.9; what changes is the select a database sees and the cache keys.

- **What it does.** A list under an ABAC bundle that names `fields` reads only those columns, the primary key, the version column, the columns the bundle's policies and the requested includes read, and a cursor route's sort fields. A list without `fields` reads every column, as before.
- **When it still reads the full row.** When a policy condition names something that is not a declared column, and when `crud.list.projectResult` is declared without `list.projectResultReads`.
- **What to check.** A `projectResult` hook that declares `projectResultReads` now receives rows that carry only the requested fields, the declared columns and the columns the read needs. Declare every column the hook reads; one it did not declare is missing from its rows.
- **Caches miss once.** The cached page of an ABAC list that names `fields` is keyed by its read set, so every such page is read again after the upgrade. During a rolling deployment the two versions use different keys for these pages and never serve each other's entries.
- **To restore 0.9.** Set `list: { abacProjection: "full" }` on the entity. The keys are then the 0.9 keys.

### Upgrading to 0.10.0: refusals before the body

Write handlers now read the request body after authentication, scope admission, CSRF, route permission and the rate limit
([order](../typescript/http-adapters.md#method-and-body-matrix)). What to check:

- **Error order.** A request that is both unauthenticated (or forbidden, or rate limited) and has a bad body now gets 401,
  403 or 429, not 400 or 415 (nor 413 for a body whose length is not declared). `assertValidCsrf` now runs for requests whose body is invalid, and invalid bodies now count
  against the rate limit.
- **Resolvers and CSRF checks that read the body** must be declared: `readsRequestBody: true` on the request normalization,
  `csrfReadsRequestBody: true` on the adapter dependencies. Without it, consuming the body gives 500. Reading a clone
  still works, bounded by the route's limit, but before the caller is admitted: declare it too. In these steps, do not
  copy the request with `new Request(request)`: that reads past the limit when no `Content-Length` is declared.
- **A declared `Content-Length` above the route's limit** is still refused (413) before session, admission and CSRF.
- **`assertValidCsrf` that returns a promise** is now awaited, so a rejection refuses the write. Before, it was ignored.
- **Express and Fastify** no longer buffer the body before calling your handler. A custom handler that relied on the
  adapter's 413 for chunked bodies now gets it from reading the body. A Fastify app that registers its own parser can keep
  `parseAs: 'buffer'`, but refusals then come after Fastify has read the body.

### Upgrading to 0.10.0: tenant fairness

Nothing changes by default: `fairness` is unset, claims keep their `(priority, run_at, id)` order, and a claim takes only the jobs of its requester's scope. Apply the fairness migration with the others (PostgreSQL 0016, MySQL 0018, D1 0017).

To turn it on for the framework's own dispatcher, set `fairness: { reach: "all-tenants" }` with `requester: { scope: "system" }`. `reach` is required there, because a fair claim takes **every tenant's** jobs, which a plain `system` claim never does. A tenant or platform requester must not set it. See [tenant fairness](../spec/execution.md#tenant-fairness-normative-opt-in).

### Upgrading to 0.9.0: from 0.8.x

0.9.0 is a minor release: five defaults change and six migrations are new. Do the steps in this order.

1. **Apply the migrations before any 0.9 instance starts** (see [Apply the migrations first](#apply-the-migrations-first)): PostgreSQL `0013_indexes_and_retention.sql` and `0014_dispatch_indexes.sql`, MySQL `0015` and `0016`, D1 `0014` and `0015`. A compiled plan reaches READY only after the schema version check, which lists them. They add indexes (and virtual generated columns on MySQL); on a large PostgreSQL table, create the indexes with `CONCURRENTLY` by hand.
2. **Offset list totals are bounded.** `rowCount` stops at `totalCap` (10 000) and `rowCountCapped` is `true` when more rows matched; an offset page deeper than `maxOffset` (10 000) is refused with a `Fix:` that points to cursor pagination. To restore 0.8, set `pagination: { strategy: "offset", total: "exact" }` on the entity (or `pagination: { total: "exact" }` in `CRUD()`) and raise `maxOffset` (or `queryLimits.maxOffset`).
3. **A repository behind a list route needs `countUpTo(filter, limit)`.** The PostgreSQL, MySQL and D1 repositories have it; a test double or custom repository must add it, or the route must use `total: "exact"` without `maxCount`.
4. **Search is prefix by default.** `term%` replaces `%term%`, a search text must be at least `queryLimits.minSearchChars` (2) characters, and an entity may declare at most `queryLimits.maxSearchableColumns` (3) `searchableColumns` or fail at startup. To restore 0.8, set `searchStrategy: { kind: "contains" }` and raise the limits, or move to `searchStrategy: { kind: "fullText", portKey }` with the generated full-text index.
5. **Caches start cold and invalidate finer.** See [cache keys and invalidation](#upgrading-to-090-cache-keys-and-invalidation); `cache: { invalidation: "entity+scope" }` restores the tenant-wide tag.
6. **The authority-gap warning is periodic.** It runs every `authorityGapCheckIntervalMs` (5 minutes); `0` checks on every tick, as in 0.8.
7. Everything else (settings, projection pushdown, the dispatcher `concurrency`, new retention prunes, `appendMany`, `listDue`) is opt-in or keeps today's value; see [settings](#upgrading-to-090-settings) and the [changelog](../../CHANGELOG.md).

### Upgrading to 0.9.0: cache keys and invalidation

- **Caches start cold.** Cache tags and generation-qualified keys change (a list tag and a per-row tag are new), so every cached page misses once after the upgrade. Old generation rows are never read again.
- **A write retires less, where that is provably safe.** A create retires the entity's cached lists; an update or delete retires the lists and the written row's detail, and the tenant-wide `scope` tag is not advanced, but only for an entity whose cached reads provably depend on its own rows alone: no `include` allowlist, no `projectResult` or other function in `crud.list` / `crud.detail`, no full-text search strategy, and an ABAC bundle whose conditions are well formed and name only the entity's columns. Every other entity, and any case the framework cannot tell, keeps the old tenant-wide behaviour with no change on your side. Set `cache: { invalidation: "entity" }` or `"entity+scope"` to override the rule either way.
- **Anything that advances the entity's own cache tag** (`cache.tag`, tenant-encoded) still retires every cached read of that entity.
- **`InMemoryCacheAdapter` namespaces.** Rate-limit buckets and nonces no longer count against `maxEntries`; they have `maxRateLimitEntries` and `maxNonceEntries` (default 10 000 each). Size `maxEntries` for pages alone.
- A custom `CacheAdapter` may add `getTagGenerations(tags)` to answer all generations in one call; without it the cache reads one tag per call.

### Upgrading to 0.9.0: settings

Nothing to change. Every limit the performance audit named as hard-coded is now a setting with the 0.8 value as its default; see the [settings reference](../reference/settings.md) for each name, default and range. A value outside its range fails at startup with a `Fix:` message, so a typo never reaches a request.

### Upgrading to 0.8.0: workflow definition pinning

**What fails now.** Definition pinning is the only behaviour and the `pinning` option of `dispatchWorkflows` is gone. Passing
it at all (`true`, `false` or `undefined`) fails with `WorkflowDefinitionError` ("The dispatchWorkflows pinning option was
removed in 0.8.0 ...") before anything is claimed, the way 0.5.0 refused `retryable-transaction` and 0.6.0 refused
`scope.idempotency`. Each instance runs on the definition version stored with it (`workflow_version`) and on no other; the
dispatcher no longer upcasts a claimed instance to the newest registered version and no longer persists an upcast.
`registry.decode` and `planWorkflowMigration` still upcast, which is how an instance moves forward (`workflows migrate`).

**Who is affected.** A deployment that relied on upcast-on-claim: it registered a new version and let the dispatcher carry
running instances onto it, usually with the old versions no longer registered. After the upgrade such an instance is held
(`deferred`, `workflow.dispatch.version_deferred`) because its stored version is unknown to the workers. Deployments that
already ran with `pinning: true` only have to remove the option.

**No schema change.** The pin is the existing `workflow_version` column: there is no migration to apply on PostgreSQL,
MySQL or D1, and the schema version check is unchanged.

**Instances that already exist.** An existing row is pinned to the `workflow_version` it stores, with no backfill and no
guess: that is the version the 0.7 dispatcher last committed its variables under (the version it was started on, or the
newest registered version at its latest step if it was upcast). Before upgrading, check which versions non-terminal rows
carry:

```sql
SELECT workflow_type, workflow_version, status, count(*) FROM workflows
WHERE status NOT IN ('succeeded','failed','cancelled','compensation_failed') GROUP BY 1, 2, 3;
```

**How to migrate.**

1. Remove `pinning` from every `dispatchWorkflows` call.
2. Register every version that still has running instances in every worker (`createWorkflowRegistry(upcasters)` with all
   versions), and start new instances with `startRegisteredWorkflow({ store, registry }, input)`.
3. Or move the instances forward before upgrading: add `registry` to the workflow ports of the operations config and run
   `xonava workflows migrate <instance-id> --to-version <n> --yes` (or the `workflows.migrate` action). It needs an
   upcaster chain from the stored version, a target that defines the instance's current step, and an authority that
   allows the target version; it is audited like every operator action.
4. A worker that does not know an instance's pinned version hands it back (`deferred`); a rolling deploy therefore
   needs the old version registered in the new workers until the instances on it have finished or been migrated.

### Upgrading to 0.7.0: strict effect typing

**What fails now.** `strictEffectTyping` defaults to on, as `requireMutationPlan` did in 0.5.0. An operation that calls
`addBestEffortEffect(name, fn)` now fails with `UntypedEffectError` (`UNTYPED_EFFECT`, `details.effectName`) when it
registers the effect, so the operation fails before commit and the effect never runs. This applies to mutation,
atomic-batch preparation and post-commit contexts, and nested operations inherit it. Only an explicit `false` opts out.
Framework code (audit, nested operations, the CRUD handlers) already issues typed effects and needs no change.

**How to upgrade.** Either choice keeps the effect's behaviour (it runs once after commit and is discarded when its
attempt is retried or rolled back):

1. Convert each call (recommended):

   ```ts
   // before
   operation.addBestEffortEffect("notify", async () => { await notify(order) })
   // after
   import { commitOnlyEffect } from "@xonava/core/operation"
   await operation.addEffect(commitOnlyEffect({ name: "notify", run: async () => { await notify(order) } }))
   ```

   Use `retrySafeEffect` instead for an idempotent effect that should run inside each attempt. Remember to `await`
   `addEffect`.
2. Or opt out while you migrate: `createOperationContext({ ..., strictEffectTyping: false })`.

### Upgrading to 0.6.1: D1 guard row retention

Every D1 atomic batch that runs a conditional write (a mutation-assertion guard on update and delete) or an idempotency commit writes one
row to `idempotency_assertions`, and no statement deleted one: the table grew with every committed update, delete and idempotent commit.
`0012` adds `created_at_ms` (nullable, epoch milliseconds, no default, so no rows are rewritten), and the batches stamp it. The new
`assertionRetentionPrune` (`@xonava/core/execution`) over `createDrizzleD1AssertionRetention` (`@xonava/adapters/drizzle-d1`) deletes
guard rows older than a window you choose, at most `limit` per call, and it is opt-in: nothing is deleted until you schedule it.

- **Apply `0012` before you run 0.6.1 workers.** The guard insert of 0.6.1 writes `created_at_ms`, and the schema version check with `columns: true`
  compares the column. The statement is not re-runnable on its own (SQLite cannot guard `ADD COLUMN`): apply it once.
- **Rows written before `0012` are NULL.** A NULL `created_at_ms` is treated as expired, so the first run after the upgrade
  drains the backlog in bounded batches.
- **Nothing reads a guard row.** The ownership fence checks `idempotency_receipts`, and a batch checks its own guard within the same statement group,
  so pruning a guard row cannot change the outcome of a batch in flight (an integration test prunes every guard row and overlaps prunes with running
  batches). Choosing the window is still your decision.
- **Not evidence.** Unlike audit records, guard rows carry no business meaning, so there is no default window and no compliance rule attached.

### 0.6.0: one fencing token

- **Breaking for store implementers.** The job, schedule, workflow, inbox, outbox, lease and job-progress ports take a `FencingToken` (`fence`) instead of `workerId` + `claimToken` / `leaseOwner` pairs, and `{ applied: false, reason: "LEASE_LOST" }` became `"fenced-out"`. `StoredJob`, `FencedScheduleClaim`, `WorkflowClaim` and `FencedLease` carry the `fence` the store created. See the changeset `0-6-0-unified-fencing` for the migration.
- **Delivery and lease rows are unchanged, so the fence is derived.** The inbox, outbox and lease stores persist their claim as JSON (`token` / `owner`, `claimToken`); the fence is built from it (`inboxClaimFence`, `outboxClaimFence`, `FencedLease.fence`) rather than stored. Adapters for other databases do the same.
- **Idempotency is not part of this abstraction.** The reservation token and the finalizer claim token bind a request fingerprint and a pending invalidation, not a lease owner, so `IdempotencyPort` and `IdempotencyFinalizationPort` keep their string tokens.
- **Boolean ports cannot say why.** `renewLease`, `renewScheduleLease`, `advanceSchedule`, `releaseSchedule` and the workflow methods return `false` for a refused fence; callers that need to tell fencing from an expired lease or a missing row must read the row.

### Upgrading to 0.5.0: idempotency scopes

0.5.0 removes the `tenant:<len>:<id>` idempotency scope encoding. Every idempotency scope is now rooted in the execution scope id
(`fscope:v1:<base64url canonical JSON>`, see [Idempotency](../spec/events/idempotency.md#scope-encoding)). Stored keys cannot be
re-encoded in SQL (base64url of canonical JSON; D1 has no base64), so the adapters ship a one-time helper and a startup check.

| What | Before 0.5.0 | From 0.5.0 |
| --- | --- | --- |
| Tenant HTTP write scope | `tenant:<len>:<id>:<module>:<action>:principal:...` | `fscope:v1:<b64>:<module>:<action>:principal:...` |
| Tenant idempotency port and batch check | `tenant:<len>:<id>` prefix | exact prefix `fscope:v1:<b64>` then `:` or end |
| Job `idempotency_scope` | `tenant:<tenant id>`, `platform`, `system` | the job's execution scope id (platform and system keys included) |
| Tenant cache tag | `tenant:<len>:<id>:<tag>` | `fscope:v1:<b64>:<tag>` |

0. MySQL only: apply `0013_idempotency_scope_width.sql` (it widens the scope columns; see the table above). The job and outbox
   `idempotency_scope` columns hold a bare scope id: at most 185 characters for a 100-character ASCII tenant id, 454 for 100
   three-byte characters and 585 for 100 four-byte characters (the last would exceed even 512 and fails loudly).
1. Deploy 0.5.0. The runtime stays `SEALED`: a plan with a datasource has a new readiness requirement per datasource,
   `framework-idempotency-scopes:<datasource key>`, which only the adapter's check satisfies (`createPgLegacyIdempotencyScopeCheck`,
   `createMySqlLegacyIdempotencyScopeCheck`, `createD1LegacyIdempotencyScopeCheck`, next to the schema check). It fails while any idempotency
   or job row still has a `tenant:` scope (or a bare `platform` / `system` job scope), with an error that names `migrateLegacyIdempotencyScopes`.
2. During a maintenance window, run `migrateLegacyIdempotencyScopes(client, options?)` from `@xonava/adapters/drizzle-pg`,
   `drizzle-mysql` or `drizzle-d1`. It rewrites the idempotency receipts table (and `additionalIdempotencyTables`) and the jobs table in
   bounded batches (`batchSize`, default 500), keeps the `:rest` suffix, takes the tenant of a job from its `tenant_id` column and
   refuses a job row where the two disagree. It is idempotent and returns `{ rewritten, conflicts, conflictSamples }`.
3. Resolve every conflict it reports, then run it again. A conflict is a legacy row left in place, never deleted: the rewritten
   `(scope, key)` already exists (a request that already ran under the new scope; keep the row you trust and delete the other),
   the scope is not a format 0.4.x wrote, or the rewritten scope does not fit the column.
4. Start the application: the check passes and the runtime becomes `READY`.

Responses stored under the old scope replay again after the migration. Cache entries and tag generations written under the old
`tenant:` tags are not migrated: tenant cache entries simply go cold once, and the old `tag_generations` rows are never read again
(delete them when convenient). Entities now reserve the `fscope:v1:` prefix for explicit cache tags instead of `tenant:`. Without
the migration the new scopes would not see the old rows, so a retried request could run twice: do not skip step 2 by removing the
startup check. `scope LIKE 'tenant:%'` is index-assisted only on MySQL and on PostgreSQL databases using the C collation; elsewhere the
check reads each table once at startup, stopping at the first match.

### Upgrading to 0.4.5: the schema check is per datasource

A plan with several datasources now has one readiness requirement per datasource, `framework-schema-version:<datasource key>`,
and READY needs a passed check for each. Pass `datasourceKey` to the adapter's check:
`createPgFrameworkSchemaCheck(pool, { datasourceKey: "reporting" })`. A check for one datasource never satisfies another, and a failure
names the datasource (`framework schema check failed for datasource reporting: ...`). In 0.4.5 a plan with exactly one datasource
kept working with a check created without `datasourceKey`. That legacy mapping was removed in 0.5.0: a check without `datasourceKey`
(key `framework-schema-version`) satisfies no plan, and `readyAfterStartupChecks` throws `framework readiness requirements missing: framework-schema-version:primary, ...`
until the check is created with `datasourceKey`. Plans with
several datasources that ran one check against one database must now check every database that holds framework tables. A definition
cannot declare any `framework-schema-version` or `framework-schema-version:*` requirement, and neither can `satisfiedReadiness` claim one.

`CRUD()` handlers and the stores have no READY state; give them a schema guard (see [Schema guard](../typescript/persistence.md#schema-guard)).

### Upgrading to 0.4.5: framework tables you created yourself

Before 0.4.5, PostgreSQL and D1 shipped no tables for jobs, job executions, schedules, idempotency receipts, the audit trail,
the outbox and tag generations; you declared them (the documented shapes are the column maps the stores take). `0010` ships
those tables (`jobs`, `job_executions`, `schedules`, `idempotency_receipts`, `audit_records`, `outbox_events`, `tag_generations`,
and on D1 `idempotency_assertions`). What it does to a database that already has some of them:

- **Your tables stay yours.** Every statement is `CREATE ... IF NOT EXISTS`, so a table with one of these names (typically `jobs`,
  `job_executions` and `schedules`, which earlier files named in their comments) is left as it is, with the columns you gave it.
  The Drizzle exports then do not describe it: keep using your own Drizzle table and column map, or move the data to the shipped
  table. Nothing is renamed, dropped or altered.
- **Record `0010` in your own migrations if you manage the tables with drizzle-kit.** Insert `0010_remaining_framework_tables` into
  `xonava_schema_version` once your schema matches it (the table is created by `0010` itself on a database that ran the file). The
  schema version check lists the id among the required migrations, so a database that skipped the file fails the check even
  when all its tables exist.
- **Shapes the stores need.** JSON is text on both databases except the outbox `payload` and `provenance` (PostgreSQL `jsonb`, D1
  text read as JSON); the PostgreSQL idempotency `result` and `pending_invalidations` stay `text` (see
  [persistence setup](persistence-setup.md)); D1 times are epoch milliseconds. If one of your tables differs in a way a
  store depends on (for example a `jsonb` idempotency result), keep it, or fix it with your own migration; the shipped file will not.
- **The PostgreSQL fixture tables named `idempotency`, `outbox`, `audit` and `cache_generations` are untouched.** No store reads them.
  The shipped tables have other names precisely so that a database that applied `0001` needs no rename.
- **PostgreSQL `0010` drops `job_progress_job_id_fkey`.** The key referenced the fixture table `j1_jobs`; with it, a progress write
  for a job of the `jobs` table failed with a foreign key violation. If you replaced the key with your own, re-add it after `0010`.

### Upgrading to 0.4.5: quarantine and retention columns

`0011` (PostgreSQL, D1) and `0012` (MySQL) add the columns the 0.4.5 quarantine and retention changes read and write. Each
change below names the columns it adds.

- **Schedule quarantine.** `schedules.quarantined_at` and `schedules.quarantine_reason` (nullable, no default, so no table is rewritten).
  A claim that meets a schedule row whose scope cannot be decoded (a missing or unknown `scope`, a tenant schedule without
  a tenant, a platform or system schedule that carries one) no longer throws: it marks the row, releases the lease it took,
  returns the rest of the batch and reports the row (see [schedule quarantine](../typescript/events-execution-workflow.md#schedule-quarantine)).
  The MySQL store reads both columns, so apply `0012` before you run 0.4.5 workers. On PostgreSQL and D1 the columns were optional
  in the column map you pass to the schedule store in 0.4.5. Since 0.5.0 they are required, like `failureCount`: a map without
  `quarantinedAt` or `quarantineReason` is a type error and the store throws `ConfigurationError` at construction. Map both
  (the Drizzle schema exports already do) and apply `0011` first.
- **Closed signal receipts.** `workflow_signals.closed_at` and `closed_reason` (nullable). The stores close the pending receipts
  of an instance in the same transaction (D1: atomic batch) as the transition that makes it terminal or cancelled, never consume
  them, and delete settled receipts through `prune` (see [workflow signal retention](../typescript/events-execution-workflow.md#workflow-signal-retention)).
  The stores read both columns on every signal statement, so apply the migration before you run 0.4.5 workers; there is no map to
  keep without them. The pending index is dropped and created again so it excludes closed receipts (PostgreSQL skips this when
  the index already excludes them; D1 and MySQL run it once), which holds a lock on `workflow_signals` while it rebuilds (short for a
  receipt table). The migration does not touch receipts that are pending today for instances that already ended: they stay open
  and are never pruned. Close them once if you want them gone, for example on PostgreSQL
  `UPDATE workflow_signals s SET closed_at = clock_timestamp(), closed_reason = CASE w.status WHEN 'cancelled' THEN 'cancelled' ELSE 'terminal' END FROM workflows w WHERE w.id = s.instance_id AND w.status IN ('succeeded', 'failed', 'cancelled', 'compensation_failed') AND s.consumed_at IS NULL AND s.closed_at IS NULL`
  (MySQL and D1 take the same shape with their own time functions). PostgreSQL also adds the check
  `workflow_signals_closed_chk` (a closed receipt is never consumed); MySQL and D1 leave that to the store.

- **MySQL outbox `created_at`.** `outbox.created_at` is added with the default `(UTC_TIMESTAMP(3))`, so the outbox sink needs no change and
  new rows are stamped by the database. Existing rows are backfilled once with the earlier of their `occurred_at` and now (the event time is a
  lower bound of when the row was written), so a backlog becomes eligible for outbox table retention as soon as its events are published; the prune still
  deletes only rows whose event the delivery store reports published. The statement is not re-runnable (MySQL cannot guard `ADD COLUMN`): apply the file once.
  Map the column as `createdAt` (the Drizzle export `xonavaOutbox` does) and pass the table to `createDrizzleMySqlOutboxTableRetention`.
- **D1 job progress moves to `job_progress`.** The D1 progress store used to write `framework_job_progress` and fence on the
  fixture table `framework_j1_jobs`, which no job store ever writes, so a write for a real job failed unless you mirrored the claim into
  it by hand. It now fences on the live claim of the shipped `jobs` table (the job is `running`, with your worker, claim token,
  attempt and an unexpired lease), reads and writes `job_progress`, and implements `JobProgressRetentionPort`: `prune`
  deletes the rows of jobs that are gone or no longer `pending`, `retrying` or `running`. `0011` creates `job_progress` without a
  foreign key and copies the progress rows whose job exists in `jobs`; SQLite cannot drop the old key and a published migration never
  drops a table, so `framework_j1_jobs` and `framework_job_progress` stay, unused. Pass `jobsTable`, `progressTable`, `jobColumns` or
  `fenceColumns` to the store for tables of your own. `jobProgress` of `createD1FrameworkSchema()` is now `job_progress`; `jobFences`
  and `xonavaJobFences` were removed in 0.5.0.

### Breaking changes in 0.4.0

**What fails now.** `compileFramework` adds the readiness requirement `framework-schema-version` to every plan that
declares a datasource. Such a runtime no longer becomes READY through `ready()` or `ready(new Set([...]))`: it throws
`framework readiness requirements missing: framework-schema-version` and stays `SEALED`. Two more things that worked in
0.3.x now throw a `ConfigurationError`: passing `framework-schema-version` in `satisfiedReadiness` (the key is satisfied
only by a passed check), and a definition that declares a readiness requirement with that key (the compiler owns it).
Plans without a datasource are unchanged.

**How to upgrade.**

1. Apply the schema version migration to each database, after every earlier reference file: PostgreSQL
   `0006_schema_version.sql`, MySQL `0007_schema_version.sql`, D1 `0006_schema_version.sql`. It creates
   `xonava_schema_version` and records the reference migrations shipped so far, so apply it only once the earlier files
   are applied. If drizzle-kit manages your framework tables, insert the rows for the migrations your schema matches
   instead (see [Schema version check](../typescript/persistence.md#schema-version-check)).
2. Replace `runtime.ready(satisfied)` with
   `await runtime.readyAfterStartupChecks({ satisfiedReadiness: satisfied, startupChecks: [createPgFrameworkSchemaCheck(pool)] })`
   (or `createMySqlFrameworkSchemaCheck(pool)` / `createD1FrameworkSchemaCheck(env.DB)`), passing the options you give
   the stores (`schema`, `database`, `table`) when the version table is not in the default place. Remove
   `framework-schema-version` from `satisfiedReadiness` and from your definitions' `readiness`.
3. Start the application. If the check fails, its error names the missing table or migration ids; apply those files
   and start again.

**Schedule failure backoff counts consecutive failures (breaking: new required column, changed delays).** Until
0.3.x the delay after a failed materialization was twice the time since the previous failure, so it depended on how
often workers polled and on how long a schedule sat between failures (two failures twelve hours apart jumped straight
to the 15-minute maximum). From 0.4.0 the n-th failure in a row waits `min(maxDelayMs, initialDelayMs * 2^(n-1))`
(see [schedule failure backoff](../typescript/events-execution-workflow.md#schedule-failure-backoff)), counted in a new
`failure_count` column on the schedules table. Nothing falls back to the old rule when the column is missing: the
PostgreSQL and D1 stores refuse a column map without `failureCount`, and MySQL statements fail on the unknown column.

1. Apply the migration after the schema version migration: PostgreSQL `0007_schedule_failure_count.sql`, MySQL
   `0008_schedule_failure_count.sql`, D1 `0007_schedule_failure_count.sql`. It adds the column and records itself in
   `xonava_schema_version`, which the schema version check now requires. For a schedules table you declared yourself,
   under your own table name, run the equivalent and record the migration id:

   ```sql
   -- PostgreSQL (safe to re-run)
   ALTER TABLE <schema>.<schedules> ADD COLUMN IF NOT EXISTS failure_count integer NOT NULL DEFAULT 0;
   INSERT INTO <schema>.xonava_schema_version (migration_id) VALUES ('0007_schedule_failure_count') ON CONFLICT (migration_id) DO NOTHING;
   -- MySQL (apply the ALTER once)
   ALTER TABLE <schedules> ADD COLUMN failure_count INT NOT NULL DEFAULT 0;
   INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('0008_schedule_failure_count');
   -- D1 / SQLite (apply the ALTER once)
   ALTER TABLE <schedules> ADD COLUMN failure_count INTEGER NOT NULL DEFAULT 0;
   INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('0007_schedule_failure_count', CAST(unixepoch('subsec')*1000 AS INTEGER));
   ```

2. On MySQL the framework Drizzle schema (`@xonava/adapters/drizzle-mysql/schema`) now declares `failure_count` on
   `schedules`. On PostgreSQL and D1, where the schedules table is yours, add
   `failureCount: integer("failure_count").notNull().default(0)` to the Drizzle table you pass as `schedulesTable`; the
   column map built from it (for example with `getTableColumns`) then carries the `failureCount` entry. A hand-written
   column map needs the entry too.
3. A custom `ScheduleStore` must return `consecutiveFailures` on every claim and follow the increment and reset rules
   in the [execution specification](../spec/execution.md).
4. Deploy. Migrating first is safe: 0.3.x workers ignore the column. While old and new workers run side by side,
   failures and successes recorded by old workers do not touch the counter, so a new worker may size a delay from a
   count that misses them; drain the old workers to end this. Every row starts at 0, so a schedule that is failing
   during the upgrade restarts at `initialDelayMs`.
