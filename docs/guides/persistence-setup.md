# Persistence setup

Choose `@xonava/adapters/drizzle-pg`, `@xonava/adapters/drizzle-mysql`, or `@xonava/adapters/drizzle-d1`, create provider-specific schema/fixtures, and configure a trusted datasource route. libSQL uses the D1 stores through `@xonava/adapters/libsql` ([guide](libsql.md)). Use dedicated databases for certification.

Do not claim capabilities from driver presence alone. Verify interactive transaction or atomic-batch behavior, conditional OCC, authorized predicates, atomic idempotency/audit/outbox/cache generation, race behavior, and process-crash recovery as applicable. Provider operational tuning, migrations, credentials, pooling, and availability remain adapter/operator responsibilities.

## Applying the framework schema

The framework's own tables ship as migrations in `@xonava/adapters/migrations/<postgres|mysql|d1>`. Instead of running the files by hand you can use the CLI: `xonava migrate status` shows which are applied, `xonava migrate apply --yes` applies the missing ones in order under a lock (add `--dry-run` first to see the plan), and `xonava doctor` checks that the rest of your wiring matches. Add `schema: createPgSchemaMigrator({ pool })` (or the MySQL or D1 migrator from `@xonava/adapters/migrate`) to your operations config; see the [CLI reference](../reference/cli.md#framework-schema-commands). It applies only the framework's migrations, never yours, and refuses a database whose framework schema is newer than the installed package. Run it with a database user that may create tables and indexes; the application's runtime user usually should not be allowed to.

## Identifier columns compare byte-for-byte

Scope ids, tenant ids, keys, names, tokens, record keys, resource keys and tags are compared byte-for-byte (see `spec/sequence.md`). Define every such column so the database does the same.

- **MySQL:** use a NO PAD binary collation: `VARCHAR(n) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin` (or `VARBINARY(n)`). Do not use the default collation (case- and accent-insensitive: key `K` replays `k`), `ascii_bin` or `utf8mb4_bin` (PAD SPACE: `'a'` equals `'a '`; `ascii` also rejects non-ASCII scopes). `sequences` and `temporal_*` key on `scope_hash`, a stored `SHA2(scope_id, 256)` column, because a 1024-character scope does not fit InnoDB's 3072-byte index limit next to the other key parts; the stores query by `scope_hash=UNHEX(SHA2(?,256))`. See migration `0006_byte_exact_identifiers.sql` in [known limitations](upgrading.md#apply-the-migrations-first).
- **PostgreSQL:** the default collation compares bytes for equality; keep identifier columns `text`/`varchar` without a nondeterministic or case-insensitive collation (`citext` is not allowed). The idempotency columns `result` and `pending_invalidations` must be `text`, not `jsonb`: the store writes JSON text, and drizzle decodes a `jsonb` value a second time on read, so a claim over such a row fails to parse and poisons it.
- **D1/SQLite:** the default `BINARY` collation is byte-exact; do not add `COLLATE NOCASE` to identifier columns.

Store, repository and cache limits (page size, dead-letter sweep, delivery checks, cache sweeps) are listed with their defaults in the [performance settings reference](../reference/performance-settings.md).

## Tenant-aware uniqueness and cache keys

Make uniqueness a database index that starts with the tenant column; include the branch when values are unique per branch.
The framework has no helper that checks uniqueness for you.

```sql
CREATE UNIQUE INDEX orders_tenant_number ON orders (tenant_id, order_number);
-- unique per branch: (tenant_id, branch_id, order_number)
```

List cache keys already carry the tenant and a digest of the caller's policies. A list under an ABAC bundle is cached only
when the bundle also sets `cacheScopeKey`.

## D1 limits

D1 allows 100 bound values per statement. From 0.10.1, long `in` lists are sent as one JSON value.

`markTrustedPredicate` is internal to the framework. Do not use it: it removes the work limit on a predicate.
