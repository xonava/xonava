---
"@xonava/core": minor
"@xonava/adapters": minor
"@xonava/testing": minor
---

Apply only the framework tables you use. The migrations now ship as one set per domain, and `domains` selects them: `createPgSchemaMigrator({ pool, domains: ["jobs"] })`, `createPgFrameworkSchemaCheck(pool, { datasourceKey, domains })`, `xonava migrate apply --domains jobs --yes`. Domains that a chosen one needs come with it, a domain can be added later, and without `domains` you get all of them. A store whose tables were not applied names the domain and the command that adds it. A database at the end of 0.14 is taken over by `migrate apply`: it records the domains and creates only the quota tables. Guide: "Persistence setup".

Breaking, old -> new:

- `migrations/<database>/0001_framework.sql` and the files after it -> `migrations/<database>/<domain>/0001_baseline.sql`; migration ids are `<domain>/<file>`.
- A database older than 0.14 -> refused (`SCHEMA_OUTDATED`); run `migrate apply` of 0.14 first.
- `requiredMigrations` on the schema checks -> `domains`.
- `requiredFrameworkMigrations`, `assertAppliedFrameworkMigrations` -> removed; use the check of your database with `domains`.
- `AdminSchemaPorts.status(io?)`, `apply(io?)` -> `status(request?, io?)`, `apply(request?, io?)` with `request.domains`; `SchemaStatusView` has a required `domains`.
- `SchemaState` has the new values `adoptable`, `outdated` and `conflict`; new refusals `SCHEMA_OUTDATED` and `SCHEMA_TABLES_EXIST`.
- PostgreSQL re-ran its files on tables without records -> refused with `SCHEMA_UNVERSIONED`, as on MySQL and D1.
- `GovernanceScrubTables` -> `schemaVersion` is required, and a recorded domain whose table is not given makes the erasure fail; build the tables with `pgGovernanceScrubTables(schema)`, `mysqlGovernanceScrubTables(schema)` or `d1GovernanceScrubTables(schema)`.
- `D1_DEFERRED_TABLES`, `applicableD1Statements` -> removed; every file creates what it uses.
- `@xonava/testing` no longer carries copies of the framework migrations; it reads the ones `@xonava/adapters` ships.
- The test tables of the old files (`records` on MySQL; `records`, `idempotency`, `outbox`, `audit`, `cache_generations`, `leases`, `finalizers`, `ev1_business_effects`, `j1_jobs` on PostgreSQL, and the `framework_` ones on D1) -> no longer created. No store uses them. In an upgraded database they stay as they are; the upgrading guide says how to drop them.
