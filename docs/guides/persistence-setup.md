# Persistence setup

Choose `@xonava/adapters/drizzle-pg`, `@xonava/adapters/drizzle-mysql`, or `@xonava/adapters/drizzle-d1`, create provider-specific schema/fixtures, and configure a trusted datasource route. libSQL uses the D1 stores through `@xonava/adapters/libsql` ([guide](libsql.md)). Use dedicated databases for certification.

Do not claim capabilities from driver presence alone. Verify interactive transaction or atomic-batch behavior, conditional OCC, authorized predicates, atomic idempotency/audit/outbox/cache generation, race behavior, and process-crash recovery as applicable. Provider operational tuning, migrations, credentials, pooling, and availability remain adapter/operator responsibilities.

## Applying the framework schema

The framework keeps its own state (jobs, audit records, idempotency receipts and so on) in tables of your database. Create them
before the application starts, with a database user that may create tables. The application's own user usually should not be allowed to.

```ts
import { createPgSchemaMigrator } from "@xonava/adapters/migrate"
import { Pool } from "pg"

const pool = new Pool({ connectionString: process.env.DATABASE_URL })
const result = await createPgSchemaMigrator({ pool }).apply()
if (!result.applied && result.remaining.length > 0) throw new Error(result.explanation ?? result.reason)
```

MySQL uses `createMySqlSchemaMigrator({ pool })`; D1 and libSQL use `createD1SchemaMigrator({ database })`. The same migrator works
from the command line: put it in your operations config as `schema`, then run

```sh
npx xonava migrate status
npx xonava migrate apply --yes
```

Add `--dry-run` to see the plan first. The migrator applies only the framework's tables, never yours. You can run it as often as you
like, also from several processes at once: one works, the others are told that it is locked.

### Choose the domains you need

The tables are split by domain. Without a choice you get all of them, which is a good default. To get fewer, name the domains:

```ts
import { createPgFrameworkSchemaCheck } from "@xonava/adapters/drizzle-pg"
import { createPgSchemaMigrator } from "@xonava/adapters/migrate"
import { Pool } from "pg"

const pool = new Pool({ connectionString: process.env.DATABASE_URL })
const domains = ["jobs", "audit"] as const

export const migrator = createPgSchemaMigrator({ pool, domains })
export const schemaCheck = createPgFrameworkSchemaCheck(pool, { datasourceKey: "primary", domains })
```

Give the same list to both: the migrator creates the tables, the check refuses to start without them. On the command line it is
`xonava migrate apply --domains jobs,audit --yes`.

| Domain | You need it for | It also brings |
|---|---|---|
| `base` | Always there: the record of what was applied | |
| `legal-holds` | [Legal holds](data-governance.md); every domain that deletes rows reads them | `base` |
| `governance` | [Erasure and export requests](data-governance.md) and subject keys | `legal-holds` |
| `audit` | Audit records and the [audit chain](activate-the-audit-chain.md) | `legal-holds` |
| `idempotency` | Safe retries of mutations | `legal-holds` |
| `events` | The outbox and inbox | `legal-holds` |
| `cache` | Tag generations of the cache, when the database holds them | `base` |
| `leases` | Lease records | `base` |
| `jobs` | Background jobs | `legal-holds` |
| `schedules` | Schedules | `jobs` |
| `workflows` | Workflows and their signals | `legal-holds` |
| `temporal` | History of rows | `legal-holds` |
| `sequences` | Gap-free numbers | `legal-holds` |
| `quotas` | [Quotas](quotas.md) | `legal-holds` |
| `approvals` | [Approvals](approvals.md) | `legal-holds` |
| `machine-identity` | [Service accounts and API keys](machine-identity.md) | `legal-holds` |
| `webhooks` | [Outgoing webhooks](webhooks.md) | `legal-holds` |
| `notifications` | [Notifications](notifications.md) | `legal-holds` |
| `reference` | Tables of the framework's own examples; no store uses them | `workflows` |

| Setting | Default | Allowed |
|---|---|---|
| `domains` | every domain | a non-empty list of the names above; an unknown name is refused with the list |

**Adding a domain later** is the same step: add its name to the list and run the migrator again. The tables that are there stay as they are.

**Forgot one?** A store whose tables are missing says so: *"The table jobs does not exist: the domain jobs was not applied to this
database. Fix: run `xonava migrate apply --domains jobs --yes`."*

[Advanced: how the migrations work](#advanced-how-the-migrations-work) has the details.

## Identifier columns compare byte-for-byte

Scope ids, tenant ids, keys, names, tokens, record keys, resource keys and tags are compared byte-for-byte (see `spec/sequence.md`). Define every such column so the database does the same.

- **MySQL:** use a NO PAD binary collation: `VARCHAR(n) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin` (or `VARBINARY(n)`). Do not use the default collation (case- and accent-insensitive: key `K` replays `k`), `ascii_bin` or `utf8mb4_bin` (PAD SPACE: `'a'` equals `'a '`; `ascii` also rejects non-ASCII scopes). `sequences` and `temporal_*` key on `scope_hash`, a stored `SHA2(scope_id, 256)` column, because a 1024-character scope does not fit InnoDB's 3072-byte index limit next to the other key parts; the stores query by `scope_hash=UNHEX(SHA2(?,256))`.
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

## Advanced: how the migrations work

**Files.** `migrations/<database>/<domain>/0001_baseline.sql` creates a domain. A later change of that domain is the next file in the
same directory. The id of a migration is `<domain>/<file name without .sql>`.

**Records.** `xonava_schema_version` holds the name of each domain (written first) and the id of each finished file (written last).
A name without its file means that a run stopped in the middle; the next run continues it. Status, apply, the startup check and
`doctor` all read these records.

**Dependencies.** A domain that needs another one brings it along. You never have to name `base` or `legal-holds`. The list is
exported as `FRAMEWORK_DOMAIN_DEPENDENCIES` from `@xonava/adapters/migrate`.

**Removing a domain.** Taking a name off your list does not drop its tables and does not remove its record. The framework never drops a table.

**Tables of your own with the same name.** If a table such as `jobs` exists but its domain is not recorded, apply refuses with
`SCHEMA_TABLES_EXIST` (or `SCHEMA_UNVERSIONED` when nothing is recorded at all). Rename your table, or keep the framework in a
PostgreSQL schema or a database of its own.

**Erasure follows the records.** The [erasure](data-governance.md) of a subject reads which domains are recorded and scrubs exactly their
tables. A domain that was not applied is left out because the records say so. A recorded domain whose table is not given, or cannot be
read, makes the erasure fail.

**D1.** The table `idempotency_assertions` belongs to `base`, because every atomic batch on D1 writes its guard rows there.

**Databases from before 0.15** are described in [upgrading to 0.15.0](upgrading.md#upgrading-to-0150-from-014x).
