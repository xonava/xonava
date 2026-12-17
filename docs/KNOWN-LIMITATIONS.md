# Known limitations

> **Experimental.** Xonava is in its `0.x` series. Public APIs, persistence schemas,
> and wire formats may change in any minor release before `1.0.0`. Read this page before adopting the release or planning an upgrade. Behaviour changes
> are listed in the [changelog](../CHANGELOG.md).

This page lists what the framework does not do, where its database adapters differ on purpose, and
what a deployment must do before it runs this release.

## Certification scope

Release evidence comes from local multi-backend runs against PostgreSQL, MySQL, and D1 (Miniflare
SQLite). It does not certify:

- production topology;
- custom adapters;
- external advisories that were not assessed offline.

### Built-in certificate sets

The built-in PostgreSQL, MySQL and D1 certificate sets are emitted from the release check's proven evidence
([built-in certificates](spec/certification.md#built-in-certificates)). Read them with these limits:

- **What the evidence exercises.** The conformance suites call the adapter's public API (built, from `dist/`) against a
  database migrated with the shipped migrations; the table in [certification](spec/certification.md#built-in-certificates)
  lists, per guarantee, the API and the adversarial case. The audit, outbox, idempotency and tag generation tables (and, on D1, the
  assertion table with its ownership-fence trigger) come from the shipped migrations on every database; only the business
  tables are created by the suite. A deployment whose own tables diverge from the shipped shapes is outside the evidence.
- **Temporal, sequence, delivery, job, schedule and workflow checks, and MySQL's `lease.fenced`, are not certified.** The old
  suites listed them without exercising the adapter. They have store-level differential suites, not certification evidence.
- **Topology is single-instance.** Each set states one primary (PostgreSQL, MySQL) or one D1 database; replicas, read
  replicas, multi-region D1 and sharding are not covered. Changing topology is outside the certificate.
- **D1 evidence is from the local Miniflare emulator**, not a deployed D1 database.
- **Only the release check emits sets.** `npm run test:certificate:<pg|mysql|d1>` proves the emit-and-verify path for one
  adapter from one local run; it is not a release and produces no release summary.
- **The build id covers the adapter and its migrations, not `@xonava/core`.** The set's `frameworkVersion` and
  `frameworkSourceRevision` bind the framework build.
- **Suite versions are fixed at 1**, so a certification does not yet record a change of suite logic beyond the source
  digest of the suite file.

A green unit or interface suite is not evidence of provider behaviour. See the
[release checks guide](guides/release-checks.md).

## Deployment requirements

### Apply the migrations first

The reference schema ships in the package as `@xonava/adapters/migrations/<postgres|mysql|d1>/` (files in
`node_modules/@xonava/adapters/migrations/`), copies of the fixture migrations (MySQL `0001` without the fixture's `DROP TABLE` resets) under
`packages/testing/fixtures/<database>/migrations/` (`npm run verify:fixtures` enforces this). The table, schema and
column names in them are fixture defaults that the store factories let you change; rename them in the files you apply, or
port the migrations to your own schema. Apply them before you deploy the new adapters. Apply the files in order; the
adapters README lists which files are safe to re-run (the published MySQL `0001` omits the fixture's table resets and is safe to re-run).

| Database   | Migration                              | Required                                                                                      |
|------------|----------------------------------------|-----------------------------------------------------------------------------------------------|
| PostgreSQL | `0002_workflow_signal_buffering.sql`   | Yes                                                                                           |
| PostgreSQL | `0003_job_partition_head_index.sql`    | Yes; without it each job claim candidate rescans the jobs table                                |
| PostgreSQL | `0004_lease_records.sql`               | Only if you use `createPgLeaseStore` / `PgAtomicLeaseBackend`                                  |
| PostgreSQL | `0005_job_scope_key.sql`               | Only for jobs and schedules with a non-default `platformKey` / `systemKey`; map the column as `scopeKey` |
| MySQL      | `0002_workflow_signal_buffering.sql`   | Yes                                                                                           |
| MySQL      | `0003_schedule_next_run_nullable.sql`  | Yes; without it a schedule with no future occurrence cannot retire                             |
| MySQL      | `0004_job_partition_head_index.sql`    | Yes; without it each job claim candidate rescans the jobs table                                |
| MySQL      | `0005_job_scope_key.sql`               | Yes; the job and schedule stores read and write `scope_key`                                    |
| MySQL      | `0006_byte_exact_identifiers.sql`      | Yes; without it keys differing by case or trailing space collide and non-ASCII sequence/temporal scopes fail; also widens `cache_generations.scope` to `VARCHAR(256)` so cache tags of up to 256 bytes fit |
| D1         | `0002_workflow_signal_buffering.sql`   | Yes                                                                                           |
| D1         | `0003_job_partition_head_index.sql`    | Yes; without it each job claim candidate rescans the jobs table                                |
| D1         | `0004_lease_records.sql`               | Only if you use `createD1LeaseStore` / `D1AtomicLeaseBackend`                                  |
| D1         | `0005_job_scope_key.sql`               | Only for jobs and schedules with a non-default `platformKey` / `systemKey`; map the column as `scopeKey` |
| PostgreSQL | `0006_schema_version.sql`              | Yes; a compiled plan with a datasource reaches READY only after the schema version check, which reads this table; apply it after `0001` to `0005` |
| MySQL      | `0007_schema_version.sql`              | Yes; a compiled plan with a datasource reaches READY only after the schema version check, which reads this table; apply it after `0001` to `0006` |
| D1         | `0006_schema_version.sql`              | Yes; a compiled plan with a datasource reaches READY only after the schema version check, which reads this table; apply it after `0001` to `0005` |
| PostgreSQL | `0007_schedule_failure_count.sql`      | Yes (0.4.0); map the column as `failureCount`, or the schedule store refuses to start; apply it after `0006` |
| MySQL      | `0008_schedule_failure_count.sql`      | Yes (0.4.0); the schedule store reads and writes `failure_count`; apply it after `0007`              |
| D1         | `0007_schedule_failure_count.sql`      | Yes (0.4.0); map the column as `failureCount`, or the schedule store refuses to start; apply it after `0006` |
| PostgreSQL | `0008_workflow_signal_scope.sql`       | Yes (0.4.3); signal ids become unique per instance; the store's insert targets `(instance_id, id)`, so it fails without the new key; apply it after `0007` |
| MySQL      | `0009_workflow_signal_scope.sql`       | Yes (0.4.3); signal ids become unique per instance (the store works on the old key but keeps dropping a reused id until it is applied); apply it after `0008` |
| D1         | `0008_workflow_signal_scope.sql`       | Yes (0.4.3); signal ids become unique per instance (the store works on the old key but keeps dropping a reused id until it is applied); apply it after `0007` |
| PostgreSQL | `0009_durable_execution_authority.sql` | Yes (0.4.3); adds a nullable `authority` text column to `jobs`, `schedules` and `workflows`; map it as `authority` in the job and schedule column maps. Without it a job or workflow cannot be enqueued with authority (the store throws), and rows without authority fail closed; apply it after `0008` |
| MySQL      | `0010_durable_execution_authority.sql` | Yes (0.4.3); adds a nullable `authority` MEDIUMTEXT column to `jobs`, `schedules` and `workflows`; apply it after `0009` |
| D1         | `0009_durable_execution_authority.sql` | Yes (0.4.3); adds a nullable `authority` TEXT column to `framework_workflows`, `jobs` and `schedules`; map it as `authority` in the job and schedule tables; apply it after `0008` |
| PostgreSQL | `0010_remaining_framework_tables.sql`  | Yes (0.4.5; the schema version check lists it); creates `jobs`, `job_executions`, `schedules`, `idempotency_receipts`, `audit_records`, `outbox_events` and `tag_generations` (with every column the earlier files add), and drops the fixture key from `job_progress` to `j1_jobs`; `IF NOT EXISTS`, so tables you created yourself are left as they are; apply it after `0009` (see [Upgrading to 0.4.5](#upgrading-to-045-framework-tables-you-created-yourself)) |
| D1         | `0010_remaining_framework_tables.sql`  | Yes (0.4.5; the schema version check lists it); creates `jobs`, `job_executions`, `schedules`, `idempotency_receipts`, `idempotency_assertions` (with its ownership-fence trigger), `audit_records`, `outbox_events` and `tag_generations`; `IF NOT EXISTS`, so tables you created yourself are left as they are; apply it after `0009` (see [Upgrading to 0.4.5](#upgrading-to-045-framework-tables-you-created-yourself)) |
| MySQL      | `0011_utc_timestamp_defaults.sql`      | Yes (0.5.0); changes six `DATETIME(3)` column defaults from `CURRENT_TIMESTAMP(3)` to `(UTC_TIMESTAMP(3))` so a row inserted without an explicit time gets UTC in any session zone. Metadata only (no rebuild). Needs MySQL 8.0.13 or later (expression defaults); apply it after `0010` |
| PostgreSQL | `0011_quarantine_and_retention.sql`    | Yes (0.4.5; the schema version check lists it); adds `quarantined_at` and `quarantine_reason` to `schedules` (map them as `quarantinedAt` and `quarantineReason`; the schedule store requires both in its column map since 0.5.0), and `closed_at` and `closed_reason` to `workflow_signals` with the pending index that excludes closed receipts (the workflow store reads them); apply it after `0010` |
| D1         | `0011_quarantine_and_retention.sql`    | Yes (0.4.5; the schema version check lists it); adds `quarantined_at` and `quarantine_reason` to `schedules` (map them as `quarantinedAt` and `quarantineReason`; the schedule store requires both in its column map since 0.5.0), and `closed_at_ms` and `closed_reason` to `framework_workflow_signals` with the pending index that excludes closed receipts (the workflow store reads them), and creates `job_progress`, the table the D1 job progress store uses (copying the progress rows of jobs that exist in `jobs`); apply it after `0010` |
| D1         | `0012_assertion_retention.sql`         | Yes (0.6.1; the schema version check lists it); adds `created_at_ms` to `idempotency_assertions` (map it as `createdAtMs`; the Drizzle export does), which the batches now stamp and the guard retention prune reads; apply it after `0011` (see [Upgrading to 0.6.1](#upgrading-to-061-d1-guard-row-retention)) |
| MySQL      | `0012_quarantine_and_retention.sql`    | Yes (0.4.5; the schema version check lists it); adds `quarantined_at` and `quarantine_reason` to `schedules`, which the schedule store reads, and `closed_at` and `closed_reason` to `workflow_signals` with the key that excludes closed receipts (the workflow store reads them; the key swap rebuilds that index), and `created_at` to `outbox` (`DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3))`, backfilled from `occurred_at`; needs MySQL 8.0.13 or later); apply it once, after `0011` |
| MySQL      | `0013_idempotency_scope_width.sql`     | Yes (0.5.0; the schema version check lists it); widens `idempotency.scope`, `jobs.idempotency_scope` and `outbox.idempotency_scope` from `VARCHAR(255)` to `VARCHAR(512)` (a tenant HTTP write scope holds the tenant's scope id twice). Rebuilds the `(scope, key)` keys in place (plan the window on large tables); `(512 + 255) x 4 = 3068` bytes stays within InnoDB's 3072-byte key limit. Apply it after `0012`, before 0.5.0 workers write |
| PostgreSQL | `0012_workflow_children.sql`           | Yes (0.8.0, opt-in; the schema version check lists it); adds `parent_id`, `child_key`, `depth`, `settle_pending_at` and `root_id` to `workflows` with a unique key on (`parent_id`, `child_key`) and an index on `settle_pending_at` (the workflow store reads and writes them on every commit); apply it after `0011` |
| MySQL      | `0014_workflow_children.sql`           | Yes (0.8.0, opt-in; the schema version check lists it); adds `parent_id`, `child_key`, `depth`, `settle_pending_at`, `root_id`, `tree_size` and `has_children` (set when an instance starts its first child; the cancel cascade skips the gap-locking scan by `parent_id` for instances that never had one) to `workflows` with a unique key and an index (instant column adds on MySQL 8.0.12 or later); apply it once, after `0013` |
| D1         | `0013_workflow_children.sql`           | Yes (0.8.0, opt-in; the schema version check lists it); adds `parent_id`, `child_key`, `depth`, `settle_pending_at_ms` and `root_id` to `framework_workflows` with a unique index and two indexes; apply it once, after `0012` |

The workflow migration is not optional. `commit()` writes `resume_signal_id` on every workflow
transition, so an un-migrated workflow table breaks every workflow commit, not only signal delivery.

### Framework schema commands

`xonava migrate apply` applies only the framework's shipped migrations; the limits of what it can promise:

- **D1 has no session lock.** The migrator takes a lease row (`xonava_schema_apply_lock`, one atomic compare-and-set, renewed before each migration, 10 minutes by default). It excludes other `migrate apply` runs, not someone running the files by hand or with wrangler. A crashed applier's lease blocks the next run until it expires. Each D1 file runs as one atomic batch, so a failed file changes nothing.
- **MySQL files are not atomic.** DDL commits implicitly, so a file that fails midway leaves its earlier statements applied and the file unrecorded. The migrator stops and names the migration; inspect the database before running it again, because MySQL files are not safe to re-run. `migrate apply` refuses a MySQL or D1 database with framework tables but no version records (`SCHEMA_UNVERSIONED`) rather than guess what ran.
- **PostgreSQL fixture schema name.** The shipped PostgreSQL files name the schema `framework_test`; the migrator rewrites it to its `schema` (default `public`). Table or column renames you made in your own copies are not supported by the migrator.
- **Audit after the change.** The migrator runs on its own connection, so the `admin.schema.apply` audit record is written after the schema changed. If that write fails, the command exits 1 although the schema changed. Run `xonava migrate status`. The first apply on an empty database is audited normally (the framework audit table exists once apply ran); only a custom audit sink table that the framework migrations do not create can fail there.
- **D1 fresh databases.** D1 `0003`, `0005`, `0007` and `0009` alter or index `jobs` and `schedules`, which `0010` creates (with every column those files add). The migrator skips exactly those statements while the table does not exist, using a reviewed list in code (`D1_DEFERRED_TABLES`: migration id, table, columns, the later migration that creates it, and the reason). A test holds each entry to the shipped files: the later migration must create the table with those columns. Nothing else is skipped: any other statement on a missing table, including one in a future migration, fails the apply and is reported by migration id. The rule never matches an error message. Applying the raw D1 files by hand to an empty database in order fails on those statements; SQLite has no `ALTER ... IF EXISTS`, and a published migration is not rewritten. PostgreSQL files are guarded and MySQL `0001` creates the tables first, so neither has the problem; the fresh-database integration scenarios run on all three.
- `xonava doctor` compares what the project declares in the config module's `project` export; it cannot see features the code uses but the export omits.

### Migration operations

- **Apply each statement exactly once.** MySQL `0002` is not idempotent after a partial failure, and
  the D1 files must be applied exactly once.
- **PostgreSQL `0002` is safe to re-run**, but it holds an exclusive lock on `workflow_signals`
  during its backfill and unique-index build.
- **MySQL `0002` rebuilds tables** through `MODIFY` statements. Plan a maintenance window.
- **Workflow signal scope (PostgreSQL `0008`, MySQL `0009`, D1 `0008`)** swaps the primary key of `workflow_signals`
  for a composite primary key `(instance_id, id)` and adds a plain index on `id`. Existing rows need no change (the old key made
  every id unique, so every pair is unique). PostgreSQL swaps `workflow_signals_pkey` in one statement and is safe
  to re-run; it builds the index under an exclusive lock. MySQL rebuilds the table in one `ALTER`; apply it once. D1
  (SQLite) cannot drop a primary key, so the file renames the old table to `framework_workflow_signals_before_0008`,
  creates the new table and copies the rows into it (a published migration never drops a table); apply it once, and
  `DROP TABLE framework_workflow_signals_before_0008` yourself when you have checked the copy. The old PostgreSQL key is named `workflow_signals_pkey`; a
  renamed table needs its own constraint name in the file.
- **Create PostgreSQL indexes with `CREATE INDEX CONCURRENTLY`** in production. It cannot run inside a
  transaction or a `DO` block.
- **MySQL `0006` rebuilds every framework table** (`MODIFY` of identifier columns to `utf8mb4_0900_bin`, plus a new
  primary key on `sequences` and `temporal_*`). Plan a maintenance window; each table is locked for writes while it
  rebuilds. The `MODIFY` statements are safe to re-apply; the `sequences` / `temporal_*` statements add `scope_hash`
  and must run once. Comparison becomes stricter (case-sensitive, no padding), so existing rows cannot start to
  violate a unique key and the migration cannot fail on a duplicate; the pre-check is therefore informational. The
  old collation already merged `K`/`k` and `'a'`/`'a '` into one row, so no duplicate exists to find, but those
  merged rows are now distinct identities. To see where callers relied on the merge, look for spellings that
  differ only by case or padding, for example ``SELECT `scope`, `key` FROM idempotency WHERE `key` <> TRIM(`key`)
  OR `scope` <> TRIM(`scope`)`` (padded identifiers) and ``SELECT LOWER(`key`), COUNT(*) FROM idempotency GROUP BY
  LOWER(`scope`), LOWER(`key`) HAVING COUNT(DISTINCT `key`) > 1`` (the second returns rows only on a database that
  was already case-sensitive). Clients must send each identity in one spelling, as before.
- **MySQL `0003` is safe to re-apply.** PostgreSQL and D1 already allow a `NULL` `next_run_at`.
- **The workflow migration backfills existing receipts** as consumed at their delivery time, in
  delivery order. Otherwise old receipts would become pending and wake future waits.
- **`0005_job_scope_key.sql` adds a nullable `scope_key` column** to `jobs` and `schedules`. It holds the
  `platformKey` / `systemKey` of platform and system rows, `NULL` for tenant rows and for the framework
  defaults (`default`, `framework`). Add a `scopeKey` entry to the job and schedule column maps on PostgreSQL
  and D1. Without the column, the PostgreSQL and D1 stores still work for default-key jobs and refuse to
  enqueue a non-default key with a `ConfigurationError` (they never store it under the default). MySQL
  `0005` also rebuilds `jobs` to redefine the generated `active_partition_tenant` column
  (`COALESCE(tenant_id, scope_key, '')`), so plan a maintenance window; apply it once.
- **`failure_count` (0.4.0)** is added with a constant default, so no table is rewritten: PostgreSQL 11 and later
  store the default in the catalog and MySQL 8.0.12 and later add the column `INSTANT`. Every existing row gets 0.
  Each file also records itself in `xonava_schema_version`. PostgreSQL `0007` is safe to re-run; the column change of
  MySQL `0008` and D1 `0007` must be applied once (their version-row insert is safe to repeat).
- **Remaining framework tables (PostgreSQL and D1 `0010`, 0.4.5)** only create tables and indexes with `IF NOT EXISTS` and record
  themselves: they are safe to re-run and touch no existing table, except that PostgreSQL `0010` drops the constraint
  `job_progress_job_id_fkey` (the fixture key from `job_progress` to the fixture table `j1_jobs`, which made a progress
  row of any real job fail with a foreign key violation; `DROP CONSTRAINT IF EXISTS` is safe to re-run). On a database that
  already ran `0003`, `0005`, `0007` and `0009` against your own `jobs` and `schedules` tables, the files do nothing to them. D1
  `0010` is the only file that creates `jobs` and `schedules`, so on a new database the statements of `0003`, `0005`, `0007` and `0009`
  that target those tables still fail with "no such table" (skip them, as before): `0010` creates the tables with
  those columns already in place.
- **The job partition-head index** covers `(partition_key, scope, tenant_id, status)`. It is partial on
  `partition_key IS NOT NULL` on PostgreSQL and D1.
- **The schema version migrations** (PostgreSQL and D1 `0006`, MySQL `0007`) create `xonava_schema_version`
  and insert one row per reference migration shipped so far, including themselves. They are safe to re-run
  (`IF NOT EXISTS`, and recorded rows are kept). Apply them only after every earlier file: the rows claim that
  those files were applied. Later reference migrations insert their own row.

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
[Managing the framework schema with drizzle-kit](typescript/persistence.md#managing-the-framework-schema-with-drizzle-kit)).
Integration tests check them against the shipped migrations on every database. Limits:

- **The reference migrations stay the source of truth.** drizzle-kit creates a new database directly in the
  final shape. It does not reproduce data steps or dangerous rebuilds: the workflow signal backfill (`0002` on
  every database), the MySQL `0002` and `0006` table rebuilds (`MODIFY`, the `scope_hash` primary keys), and the
  MySQL `0005` generated column change. Bring an existing database up to date with the reference migrations,
  then let drizzle-kit take over; never let drizzle-kit generate those changes for a populated database.
- **Every database covers every table a store reads or writes** (0.4.5): workflows, workflow signals, jobs, job
  executions, job progress, schedules, idempotency receipts, audit records, outbox events, tag generations,
  inbox and outbox delivery records, lease records, temporal history, sequences and the schema version table
  (on D1 also `idempotency_assertions`, the table of the idempotency commit batch item; D1 job progress is the
  table `job_progress`, fenced on the live claim of `jobs`). The job, schedule, idempotency, audit, outbox and tag generation
  stores take these tables as Drizzle objects, so map them with `getTableColumns(xonavaJobs)` and so on; the
  physical names are the defaults and `createPgFrameworkSchema({ tables })` renames them. The reference files'
  fixture-only tables (`records`, the fixture `idempotency`, `outbox`, `audit`, `cache_generations`, `leases`,
  `finalizers`, `ev1_business_effects`, `j1_jobs` on PostgreSQL) are left out; the framework tables of the same
  purpose have other names on PostgreSQL and D1 (`idempotency_receipts`, `audit_records`, `outbox_events`,
  `tag_generations`), so the two sets never collide. MySQL covers every table except the sample `records`.
- **The outbox table of every database has a `created_at` column** that the outbox table retention ages
  (`outbox_events` on PostgreSQL and D1, `outbox` on MySQL since `0012`), so retention targets the shipped table on all three.
- **D1 triggers are not in the Drizzle schema.** Drizzle cannot declare triggers; keep
  `framework_temporal_heads_initial` and `framework_temporal_heads_transition` from D1 `0001` in a custom
  drizzle-kit migration.
- **D1 text primary keys** are declared `NOT NULL` by drizzle-kit; the reference files leave them nullable
  (SQLite's legacy rule). The stores never write a `NULL` key, so both behave the same.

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

### Upgrading to 0.5.0: idempotency scopes

0.5.0 removes the `tenant:<len>:<id>` idempotency scope encoding. Every idempotency scope is now rooted in the execution scope id
(`fscope:v1:<base64url canonical JSON>`, see [Idempotency](spec/events/idempotency.md#scope-encoding)). Stored keys cannot be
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

`CRUD()` handlers and the stores have no READY state; give them a schema guard (see [Schema guard](typescript/persistence.md#schema-guard)).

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
  [persistence setup](guides/persistence-setup.md)); D1 times are epoch milliseconds. If one of your tables differs in a way a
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
  returns the rest of the batch and reports the row (see [schedule quarantine](typescript/events-execution-workflow.md#schedule-quarantine)).
  The MySQL store reads both columns, so apply `0012` before you run 0.4.5 workers. On PostgreSQL and D1 the columns were optional
  in the column map you pass to the schedule store in 0.4.5. Since 0.5.0 they are required, like `failureCount`: a map without
  `quarantinedAt` or `quarantineReason` is a type error and the store throws `ConfigurationError` at construction. Map both
  (the Drizzle schema exports already do) and apply `0011` first.
- **Closed signal receipts.** `workflow_signals.closed_at` and `closed_reason` (nullable). The stores close the pending receipts
  of an instance in the same transaction (D1: atomic batch) as the transition that makes it terminal or cancelled, never consume
  them, and delete settled receipts through `prune` (see [workflow signal retention](typescript/events-execution-workflow.md#workflow-signal-retention)).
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
   instead (see [Schema version check](typescript/persistence.md#schema-version-check)).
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
(see [schedule failure backoff](typescript/events-execution-workflow.md#schedule-failure-backoff)), counted in a new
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
   in the [execution specification](spec/execution.md).
4. Deploy. Migrating first is safe: 0.3.x workers ignore the column. While old and new workers run side by side,
   failures and successes recorded by old workers do not touch the counter, so a new worker may size a delay from a
   count that misses them; drain the old workers to end this. Every row starts at 0, so a schedule that is failing
   during the upgrade restarts at `initialDelayMs`.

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

### Workflow signal identifiers are per instance

A signal is identified by its instance and its identifier. Delivering the same identifier to another instance, or in
another tenant, stores a separate receipt, and delivering it twice to one instance returns `duplicate: true` and
stores nothing (PostgreSQL `0008`, MySQL `0009`, D1 `0008`). Before 0.4.3 an identifier was unique across all
instances and tenants, so reusing one on another instance silently dropped the signal; reusing identifiers across
instances therefore starts delivering after the upgrade. Pass `dedupe: "global"` to `deliverSignal` to keep the old
rule for one delivery: an identifier already stored for any instance is a duplicate. The option is checked per
delivery, so it only sees receipts that exist: a default delivery of the same identifier to another instance stays
accepted. The global check is a lookup in the same transaction (an advisory lock on PostgreSQL, a named lock on MySQL,
and a conditional insert in D1's atomic batch) and costs one extra index probe on `workflow_signals.id`.

## Accepted differences between databases

These differences are intentional. The differential suites accept exactly these behaviours.

- **D1 claim read-back.** D1 reads a claimed job back in a separate statement after the claim `UPDATE`.
  A `cancel` that lands between the two can leave the claim result without a job it reserved (no
  attempt was counted for it). The job ends `cancelled` either way. `start` has no such gap: it reads the
  started job back in the same `UPDATE ... RETURNING`.
- **Transactions on D1.** D1 has no interactive transactions. Commit-outcome classification is proven
  on PostgreSQL and MySQL only.
- **MySQL transaction timeouts.** Timeouts use a session `max_execution_time` and
  `innodb_lock_wait_timeout`, plus a `KILL QUERY` watchdog at the deadline. The watchdog needs the same
  MySQL user or `CONNECTION_ADMIN`, and a pooled client. A single-connection client gets session limits
  only, with `transactionTimeouts: false`. `COMMIT` itself is not bounded by the timeout.
- **Execution history.** `executionHistory` accepts `"required"` or `"best_effort"`. MySQL defaults to
  `"required"`. Set the option explicitly when comparing deployments.
- **PostgreSQL text.** PostgreSQL `text` cannot hold U+0000. The job store replaces each U+0000 in
  failure text with U+FFFD instead of failing the write. MySQL and D1 do not need this replacement.
- **PostgreSQL cursors.** String-mode cursor values of `infinity` and `-infinity` compare as text.
- **Column types in authorization.** `datetime` policy literals are compared as canonical UTC instants.
  A `datetime` column must hydrate as a `Date`, or as that exact canonical string. A column that stores
  datetimes as text in another format compares as text, so a date-time equality policy does not match
  it. `date` literals stay `YYYY-MM-DD` and match both string and `Date` hydration.

## Operations and transactions

- **The invariant manifest excludes imperative effects.** `compileInvariantManifest` reports only the effects a definition
  declares (`outbox.required`, `afterCommit` hooks, declared guarantees). Durable effects, outbox records, jobs and events
  staged inside `execute()` are not in it, and optimistic concurrency is recorded as enforced per write call, not per
  operation. See [invariant manifest](typescript/operations.md#invariant-manifest).
- **MySQL sequence first allocation can deadlock.** Concurrent first allocations of one `sequences` key
  can deadlock (InnoDB error 1213) when the transaction holding the key rolls back. The database aborts one
  caller, which sees a `RetryablePersistenceError` with `classification: "deadlock"`. Declare
  `atomicity: { kind: "standard", mode: "required", retry: { maxAttempts: 5, on: ["deadlock"] } }` on the operation so the
  framework replays the whole attempt (see
  [whole-operation retry](spec/operations.md#whole-operation-retry-normative)); without it callers must retry the
  whole transaction themselves. Committed numbers stay gapless and unique; a rolled-back allocation restores the
  counter.
- **Effect typing is strict by default since 0.7.0.** `strictEffectTyping` is on unless you set `strictEffectTyping: false`, so
  the untyped `addBestEffortEffect` is refused with `UntypedEffectError`; only effects issued by `retrySafeEffect` and
  `commitOnlyEffect` register ([spec](spec/operations.md#effect-typing-retry-safe-and-commit-only-normative); see
  [Upgrading to 0.7.0](#upgrading-to-070-strict-effect-typing)). Core types the effects it issues, not the side effects of user code: an external call made directly inside
  `execute` is not an effect and runs once per attempt under whole-operation retry, so issue it as a `commit-only` effect
  (or make it idempotent and issue it as `retry-safe`). A `retry-safe` effect is trusted to be idempotent: core runs it once
  per attempt and cannot check that.
- **Savepoints are opt-in and PostgreSQL and MySQL only.** Without `savepoints: true` an operation is one unit: a failed
  nested operation aborts the whole root transaction even when the parent catches the error (the `abort-parent`
  invariant in [operations](spec/operations.md#nested-atomicity-abort-parent-normative)). With it, `operation.savepoint`
  drops one step's work ([spec](spec/operations.md#savepoints-normative)). D1 and any atomic-batch operation are
  refused before any I/O. Limits: two savepoints on one transaction at the same time are refused, not serialized;
  retry-safe effects registered in a step are held until the outermost step succeeds, so they run later than outside a
  step; effects that act outside the database (a call made directly in user code) are not undone by a rollback; on MySQL
  a rollback to a savepoint does not undo changes to non-transactional tables or DDL, and a deadlock destroys the whole
  transaction, so a failed rollback is fatal and the operation is retried (when it declares `retry`) rather than
  continued; savepoints use one level of `maxNestingDepth`.
- **Driver errors.** Drizzle adapters report any non-framework error that escapes a transaction as
  a framework error with driver detail removed (`PersistenceError` when the failure is not recognised).
  Persistence errors carry a stable `classification` (`deadlock`, `serialization_failure`, `lock_timeout`,
  `unique_violation`, `unknown`), derived from engine codes along the cause chain; it never carries
  driver text, and anything unrecognised is `unknown`. Recognised failures keep their existing error
  type (a deadlock is a `RetryablePersistenceError`, a unique violation a `ConflictError`, a PostgreSQL
  lock timeout a `TimeoutError`), so read `classification` on those as well. Business code should throw
  framework errors (for example `BusinessRuleError`) so its own failures reach the caller.
- **D1 primary-key violations.** A D1 primary-key violation is not mapped to `ConflictError`; it surfaces as a
  `PersistenceError` whose `classification` is `unique_violation`, while a unique-index violation is a
  `ConflictError` with the same classification.
- **Telemetry redaction is broad by design.** The `token` pattern also matches keys such as `maxTokens`.
- **Deadlines.** Database-enforced deadlines are available only where the adapter reports the
  `transactionTimeouts` capability.

### Deadlines and in-flight cancellation

Every I/O port accepts an `io` (`signal`, `deadline`) and an expired deadline or aborted signal fails before the
I/O starts, for every call core makes (the guard does not depend on the adapter). What happens to a call that is
already running differs by driver, and no adapter promises full in-flight cancellation in 0.6:

| Adapter | Before the I/O | Deadline in flight | `io.signal` in flight |
|---|---|---|---|
| PostgreSQL (`pg`, Drizzle) | Yes, including `runInTransaction` | Yes, inside a transaction: `SET LOCAL statement_timeout` from `timeoutMs` or the remaining `io.deadline` | No. node-postgres cannot cancel a running statement through Drizzle; an abort is honoured at the transaction's next repository call |
| MySQL (`mysql2`, Drizzle) | Yes, including `runInTransaction` | Yes, inside a transaction on a pooled client: session `max_execution_time` and lock wait limits plus the `KILL QUERY` watchdog (`io.deadline` joins `timeoutMs`). A single-connection client checks `io` before the transaction only | Yes, inside a transaction on a pooled client: the same `KILL QUERY` fires when `io.signal` aborts, the transaction rolls back and the caller sees the cancellation. Outside a transaction, no |
| D1 | Yes | No. The D1 binding takes no signal or timeout, and a submitted batch runs to completion | No |
| KV cache adapter, R2 object store | Yes | No. The Workers bindings take no signal | No |
| In-memory cache, rate-limit store and object store | Yes | Not applicable: the work is synchronous | Not applicable |

A deadline is therefore checked before the I/O and not during it wherever the table says No. In every case a
transaction that has outlived its deadline or signal is never committed by core, and a multi-call operation stops at
its next call. `COMMIT` is not interrupted. `CacheService` does not take an `io` yet (its single-flight resolvers are
shared between callers); the `CacheAdapter` port does. `SecretProvider`, `HealthPort` and `ObjectStore` keep their own
existing `signal` and numeric `deadline` options. The atomic-batch execution methods take `io` like every other port: PostgreSQL and MySQL run them in a transaction and inherit its deadline handling, and D1 checks before its batch.

### Tracing

- **Context stops at the outbox.** The W3C context travels with outbox records and envelopes (`traceContext`). Jobs, workflows, schedules and HTTP requests do not carry one in 0.6: a job or workflow span starts a new trace (or continues the active OpenTelemetry context) rather than the enqueuing operation's.
- **Atomic-batch operations** (D1 and the batch fallback) have an operation span and the operation span's context on their durable outbox records, but no transaction, authorize or per-record append span.
- **The transactional outbox table is yours.** Persist `record.traceContext` through your `mapRecord` (a nullable text or JSON column) and restore it when you rebuild the record; without it the relay's envelope starts a new trace. The delivery record stores need no change.
- **Handlers are not run inside the span.** The bridge does not make a framework span the active OpenTelemetry context, so spans created by a handler's own instrumentation (for example a database client) are siblings, not children, unless you pass the context yourself.
- **No metrics, no span links.** A consumer span is a child of the producer's append span; fan-out and batching links are not modelled.

### OpenFeature

- **Scalar flags only.** Xonava facts are boolean, string or finite number. An OpenFeature object flag cannot be bridged in either direction (`resolveObjectEvaluation` is `TYPE_MISMATCH`; `createOpenFeatureFlagProvider` declares only the three scalar types).
- **Flags are declared up front.** OpenFeature needs the value type and a default per evaluation, and a Xonava provider is asked by key alone, so `createOpenFeatureFlagProvider` serves only the flags listed in `flags`. There is no discovery of a vendor's flags.
- **The vendor call is not cancelled.** A deadline (default 2000 ms) fails the evaluation with `TimeoutError`, but the OpenFeature client call keeps running to completion in the background. `FeatureFlagContext` carries no `AbortSignal` or deadline of its own.
- **No caching or change events.** Every evaluation calls the vendor; the bridge does not cache, subscribe to OpenFeature provider events or invalidate facts. `ttlMs` only stamps `expiresAt` so a caller that caches knows when to re-evaluate. OpenFeature's `track()` API is not bridged.
- **Only core's context mapping reaches the vendor.** Evaluation context is the flat mapping in `docs/spec/feature-flags.md`; OpenFeature client, transaction and invocation contexts are merged by the SDK before the provider sees them, and the Xonava-side provider refuses any value that is not a scalar (a `Date` or object in the API context makes the evaluation `INVALID_CONTEXT`).
- **The flat context is trusted server input.** `createXonavaOpenFeatureProvider` rebuilds the scope from `xonava.scope.id`; an OpenFeature caller that can set that key chooses the scope. Build the context from the operation (`featureFlagContextFromOperation`), never from request input. Feature facts are not authorization.
- **Telemetry.** The hook and the bridge both emit `feature_flag.evaluated`; registering the hook on a client that is already bridged with the same telemetry port reports each evaluation twice. Logging goes through the telemetry port only.
- **Tested against `@openfeature/server-sdk` 1.23.** The peer range is `^1.23.0`; the web SDK is not supported.

## Authorization

- **Strict mutation authority and atomic-batch.** Strict mutation authority is the default from 0.5.0
  (`requireMutationPlan: false` on `createOperationContext` is the opt-out). Opaque atomic-batch commands
  cannot be constrained by a mutation plan, so from 0.6.0 an opaque atomic-batch mutation is always refused
  under strict mode with a `ConfigurationError` that names `commands: "semantic"`; `unconstrainedCommands`
  was removed, and a definition that still declares it is refused. With `requireMutationPlan: false` an
  opaque batch still runs, and any plan is still rejected for it.
- **Public reads are list and detail only, and strictly opt-in.** An entity can serve an anonymous list or detail
  through `publicRead` (see [public reads](spec/public-reads.md)). What remains refused: create, update and delete on
  a public route; a public route for a system-scoped entity or one whose policy needs a capability key, a role, a
  user attribute or a validity window; a public route without `resolveClientIp`, a rate limit for the route or with
  a `fail-open` rate limit; `fullText` search and the `transformQuery`/`projectResult` hooks on a public read; fixed
  scope resolution (a public route resolves its scope from its compiled resolver only); an include whose target
  entity does not itself declare a public read. Cursor pagination is not wired through `CRUD()`. Public
  list and detail accept a read-consistency class only when the entity declares `readConsistency` for the route.
- **Semantic atomic batches.** `commands: "semantic"` (0.6) is translated by the PostgreSQL, MySQL and D1
  adapters, and the built-in CRUD handlers' atomic-batch fallback (D1) uses it with the unrestricted plan, so
  D1 CRUD now enforces writable fields like every other provider. An update's `values` cannot set the primary
  key or the version column, `undefined` values are refused, a CRUD update with no values is refused with 400 (a semantic update with no values is invalid, even on a
  versioned entity), and command `values` and conditions are copied once when the batch is prepared (a
  `Date` or byte array inside them is copied, not frozen). D1 caveats: every update or delete adds a guard
  statement, so a batch holds about half as many of them as `maxBatchItems` (100) suggests and is refused
  by the limit check before it runs; the guard row (`__mutation__` in the assertion table) of a committed
  update or delete is kept until you schedule `assertionRetentionPrune` (0.6.1; see [upgrading to 0.6.1](#upgrading-to-061-d1-guard-row-retention)); update and delete need
  `mutationAssertionTable` (inserts do not); D1's JSON transport carries neither integers beyond 2^53 nor
  byte arrays. MySQL counts a matched row, so an update that changes nothing is still a match. PostgreSQL
  and MySQL offer the capability outside a transaction only, and their audit, outbox, idempotency and
  cache-generation commands need the matching table or store in the provider arguments.
- **Read allowlists in the lowest tier.** A lowest-tier allow with a read map narrows the readable
  fields even when a higher tier decides the row, because read maps are allowlists.
- **Soft deletes.** If an ABAC policy condition references a soft-delete field, plan-constrained soft
  deletes are refused, because the update would leave the policy's scope.
- **Date fields on write.** ABAC `date` fields are strict by default from 0.5.0: only a real `YYYY-MM-DD`
  string is accepted, and every `Date` (even at UTC midnight: a driver serializes a `Date` in the process's
  local time zone, so storage could write a different day than the one authorized), number or other type is
  rejected with a `ValidationError` before the write is authorized. JSON request bodies cannot produce `Date`
  values, so this affects only server-side hooks that wrote `Date`s; write those `date` values as
  `YYYY-MM-DD` strings. A field can opt out with `strictDate: false` in its ABAC catalog entry
  (`{ key: "dueOn", type: "date", operators: [...], strictDate: false }`), which accepts a `Date` as an
  instant. A `Date` that is not UTC midnight is then evaluated as that instant, and if the database casts it
  to a calendar date, a date-equality deny can be bypassed. Opt out only where that gap is acceptable.
- **Trusted scopes.** Trusted ABAC and structural scopes are exempt from the caller's query budget by
  identity brand. A cloned scope loses the brand and is charged to the caller, which fails closed.
- **Push-down recheck fails loudly.** A plan-constrained `findMany` and `findOneWhere` re-evaluate every
  returned row with the core evaluator. A row the database returned that fails the recheck throws a
  detail-free `PersistenceError` (database and oracle disagree) rather than being dropped, and an adapter that
  does not return the widened predicate fields throws a `ConfigurationError`. `countUpTo` cannot be rechecked
  and relies on the `predicate.pushdownEquivalence` guarantee, which every built-in adapter proves against its
  database (a custom adapter must prove it, or production startup of an operation with data access refuses it).
  A number compared with a PostgreSQL `numeric` or MySQL `DECIMAL` column of more than 15 digits of
  precision (or an unconstrained PostgreSQL `numeric`) is refused with a `ConfigurationError`; see
  [predicates](spec/persistence/predicates.md#per-dialect-behaviour-the-differential-proves).
- **Predicate oracle precision.** Instants are compared at millisecond precision: an RFC 3339 literal with a
  non-zero sub-millisecond digit is UNKNOWN in the evaluator and a validation error in policies. A bigint
  compares exactly only with bigints and safe-magnitude numbers; larger numbers, infinities and NaN are UNKNOWN.
  A database that orders `NaN` or compares in microseconds is caught by the recheck, not accepted.
- **RFC 3339 parsing.** The parser rejects lowercase `t` and `z` and the leap second `:60`. An unknown
  operator evaluates to `FALSE`; validated inputs never reach it.

## Deprecations

None at present.

## Entities, queries, and idempotency

- **Durable codec fields** are encoded on every write and decoded on every read by the persistence mapping (see
  [spec/serialization-and-formats.md](spec/serialization-and-formats.md#durable-codecs-in-persistence)). What remains
  outside that:
  - Raw datasource access (`InfrastructureRawDataAccessCapability`, SQL you write) sees and writes the stored
    (encoded) form; no codec runs there.
  - A codec's `preserves` declaration is an attestation by the codec's author. It is checked for shape and
    consistency, never by running the codec, so a codec that declares `order: true` and does not preserve order
    produces wrong results rather than an error.
  - A predicate literal, a cursor value, a semantic atomic-batch command value, an ABAC policy literal and an
    audit or outbox image carry the encoded form, not the domain value. Repositories take and return the domain form.
  - A relation `localKey`, a primary key, tenant, version, soft-delete and entity-scope field cannot be a codec field.
  - `searchableColumns` never accepts a codec field; `contains`, `startsWith`, `endsWith`, `isEmpty`, `isNotEmpty`,
    `isTrue`, `isFalse`, `includesAny` and `includesAll` are refused on one. `eq`, `neq` and `in` need
    `preserves.equality`; `gt`, `gte`, `lt`, `lte` and `between`, and sorts and cursor pagination, need `preserves.order`.
  - A provider that does not declare `capabilities.durableCodecs` is refused (`ConfigurationError`) for an entity
    with codec fields. The three Drizzle providers declare it.
  - A codec field in OpenAPI needs the codec's `encodedSchema`; without it document generation fails. The
    `scalar: custom` descriptor path stays unsupported.
- **Route contracts describe what you declare, not what the handler does.** A custom operation or hand-written endpoint
  (`defineRouteContract`) is documented and typed from its declaration; nothing infers it from handler code. The
  behaviour check (`operations` in `assertOpenApiMatchesHandlers`) holds a handler to the contract only through the
  requests you supply, and reports declared statuses it did not provoke. Contract schemas are a small subset: scalar
  path and query parameters (no arrays), one JSON object body, one JSON success body (200, 201 or 202; no 204, no
  streaming or non-JSON media), no `oneOf`, per-status error bodies other than the standard envelope, response headers
  beyond the request ids, or cookies. The client does not re-validate success bodies. A contract's 403 documents the
  framework's `FORBIDDEN` and `CAPABILITY_REQUIRED` for every authenticated route, and an application error with a
  custom code is a 400 (`PublicBusinessError`) unless the handler answers another status itself. Examples are checked
  against the schema at generation, not against a running handler.
- **List totals are opt-in.** Offset pagination returns `rowCount` only when the plan sets `includeTotal: true`;
  cursor pages never carry a total (use `pageInfo.hasNextPage` and `pageInfo.hasPreviousPage`). Repositories may
  offer `countUpTo(filter, limit)`, and the HTTP list handler uses it to check `queryLimits.maxCount` with a
  bounded probe before the page query. Offset responses keep `rowCount`; cursor responses omit it. A plan-constrained
  repository passes the real total through and omits it when its re-check drops a row.
- **List cursors** do not expire unless the list handler sets the opt-in `cursorTtlMs`.
- **Idempotency scopes have one encoding.** Since 0.5.0 every idempotency scope (HTTP writes, tenant-scoped port checks,
  atomic-batch commits, the job stores) starts with the execution scope id, `fscope:v1:...`; the `tenant:N:` form is no
  longer recognised and rows in it are migrated once (see [Upgrading to 0.5.0: idempotency scopes](#upgrading-to-050-idempotency-scopes)).
  A tenant HTTP write scope holds the tenant's scope id twice, so it can be much longer than the old `tenant:` form. On MySQL
  the scope columns are `VARCHAR(512)` since migration `0013` (see below); a scope longer than 512 characters fails the write
  with a data-too-long error and is never truncated. A scope id is `10 + 4/3 x (31 + bytes of the tenant id)` characters, so a
  UUID tenant is 100 and the HTTP write scope is `2 x 100 + module + action + 2 x (actor kind + 36) + about 30`, about 330
  characters with a UUID actor and subject; that fits. Roughly 512 characters is reached with a 36-character tenant id and
  module, action and actor/subject ids totalling more than about 250 characters, or with tenant ids of more than about 100
  four-byte characters. PostgreSQL and D1 columns are unbounded `text`.
- **Job idempotency lookups by requester address the default keys.** `JobStore.getByIdempotencyKey` looks in the requester's own
  scope id. A tenant requester finds its tenant's jobs; a platform or system requester carries no scope key, so it finds jobs
  under the framework default key (`default` / `framework`) only. Enqueueing is unaffected: the unique
  `(idempotency_scope, idempotency_key)` index still returns the existing job for a repeated enqueue under any key.
- **Read consistency classes** ([spec](spec/query.md#read-consistency-classes)). `transaction` is declared in code only: over HTTP it
  is refused with 400, because a single list or detail read runs outside an operation transaction. `bounded-stale` is requested
  over HTTP only on a route that allows it, and a read that declares a class is never served from the response cache. A repository proves `strong` only until its
  provider is given a `readSource`; opting in with `primaryReadSource()` also proves `session`, `eventual` and `bounded-stale`
  (lag zero), and a transaction-scoped repository serves every class from the transaction. D1 has one source and no
  interactive transaction: `d1ReadSource()` proves everything but `transaction`, which is always refused. `session` is
  proven only by a primary (there is no session token). The lag ports are measurements, not guarantees: PostgreSQL reports
  time since the last replayed transaction, so an idle replica reads as lagging (never as caught up when it is not);
  MySQL reports `Seconds_Behind_Source` at one-second granularity and reports unknown for a server that is not replicating
  or whose replication threads are stopped. A promoted read inside a transaction whose source is not among the read
  model's sources is refused, not read from a replica. Replica routing is not part of the certificate sets (see
  [Certification scope](#certification-scope)).
- **Outbox table retention.** Outbox table rows are deleted only once the delivery store reports
  their event published, so keep that retention shorter than the delivery-record retention.

- **Includes** (see [relations](spec/relations.md)): the root and each include lookup are separate reads, so they
  share no snapshot; a concurrent write can show a parent without a child that just appeared. Under a declared read consistency they do read from the same source as the root (a replica or the primary), but still not from one snapshot. Include lookups are not
  counted by the target's own rate limits, only by the include budget. Included rows bypass the read cache. Targets
  with `projectResult` hooks cannot be included. Index the target's `targetKey` (with the tenant column first for a
  tenant-scoped entity); the framework does not create indexes. A request with `include` to a route that has no
  allowlist is 400, where earlier versions ignored the parameter. The typed client infers included relations only from
  a definition whose relation types TypeScript can infer or that carries them as explicit type arguments; a definition
  declared with explicit row type arguments alone needs the override type argument on the read (see
  [typed relations](spec/relations.md#typed-relations)).

## Jobs and schedules

- **Reservation versus start.** A claim only reserves a job; the attempt counts when the dispatcher calls `start`
  (see [reservation and start](spec/execution.md#reservation-and-start-normative)). A claimed job that waits behind a slow
  earlier job in the same batch, or whose worker dies before `start`, loses its lease without spending an attempt, and
  is claimable again with its attempts unchanged. The lease of a reservation is still bounded: the dispatcher renews it
  right before `start`, so a job that waits longer than one lease duration is reported as `lease_lost` and re-claimed
  rather than run late. Every `JobStore` implements `start`: the dispatcher refuses a store without it, and a claimed job that is not a reservation (`reserved: true`) is never run: it is reported as a `store_contract_violation` error and its lease is left to lapse.
- **Terminal job history.** Every terminal transition writes one execution-history row, including the dead-lettering of
  an exhausted expired lease inside `claimDue`. The row is atomic with the state change only for a store configured
  with `executionHistory: "required"` (the MySQL default; `store.capabilities.atomicTerminalHistory` is `true`). With
  `"best_effort"` (the PostgreSQL and D1 default) the row is written after the change and a failure to write it is
  reported as `historyError`, not rolled back; check `capabilities.atomicTerminalHistory` before relying on it. A claim
  dead-letters at most 100 exhausted leases per call, one at a time; the rest wait for the next claim.
- **Job checkpoints and U+0000.** A job checkpoint whose strings or keys contain U+0000 is refused with a
  `ConfigurationError` on every database, because PostgreSQL `jsonb` cannot store it. Unlike failure text, a
  checkpoint is not replaced, so the resumed state is never silently altered. Checkpoints that MySQL or D1 stored
  with U+0000 still read back, so their jobs resume; only new writes are refused.
- **Unknown job definitions** are held for at most `unknownDefinitionMaxDeferralMs` (24 hours by default)
  from their first deferral, then dead-lettered.
- **Rows written before 0.4.3 have no execution authority, and are never run until you backfill them or re-enqueue them.** Jobs, workflow
  instances and schedules carry a `DurableExecutionAuthority` (see
  [durable execution authority](spec/execution.md#durable-execution-authority-normative)). Rows that predate the `authority`
  column have `NULL`. The dispatchers never claim them: the job and workflow `claimDue` filter on a non-null authority, so your
  existing queue and in-flight workflows stay pending, untouched, rather than being dead-lettered or failed. There is no opt-in
  (the 0.4 `legacyAuthority` option was removed in 0.5.0). The dispatcher logs a warning with the number of waiting rows on every
  dispatch. To see them yourself:
  `SELECT count(*) FROM jobs WHERE authority IS NULL AND status IN ('pending','retrying')` (and the same on the workflows table
  for non-terminal statuses), or call `countWithoutAuthority()` on the stores. **Before upgrading to 0.5.0, drain them** by
  backfilling the column from a trusted source (the text `encodeDurableExecutionAuthority` produces, issued for the row's own
  scope and version) or by re-enqueuing the work from a trusted operation. A job store whose column map has no `authority`
  column cannot claim at all (a `ConfigurationError` names the migration). A row that somehow reaches a worker without authority
  fails closed with `AUTHORITY_MISSING` (dead-lettered or failed, and reported in the dispatch result), and a corrupt authority
  column is `AUTHORITY_INVALID` (terminal), not missing.
- **Idempotent re-enqueue keeps the first authority.** An enqueue that returns an existing job for the same idempotency key
  returns that job with its original authority; the authority is not part of the job fingerprint.
- **A schedule is created, never edited.** `createScheduleFromOperation` creates a schedule from a trusted operation and
  `disableScheduleFromOperation` stops one; there is no enable and no update, because the stored authority belongs to the
  principal that created the schedule (see [schedule creation](spec/execution.md#schedule-creation-normative)).
  Replace a schedule by disabling it and creating a new id. Schedules written by hand (the host writing the `authority`
  column with `encodeScheduleAuthority`) keep working; a schedule without authority materializes jobs without authority,
  which fail closed. A schedule store implements `ScheduleWriteStore` only in the PostgreSQL, MySQL and D1 adapters; the
  first occurrence is found with the default `Intl` time zone adapter, whatever `tzAdapter` the dispatcher uses afterwards.
- **Replay authority is recorded, not enforced at run time.** `InboxReplayRequest.authority` (causation `replay`, for the
  record's scope, provenance equal to `requestedBy`) is validated and stored on the replayed record. The inbox consumer is
  your handler, so the framework does not derive its run context from it; read it from the record.

## Workflows

- **Buffered signals** are kept pending and consumed, at most once and oldest first, by the next `wait`
  for that name. Consumption is atomic with that `wait`'s commit.
- **Definition pinning is always on (0.8.0).** A claimed instance runs on the version stored with it and is never
  upcast by the dispatcher; the `pinning` option was removed and is refused. See
  [Upgrading to 0.8.0: workflow definition pinning](#upgrading-to-080-workflow-definition-pinning).
- **A held instance is held, not failed.** An instance whose pinned version no worker registers is
  handed back without consuming an attempt, once per lease, and reported as `workflow.dispatch.version_deferred`
  each time. It stays that way until a worker registers the version or an operator runs
  `workflows migrate`; alert on the telemetry event, because nothing else changes.
- **A migration moves forward only, and only between runs.** `compensating` and terminal instances are refused (a
  compensating instance finishes on the version whose steps it compensates), a downgrade is refused, and an instance a
  worker holds (a live lease) is refused and has to be retried. An instance whose authority is `"exact"` for another
  version cannot be migrated: the authority is never widened or replaced; start a new instance or issue the workflow
  with `definitionVersionRule: "at-least"`.
- **A migration needs an upcaster for every version step**, including an identity upcaster when only the code changed,
  and the target must define the instance's current step and a `compensate` handler for each step on its stack.
- **`workflows list` does not filter by version.** Read `workflowVersion` of the rows (`--json`) to find the instances
  still pinned to an old version.
- **Atomic-batch ports (D1) check the lease when the migration is planned**; a worker that claims the instance after
  that moves the revision, which the batch pins, so the migration is planned again and not applied.

## Cache and rate limiting

- **KV generation pairs.** Generation pairs that concurrent invalidations have diverged stay diverged,
  fenced and bounded, until the next advance.
- **Rate-limit memory.** The in-memory rate-limit store is bounded. At capacity it fails closed rather
  than evicting buckets.

- **Tagged entries go cold after an upgrade.** Tagged cache entries are stored under a per-key nonce, which
  changed the stored key format. Entries written before the upgrade are not read (no reader for the old
  format, by design: a cache), so tagged values are recomputed once, and instances on different versions
  do not share tagged entries during a rolling deployment.

## Tooling

- **npm 10 crash on the Vitest peer.** npm 10.9 can crash with `Cannot read properties of null (reading 'edgesOut')` while it resolves the `vitest` 4 peer of `@xonava/testing`. `--legacy-peer-deps` avoids the crash, but it also skips the peer, so install `vitest` explicitly.

## HTTP adapters

- **`reportError` is request-scoped to an adapter.** The reporter is read from the adapter that received the request. A CRUD or write handler called directly (not through the Hono, Fetch, Next.js, Express or Fastify adapter) answers its own errors without reporting them. Errors that a reporter itself throws or rejects with are dropped, not logged.

## Idempotency policy

- **A derived operation cannot read the existing record to build its input.** The derived key is computed before the reservation, so a write handler configured with `resolveExistingRecord` is refused with a `ConfigurationError` when `idempotency` is `derived`; declare `required` for updates and deletes that need the current row.
- **A transport-optional key no longer exists.** A mutation is `required`, `derived` or `forbidden`. A client that sent the key only sometimes must now always send it (`required`), or never (`derived`, `forbidden`; a supplied header is refused with 400).

## 0.6.0: one fencing token

- **Breaking for store implementers.** The job, schedule, workflow, inbox, outbox, lease and job-progress ports take a `FencingToken` (`fence`) instead of `workerId` + `claimToken` / `leaseOwner` pairs, and `{ applied: false, reason: "LEASE_LOST" }` became `"fenced-out"`. `StoredJob`, `FencedScheduleClaim`, `WorkflowClaim` and `FencedLease` carry the `fence` the store created. See the changeset `0-6-0-unified-fencing` for the migration.
- **Delivery and lease rows are unchanged, so the fence is derived.** The inbox, outbox and lease stores persist their claim as JSON (`token` / `owner`, `claimToken`); the fence is built from it (`inboxClaimFence`, `outboxClaimFence`, `FencedLease.fence`) rather than stored. Adapters for other databases do the same.
- **Idempotency is not part of this abstraction.** The reservation token and the finalizer claim token bind a request fingerprint and a pending invalidation, not a lease owner, so `IdempotencyPort` and `IdempotencyFinalizationPort` keep their string tokens.
- **Boolean ports cannot say why.** `renewLease`, `renewScheduleLease`, `advanceSchedule`, `releaseSchedule` and the workflow methods return `false` for a refused fence; callers that need to tell fencing from an expired lease or a missing row must read the row.

## Operations CLI

The `xonava` CLI and `@xonava/core/admin` ([reference](reference/cli.md), [spec](spec/admin.md)) have these limits:

- **On D1 four actions are still refused.** D1 has no interactive transactions, so the job retry and cancel, workflow retry and outbox retry and prune actions run as one atomic D1 batch with their audit record (`atomicBatchAdminPorts`, `createD1JobAdminBatch`, `createD1WorkflowAdminBatch`, `createD1OutboxAdminBatch`). `workflows.cancel` (it also closes a variable set of pending signal receipts, and a concurrent signal insert does not touch the instance row, so a race cannot be guarded) and the three prunes whose prunability depends on another table's row (`jobs.prune-progress`, `workflows.prune-signals`, `outbox.prune-table`) are refused with a configuration error (exit 6) before anything is touched. A D1 prune is one bounded batch of at most 49 rows (100 statements, two per delete plus the audit record); run it again for more. The application's authorization plan must list `D1_ADMIN_WRITABLE_FIELDS` as writable.
- **A prune is one batch per transaction**, each with its own audit record (at most `--limit` rows, at most `--max-batches` batches); a failure or Ctrl-C stops it at a batch boundary and the batches already done stay deleted and audited. On D1 a prune is one atomic batch of at most 49 rows (`--max-batches` has no effect); run it again while `moreRemaining` is true.
- **Denied actions are not audited**, consistent with the core pipeline: it authorizes before the transaction and audits only operations that ran.
- **Job retry** applies to `failed` and `dead_letter` jobs only, and resets the attempt count. A job that is `running`, `pending` or `retrying` is never touched.
- **Workflow retry** reopens compensation of a `compensation_failed` instance only. A `failed` workflow (its steps exhausted) cannot be restarted; start a new instance.
- **Outbox retry** requeues a `dead_lettered` delivery only. There is no outbox cancel: a pending delivery is published or dead-lettered by the delivery runner.
- **Listing order** is by id (jobs newest first, workflow instances and outbox deliveries ascending), not by creation time of the work; a row inserted behind the cursor while paging is not shown in that listing.
- **Cancelling a job with a live lease** requires `--force` and fences the worker out; work the worker already did is not undone.
- The CLI is not a daemon and keeps no state: scripts must read the exit code (and `--json`) of each command.

## Child workflows (0.8.0, opt-in)

- **Results reach the parent on the next dispatcher tick**, not in the child's own commit (delivery through the parent's signal wait keeps lock order parent before child). Latency is one tick plus the claim of the parent. Delivery scans the children that still carry the delivery mark (index `settle_pending_at`), oldest first and at most 50 per tick, so a very large number of ended-but-undelivered children is worked off over several ticks and the scan costs about the number of live and undelivered children.
- **Each result is delivered once per receipt.** A crash between the delivery and clearing the mark repeats the delivery; that is a duplicate receipt and wakes the parent once. The duplicate check is by receipt, so if the receipt itself was pruned (signal retention, at least 24 hours after it settled) before the mark was cleared, a repeat would store a fresh receipt for a parent that has already moved on; the receipt is then pending for a wait on that child's signal name, which nothing waits on again.
- **No foreign key from `parent_id` to `workflows(id)`.** The framework never deletes an instance, and an operator who deletes rows by hand can orphan children: a child whose parent row is gone is run and settled like any other and its result delivery stores nothing.
- **Limits.** `maxDepth` bounds the chain, `maxChildrenPerParent` the direct children of one parent and `maxTreeSize` (default 256, ceiling 10000) all descendants of one root, each counting ended children too, so a tree never exceeds `maxTreeSize`; choose it for the worst case you accept. A commit that starts children takes the root's row lock before the parent's, so heavy fan-out under one root serializes on that root. Cancelling a tree is capped at 64 levels per commit on PostgreSQL and MySQL, which the maximum depth stays far below.
- **A parent cannot complete with a child that has not ended** (`CHILD_LIVE_AT_COMPLETION`): the step fails and its failing commit cancels the live children. Wait for every child you start before returning `complete`.
- **Child and parent definitions are resolved by type and version when the parent's step runs**; a child definition that is not registered in that process fails the parent's step (the child is not inserted). Definition pinning, when enabled, applies to a child exactly as to any other instance.

## Refusal messages (0.8.1)

- **Not every refusal has a `Fix:` clause yet.** Refusals in configuration and bootstrap, entity definitions, operation definitions and strict mutation authority, effects, read consistency, savepoints, durable codecs, workflows and the CLI name what was refused, why and the change that fixes it. Messages written before the rule in the remaining areas (the rule and sequence engines, temporal stores, rate-limit options, adapter column maps and OpenAPI generation, among others) are listed in `scripts/verification/refusalMessageBaseline.json`. The check blocks new ones and the list only shrinks.
- **The `Fix:` text is advice for the developer, not a public field.** It is part of the internal message and `remedy`, which transports never expose; the public message and code of an error do not change.
- **A message that forwards another error's text is not checked.** When a refusal passes an inner error's message through (a nested parse or validation error), the `Fix:` clause belongs on the inner message.

## Served API docs and the breaking-change check (0.8.1, opt-in)

- **The docs page is a static reference, not an explorer.** It shows operations, parameters, request and response schemas as JSON and has no "try it" console, because it loads no script. Serve `openapi.json` to a renderer you host yourself for that. Schemas are shown as written (`$ref`s are not expanded).
- **Authentication is yours.** `access.authenticate` is called with the `Request` and must return exactly `true`; the framework does not resolve a session for the docs routes, and a docs route you mount `public` is readable by anyone who can reach the server. There is no default access.
- **The served document is a snapshot** taken when the handlers are created; regenerate and rebuild them to serve a changed document.
- **The comparison reads what an OpenAPI 3.1 document states, not what handlers do.** It resolves local `$ref`s only, compares `oneOf`/`anyOf` alternatives by their text, treats a changed `allOf` and any changed keyword it does not understand (`const`, `not`, `if`, ...) as breaking, and ignores descriptions, examples, vendor extensions and components no operation reaches. A response enum value added is classified breaking, because a client with an exhaustive switch fails on it.
- **The baseline check holds the framework's generated contract for a fixture application**, not your application's. Use `diffOpenApiDocuments` against a baseline of your own document for that.
