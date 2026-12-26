# The `xonava` CLI

`xonava` is the operations command line for jobs, workflows and outbox deliveries, and for the framework's own database schema (`migrate`, `doctor`). It ships in `@xonava/adapters` (the `xonava` bin and the `@xonava/adapters/cli` subpath) and has no dependencies beyond Node 22: arguments are parsed with `node:util`. Core stays zero-dependency; the actions themselves live in [`@xonava/core/admin`](../spec/admin.md) and are runtime-neutral.

The CLI never talks to a database. It loads a config module that exports your composed application (its stores, operation environment, operator identity and authorization), and runs each command as an operation through those. Your authorization policies decide, your stores' fencing applies, and the action is audited.

## The config module

```ts
// xonava.ops.config.ts (compiled to .js; the CLI imports it with `import()`)
import { defineOperationsConfig } from "@xonava/core/admin"
import { bindPgAdminPorts } from "@xonava/adapters/drizzle-pg" // or bindMySqlAdminPorts from ".../drizzle-mysql"

const app = await composeApplication() // your own composition root

export default defineOperationsConfig({
  environment: app.operationEnvironment,          // persistence, audit sink, clock, ... (no request)
  operator: (request) => app.operatorRequest(request), // a complete request context for `request.route`
  authorize: ({ action, operation }) => app.policies.decideAdmin(action, operation), // your policy, not the CLI's
  // Each group is built over the operation's own transaction, so a change and its audit record commit together.
  jobs: bindPgAdminPorts(({ session, pool }) => { const jobs = createDrizzleJobStore(session, app.jobStoreConfig); return { store: jobs, admin: jobs, retention: jobs, progressRetention: new DrizzlePgJobProgressStore(pool) } }),
  workflows: bindPgAdminPorts(({ pool }) => { const store = new DrizzlePgWorkflowStore(pool); return { store, admin: store, signalRetention: store, registry: app.workflowRegistry } }),
  outbox: bindPgAdminPorts(({ pool }) => { const store = createDrizzlePgOutboxStore(new PgAtomicRecordBackend({ pool, table: "outbox_delivery_records", encodeKey: app.outboxKey })); return { store, admin: store, retention: store } }),
  defaultTimeoutMs: 60_000,
})

// Optional: release connections so the process can exit.
export async function close() { await app.shutdown() }
```

- The default export is the config, or a (sync or async) function returning it.
- `operator` is called once per action with the operation key (`xonava.admin.<action>`), the route to bind, a request id, the run's abort signal and its deadline. Return a complete, valid request context; it is never cached.
- `authorize` decides every action. A command that changes data is a mutation, so it must return a mutation authority plan (`createUnrestrictedMutationPlan` or your own); a read may return a read plan. A denied command exits 3 and the store is never called.
- The PostgreSQL, MySQL and D1 job, workflow and outbox stores implement the admin ports; a port a command needs but the config omits makes that command fail with a configuration error.
- `bindPgAdminPorts` and `bindMySqlAdminPorts` build the stores over the operation's transaction, so commands that change data are atomic with their audit record. D1 has no interactive transactions: give its ports with `atomicBatchAdminPorts({ store, admin, ..., batch: createD1JobAdminBatch(...) })` and the retry, cancel (jobs) and prune commands for jobs and outbox records run as one atomic D1 batch with their audit record (your authorization plan must list `D1_ADMIN_WRITABLE_FIELDS` as writable; a D1 prune changes at most 49 rows per run). `workflows cancel`, `jobs prune-progress`, `workflows prune-signals` and `outbox prune-table` stay refused on D1 (exit 6) before anything is touched, as does every change through `staticAdminPorts(...)`, which serves list and get only. A binding must be cheap and free of side effects.

Point the CLI at the module with `--config <path>` or `XONAVA_CONFIG`.

## Commands

Global flags: `--config <module>`, `--json`, `--timeout <duration>` (`500ms`, `30s`, `15m`, `2h`, `7d`), `--help`. `--yes` confirms a command marked **confirm**; without it the command is refused (exit 2) before anything runs.

| Command | Flags | Notes |
|---|---|---|
| `jobs list` | `--status`, `--type`, `--scope`, `--limit`, `--cursor`, `--include-payload` | newest first |
| `jobs get <job-id>` | `--scope`, `--include-payload` | |
| `jobs retry <job-id>` | `--scope`, `--yes` | **confirm**; only `failed` and `dead_letter` jobs |
| `jobs cancel <job-id>` | `--scope`, `--reason`, `--force`, `--yes` | **confirm**; a job whose lease is live needs `--force` |
| `jobs prune` | `--older-than`, `--limit`, `--max-batches`, `--yes`, `--dry-run` | **confirm**; finished jobs older than the window |
| `jobs prune-progress` | `--limit`, `--max-batches`, `--yes`, `--dry-run` | **confirm** |
| `workflows list` | `--status`, `--type`, `--version <n>`, `--scope`, `--limit`, `--cursor`, `--include-variables` | `--version` keeps the instances pinned to exactly that definition version (a positive integer); combine with `--type` to find what still runs on an old version |
| `workflows get <instance-id>` | `--include-variables` | Shows `parentId`, `childKey`, `depth` and the instance's children (key, id, status, outcome) |
| `workflows retry <instance-id>` | `--yes` | **confirm**; reopens compensation of a `compensation_failed` instance |
| `workflows cancel <instance-id>` | `--yes` | **confirm** |
| `workflows migrate <instance-id>` | `--to-version`, `--yes` | **confirm**; moves an instance without a live lease to a newer registered definition version through the registry's upcasters; needs `registry` in the workflow ports ([definition pinning](../spec/workflow.md#definition-pinning-normative)) |
| `workflows prune-instances` | `--older-than`, `--limit`, `--max-batches`, `--yes`, `--dry-run` | **confirm unless `--dry-run`**; finished instances (and their signal receipts) older than the window, children before parents; at least `1d` |
| `workflows prune-signals` | `--older-than`, `--limit`, `--max-batches`, `--yes`, `--dry-run` | **confirm** |
| `temporal prune` | `--older-than`, `--limit`, `--max-batches`, `--yes`, `--dry-run` | **confirm unless `--dry-run`**; history below the newest snapshot older than the window; at least `1d` |
| `sequence prune <name>` | `--keep-periods`, `--limit`, `--max-batches`, `--yes`, `--dry-run` | **confirm unless `--dry-run`**; closed periods of a resetting sequence the config declares; keeps the current period and `n - 1` before it (`n` of at least 2) |
| `outbox list` | `--status`, `--scope-id`, `--limit`, `--cursor`, `--include-payload` | |
| `outbox get <message-id>` | `--scope-id`, `--include-payload` | |
| `outbox retry <message-id>` | `--scope-id`, `--yes` | **confirm**; only `dead_lettered` deliveries; there is no outbox cancel |
| `outbox prune` | `--ttl`, `--limit`, `--max-batches`, `--yes`, `--dry-run` | **confirm**; published delivery records |
| `outbox prune-table` | `--older-than`, `--limit`, `--max-batches`, `--yes`, `--dry-run` | **confirm**; delivered rows of the outbox table |
| `migrate status` | `--domains` | lists the framework migrations and which are applied; exit 0 only when current, else 5 |
| `migrate apply` | `--domains`, `--yes`, `--dry-run` | **confirm unless `--dry-run`**; applies the missing framework migrations, in order |
| `doctor` | | checks the project's wiring; read-only; exit 0 when every check passes, 6 otherwise |
| `explain` | `--min-rows <n>`, `--from <file>`, `--slow-ms <n>` | plans the project's declared queries, or with `--from` recorded query shapes, and flags full scans; read-only; exit 0, 9 for a full scan of a large table, 6 for a statement it refused or could not plan, 2 for a refused shape file |
| `rls sql`, `rls diff` |  | PostgreSQL only, needs `project.rowSecurity`: print the [row security](../guides/row-level-security.md) script, or compare it with the database (read-only; exit 0, 9 for a difference) |
| `secrets set <name>` | `--binary` | adds a version to the [encrypted secrets file](../guides/secrets.md#encrypted-file-nodejs); the value is read from standard input (no echo on a terminal; one final line end of a piped text value is removed), never from an argument |
| `secrets list` | | names, versions, dates, key ids and types; never values |
| `secrets prune [name]` | `--keep <n>`, `--yes`, `--dry-run` | **confirm unless `--dry-run`**; deletes all but the newest `n` versions (default 1) |
| `secrets rekey` | | re-encrypts every version under the active master key |
| `secrets generate-key` | | adds a random master key to the key file (creating it, mode 0600) and makes it active; the key is not printed |
| `openapi diff <base> <next>` | | compares two OpenAPI JSON documents; needs no config module; exit 0, or 9 when `<next>` breaks a client |

The `secrets` commands need no config module and take `secrets` as the first argument, then `--file <path>` (or `XONAVA_SECRETS_FILE`), `--key-file <path>` (or `XONAVA_MASTER_KEY_FILE`; without either, the keys' JSON in `XONAVA_MASTER_KEYS`), `--json` and `--timeout` (how long to wait for another writer, default 10s). Their messages do not repeat what was typed. Exit codes are the common ones: a missing name is 4, a held lock 5, a refused file 6, a damaged file 1.

Scopes: for jobs `--scope` is `tenant:<id>`, `platform` or `system` (a tenant operator is restricted to its own tenant); for workflows it is `tenant:<id>`, `platform:<key>`, `system:<key>` or `application:<key>`; outbox deliveries are filtered by `--scope-id` (`fscope:v1:...`).

## Framework schema commands

`migrate` and `doctor` administer the framework's own tables (the migrations shipped in `@xonava/adapters/migrations/<postgres|mysql|d1>`). They never apply your application's migrations. Add the migrator for your database to the config:

```ts
import { createPgSchemaMigrator } from "@xonava/adapters/migrate" // or createMySqlSchemaMigrator, createD1SchemaMigrator

export default defineOperationsConfig({
  // ...
  schema: createPgSchemaMigrator({ pool: app.pgPool, schema: "public" }),
})
// What the code needs from the stores, for `xonava doctor` (all optional):
export const project = { features: { jobs: true, workflows: true, childWorkflows: false, outbox: true }, entities: [Invoice], operations: [approveInvoice], readSources: [replica] }
```

`createMySqlSchemaMigrator({ pool, database? })` takes a `mysql2/promise` pool; `createD1SchemaMigrator({ database })` takes the D1 binding (use the same database as your D1 stores).

**`--domains jobs,audit`** limits both commands to those domains and the ones they need. Without it, the migrator's own `domains` option applies, and without that every domain. [Persistence setup](../guides/persistence-setup.md#choose-the-domains-you-need) lists the names. An unknown name is refused with the list.

**`migrate status`** prints the domains (`applied`, `missing` or `not selected`) and each migration of the selected ones as `applied` or `pending`, from the `xonava_schema_version` records (the records the compiled plan's schema check reads; there is no second notion of "applied"), and for a current schema compares the live columns with the shipped ones. It exits 0 only when the schema is current, so a deploy script can gate on it. States:

| State | Meaning | What `apply` does |
|---|---|---|
| `current` | every selected domain is applied | nothing |
| `pending` | a selected domain or migration is missing | applies it |
| `uninitialised` | no framework tables | applies the selected domains |
| `adoptable` | the complete schema of 0.14 | records its domains, applies what is new |
| `outdated` | an older or changed schema from before 0.15 | refuses (`SCHEMA_OUTDATED`): run 0.14's `migrate apply` first |
| `unversioned` | framework tables, no records | refuses (`SCHEMA_UNVERSIONED`) |
| `conflict` | a table of a selected domain exists, the domain is not recorded | refuses (`SCHEMA_TABLES_EXIST`) |
| `ahead` | the database records a migration this CLI does not ship | refuses (`SCHEMA_AHEAD`): upgrade `@xonava/adapters` |
| `inconsistent` | records out of order or with gaps | refuses (`SCHEMA_INCONSISTENT`) |

**`migrate apply --yes`** applies the pending migrations in order and stops at the first failure, naming the migration (`migration jobs/0001_baseline failed: ...`, exit 1) and listing what was applied and what was not. Run it again after fixing the cause: only the pending migrations run. Without `--yes` it is refused (exit 2) before anything runs. `--dry-run` (with or without `--yes`) is a read: it prints the plan, applies nothing and writes no audit record for a change; it exits 0 when an apply would run (or has nothing to do) and 5 when it would be refused. A refusal exits 5 and changes nothing; besides the states above, apply refuses with `SCHEMA_LOCKED` while another applier holds the lock.

A signal stops it between migrations (exit 130), a deadline likewise (exit 7). A PostgreSQL file and a D1 file run as a whole or not at all; a MySQL file commits statement by statement, and the next run continues a file that stopped in the middle. On PostgreSQL the shipped fixture schema name `framework_test` is replaced by the migrator's `schema`.

**Locking.** PostgreSQL holds a session advisory lock (`pg_try_advisory_lock`) keyed by the schema; MySQL holds `GET_LOCK` keyed by the database; both are released when the apply ends and die with the connection if the process does. D1 has no session or advisory lock: the migrator takes a lease row in `xonava_schema_apply_lock` (one atomic compare-and-set, renewed before each migration, expiring after 10 minutes by default), which excludes other `xonava migrate apply` runs but not someone applying files by hand.

**Authorization and audit.** `migrate status` and `migrate apply` are operator actions (`schema.status`, `schema.apply`), decided by your `authorize` policy like every other command. `apply` is privileged: it is a destructive mutation that needs `--yes` and a mutation authority plan, and it is audited as `admin.schema.apply` with the result (what was applied, what failed). A denied command exits 3 and the migrator is never called; a config without an audit sink refuses `apply` (exit 6) before anything changes. The migrator runs on its own connection, so the audit record is written after the schema changed, in the operation's transaction: if that write really fails, the command exits 1 although the schema changed. Run `migrate status`. The first apply on an empty database is audited and exits 0: the framework audit table is created by the apply, before the record is written, when the `audit` domain is selected. (Only a sink that writes to a table the framework migrations do not create, for example a custom audit table, fails there; create that table first.)

**`doctor`** checks, in order: the config loads (`config`), the database answers and the schema status can be read (`database`), the framework schema is current (`schema`), the environment has an audit sink (`audit`), the provider's capabilities cover the entities and operations in `project` (durable codecs, atomic batch, interactive transactions, savepoints; `capabilities`), the read sources prove the read classes entities accept (`read-sources`), and the ports and sinks that jobs, workflows, child workflows and the outbox need exist (`features`). Each check prints `PASS`, `FAIL` or `SKIP` (nothing to compare), and every failure prints its fix. The database is read through `schema.status`, so the operator must be authorized for it. `doctor` never writes and never calls `schema.apply`. A config that cannot be loaded is the first failed check. It exits 0 when no check failed and 6 otherwise.

## Explain, doctor indexes and the OpenAPI check

The three live-database checks read what the config module's `project` export gives them: `inspector` (a read-only view of the database), `queries` (the statements to plan), and, for `doctor`, the `cursorEntities` and `searches` whose generated indexes must exist, plus `frameworkSchema` (the schema, on MySQL the database, the framework tables were migrated into) when the connection would not resolve them there. Each index is looked up in the schema of its table: the one the statement or `frameworkSchema` names, else the first schema on the search path holding the table (MySQL: the connection's database). A PostgreSQL table outside the search path is looked for in the other schemas, and an index counts only if every table of that name has it.

```ts
import { createPgInspector } from "@xonava/adapters/cli" // or createMySqlInspector(pool), createD1Inspector(binding)
export const project = {
  inspector: createPgInspector(pool),
  queries: [{ name: "open orders", sql: "SELECT id FROM orders WHERE status = $1", params: ["open"] }],
  cursorEntities: [orderEntity],                       // entities with a cursor sort on a text field
  searches: [{ entity: orderEntity, fields: ["title"], kind: "both" }], // "full-text" (default), "prefix" or "both"
}
```

**`explain`** plans each declared statement and reports the ones that read a whole table (a table scan, or an index walk with no `LIMIT`), with the `CREATE INDEX` that would serve the statement: equality columns first, then one range column, then the `ORDER BY` columns. It only reads. A statement must be one plain `SELECT` or `WITH ... SELECT`; a write, a second statement, a comment, `FOR UPDATE`, `INTO`, `ANALYZE` or `EXPLAIN` is refused before the database sees it (exit 6). The plan is asked for without running the statement (never `EXPLAIN ANALYZE`), inside a `READ ONLY` transaction on PostgreSQL and MySQL. The report holds the query name, its shape with every literal replaced by `?`, plan nodes (type, table, index, estimated rows) and the suggestion: never a parameter value, a row or a driver message (a failure shows only the driver's error code).

**A result is meaningful only on a table of real size.** A planner scans a small table on purpose. `explain` counts each flagged table up to `--min-rows` (default 1000) rows, and a smaller table is reported as `not meaningful`: no suggestion, no exit 9. Run it against production-sized data, or a copy, before you add an index. The count reads at most `--min-rows` rows per flagged table. `explain` runs through the inspector's own connection, not through the operator authorization of the admin commands: it returns no row and changes nothing.

**`explain --from <file>`** plans the shapes the [query monitor](../guides/find-slow-queries.md) exported instead of the declared queries; it needs `project.inspector` and no `queries`. It plans the entries whose slowest run took at least `--slow-ms` (default: the file's `slowMs`), a single `SELECT`, `UPDATE`, `DELETE` or `INSERT ... SELECT` each, without values (PostgreSQL generic plan; MySQL probe values; SQLite needs none). The file is untrusted input: an unknown version, a file over 8 MiB, or any entry that is not such a shape refuses all of it (exit 2) before the database is opened. A MySQL `UPDATE` or `DELETE` is planned in a normal transaction that is rolled back, because MySQL refuses to plan a write in a read-only one. With `--json` the result is `{ dialect, minRows, slowMs, caveat, queries: [{ scope, shape, calls, maxMs, meanMs, status, findings, plan, message }], skipped, fullScans, notMeaningful, errors }`.

**`doctor`** adds three checks when the project gives an `inspector`, each with a Fix: `framework-indexes` (every named index the shipped migrations leave in place exists; skipped until the schema check passes), `declared-indexes` (the cursor-sort and search indexes the generators produce for `cursorEntities` and `searches`, each missing one with its statement) and `settings` (PostgreSQL `statement_timeout` and `idle_in_transaction_session_timeout` of 0; MySQL without a strict `sql_mode`, or `READ-UNCOMMITTED`). Without an inspector they report `skip`.

**`openapi diff <base> <next>`** compares two OpenAPI 3 documents in JSON with `diffOpenApiDocuments` and prints one line per change, breaking first. It exits 9 when any change is breaking (a keyword the comparison does not understand counts as breaking), 0 otherwise, and 2 for a file that is missing, larger than 32 MiB, not JSON or not an OpenAPI document. Additive changes do not fail it. `--json` prints `{ ok, action: "openapi.diff", exitCode, result: { breaking, additive } }`. YAML is not read: convert it to JSON first.

```sh
xonava openapi diff openapi.released.json openapi.json || echo "breaking API change"
```

## Starting a project and generating an entity

`xonava init` and `xonava generate entity` create files rather than act on a running application, so they take no `--config` and need no database.

```sh
npx -p @xonava/adapters xonava init shop --database pg          # or mysql, or d1
xonava generate entity invoices --field title:string --field paid:boolean --field amountCents:integer --dir shop
```

- `init <dir>` writes a small working project into `<dir>`: one entity (`tasks`) with an ownership policy, one migration, one test and a README. The files are the `hono-postgres`, `hono-mysql` or `cloudflare-d1` example, rendered from the repository's examples (`scripts/starter`, checked by `npm run verify:starter`), so the project and the examples cannot drift apart. The HTTP framework is Hono. `--database` is `pg` (the default), `mysql` or `d1`.
- The `@xonava/*` packages are pinned to the version of the `xonava` command that wrote the project; the other dependencies are the versions the examples use. Nothing is installed or fetched: run `npm install` yourself. `.env.example` holds placeholders only.
- `generate entity <name> --field name:type ...` writes `src/<name>.ts` (the table, the entity and its ABAC catalog), a migration `migrations/NNNN_<name>.sql` and `test/<name>.test.ts`, into the project in `--dir` (default: the current directory). The project must have been made by `init`: the command reads its database from `xonava.project.json`. Field types are `string`, `integer` and `boolean`; `id`, `tenantId`, `ownerId` and `version` are added for you. The policy denies every action until you list an allow policy in `<name>Policies`, and the test checks that it does.
- The command prints the lines it cannot apply safely: the route in `src/app.ts`, the module in `resolveAbacBundle` and `resolveModuleAuthorizationFacts` in `src/authorization.ts`, and the migration run. It never edits a file that exists.

Both commands plan every file first. A path that would leave the directory, pass through a symbolic link, or name an existing file refuses the whole plan (exit 5, the conflicts listed) and writes nothing; files are created with an exclusive open, so one that appears in between is refused too. Names are validated against SQL and TypeScript reserved words and SQL identifiers, and an entity whose table a migration already creates is refused. `--dry-run` lists the files and changes nothing. `--json` prints the plan as one document, with `files`, `conflicts`, `problems` and `wiring`.

## Output and exit codes

Text output is a table or `key: value` lines. With `--json` exactly one JSON document is written to stdout, always ending in a newline:

```json
{"ok":true,"action":"jobs.retry","exitCode":0,"result":{"applied":true}}
{"ok":false,"exitCode":3,"error":{"code":"FORBIDDEN","message":"..."}}
```

| Code | Meaning |
|---|---|
| 0 | done |
| 1 | unexpected failure, or a prune stopped by an error |
| 2 | usage or validation, including a missing `--yes` |
| 3 | denied by the application's authorization |
| 4 | not found |
| 5 | not applied (the target was not in a state the change applies to) or conflict (for example a leased job without `--force`); for `migrate`, a schema that is not current, or an apply that was refused |
| 6 | configuration (the config module, a missing port, a missing audit sink); for `doctor`, any failed check |
| 7 | deadline exceeded |
| 8 | the operation pipeline reports a step failing after its transaction committed; do not retry blindly, `result` carries the outcome. A failed audit write is exit 1 and changes nothing |
| 9 | a check ran to the end and found what it looks for: `explain` found a full scan of a large table, `openapi diff` found a breaking change. A CI job gates on it; it is not a crash |
| 130 | interrupted |

## Cancellation and deadlines

`SIGINT` (Ctrl-C) aborts the running command: nothing starts after it, a prune stops between batches and reports how far it got, and the exit code is 130. A second Ctrl-C exits at once. The deadline is `--timeout`, else the config's `defaultTimeoutMs`, else 60 seconds.

## Safety notes

- Retrying a job keeps the execution authority stored when it was enqueued; the operator's authority is never attached to it.
- Cancelling a leased job fences its worker out (its later writes are rejected) but does not undo what the worker already did.
- The change and its audit record commit in one transaction on PostgreSQL and MySQL (one atomic batch on D1): if the audit write fails, the change is rolled back and the command fails (exit 1). A denied command is not audited, as for every operation of the core pipeline.
- **Dry runs.** Every prune (`jobs prune`, `jobs prune-progress`, `workflows prune-signals`, `workflows prune-instances`, `temporal prune`, `sequence prune`, `outbox prune`, `outbox prune-table`) accepts `--dry-run`. It runs the same validation, is authorized as a read, needs no `--yes` (and refuses one), deletes nothing and writes no audit record, and reports how many rows the real run would delete, counted by the store's own prune selection (same conditions, window and clock) and capped: at 10,000 it prints `10,000 or more`. The count is a snapshot; rows that change before the real run change what it deletes. A parent workflow instance is counted only once its children are gone, so a tree's count grows run by run. It refuses, with a Fix, where it cannot answer: `outbox prune-table` (a row goes only when the delivery store reports its message published, known only by checking each row), a custom store without `countPrunable`, and on D1 every prune D1 refuses to run (`jobs prune` and `outbox prune` count through the atomic-batch planners).

A prune runs one batch per transaction (at most `--limit` rows, at most `--max-batches` batches), and each batch writes its own audit record. A failure or Ctrl-C stops it at a batch boundary: batches already done stay deleted and audited, the failing batch changed nothing, and the command reports how far it got (exit 1 for a failure, 130 for an interrupt). Run it again to continue. On D1 a prune is one atomic batch of at most 49 rows with one audit record (`--max-batches` has no effect); the result reports `moreRemaining`, so run it again until it is false.
