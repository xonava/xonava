---
"@xonava/core": patch
"@xonava/adapters": patch
"@xonava/testing": patch
---

The `xonava` CLI gains framework schema commands. Additive.

- `xonava migrate status` lists the framework's own migrations and which are applied, from the `xonava_schema_version` records and the same schema check the compiled plan uses. It exits 0 only when the schema is current, else 5.
- `xonava migrate apply --yes [--dry-run]` applies the missing framework migrations in order on PostgreSQL, MySQL and D1, under a lock (PostgreSQL advisory lock, MySQL `GET_LOCK`, a lease row on D1), stops at the first failure and names the migration, and refuses a database whose framework schema is newer than the CLI knows. Without `--yes` it is refused (exit 2); `--dry-run` only prints the plan. It never applies application migrations.
- `xonava doctor` checks the project's wiring (database reachable, schema up to date, audit sink, provider capabilities against the project's entities and operations, read sources, ports for jobs, workflows, child workflows and the outbox), lists pass, fail and skip with the fix for each failure, and exits 6 if any check failed. It is read-only.
- `@xonava/core/admin` adds the operator actions `schema.status` (read) and `schema.apply` (confirmed mutation), the `schema` port group of `defineOperationsConfig`, and the matching result types. They go through the application's authorizer and audit like every other operator action.
- `@xonava/adapters/migrate` (new, Node only) exports `createPgSchemaMigrator`, `createMySqlSchemaMigrator` and `createD1SchemaMigrator`.
