# Declare an entity once

`defineDrizzleEntity(table, options)` builds an entity from its Drizzle table. It reads the columns with
`getTableColumns()`, derives what a hand-written definition repeats, and calls `defineEntity` with the result, so the
compiled entity is exactly what `defineEntity` returns for the same input and passes the same validation. It is
exported by `@xonava/adapters/drizzle-pg`, `@xonava/adapters/drizzle-mysql` and `@xonava/adapters/drizzle-d1`.

```ts
import { integer, pgTable, text } from "drizzle-orm/pg-core";
import { DrizzleEntityRegistry, defineDrizzleEntity } from "@xonava/adapters/drizzle-pg";

const projectTable = pgTable("projects", {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  name: text("name").notNull(),
  version: integer("version").notNull(),
});

const registry = new DrizzleEntityRegistry();

const { definition, columnMap } = defineDrizzleEntity(projectTable, {
  registry,
  moduleKey: "tenant.projects",
  entity: { name: "project" },
  entityScope: { kind: "tenant" },
  policy: { customCapabilityKey: "projects" },
});
```

It returns `{ definition, table, columnMap }`: the compiled entity, the table, and a column map of every column by
property key. With `registry` it also calls `registry.register(definition, table, columnMap, entity.namespace)`;
without it, register the three yourself. The row type is Drizzle's `InferSelectModel<typeof table>`.

Every option other than `entity` and `registry` (`moduleKey`, `entityScope`, `policy`, `validation`, `routes`,
`cache`, `audit`, `idempotency`, `rateLimit`, `crud`, `lifecycle`, `optimisticConcurrency`, the query options and the
rest) goes to `defineEntity` unchanged. `entity` takes the descriptor options (`name`, `namespace`, `immutableFields`,
`activeRowFilter`, `deleteStrategy`, `deletedAtField`) as given, plus the overrides below.

## What is derived

| Entity part | Derived as | Override |
| --- | --- | --- |
| `fields` | One field per column, typed by the table below; `nullable: true` unless the column is `NOT NULL` | `entity.fields.<key>` replaces that column's descriptor, as given |
| `primaryKey` | The one column marked `.primaryKey()` | `entity.primaryKey` |
| `tenantField` | `tenantId`, when `entityScope.kind` is `"tenant"` and the table has that column | `entity.tenantField` |
| `versionField` | `version`, when the table has that column and `optimisticConcurrency.versionField` is not set | `entity.versionField`, or `false` for none |
| Registry column map | Every column, by property key | Register by hand |
| `validation` | Default create and update bodies, see below | `validation` |

| Drizzle column | Field type |
| --- | --- |
| `text`, `varchar`, `char` | `string`; `enum` with its values when declared with `enum` |
| `pgEnum`, `mysqlEnum` | `enum` with its values |
| `uuid` | `uuid` |
| integers, `serial`s, `bigint` in `number` mode, `real`, `double`, `float`, `numeric`/`decimal` in `number` mode | `number` |
| `boolean`, SQLite `integer` in `boolean` mode | `boolean` |
| `timestamp`, `datetime`, SQLite `integer` in `timestamp` or `timestamp_ms` mode | `datetime` |
| `date` (`date` or `string` mode) | `date` |
| `json`, `jsonb`, PostgreSQL arrays, SQLite `text`/`blob` in `json` mode | `json` |
| `numeric`/`decimal` in `string` mode | `decimal` with the column's precision and scale (scale 0 when not set) |

Any other column (`bigint` in `bigint` mode, string-mode timestamps, binary, network and geometric types, custom
types) has no field type: `defineDrizzleEntity` throws a `ConfigurationError` naming the column, table and Drizzle
column type, and you declare the field in `entity.fields`. An id stored as `text` but validated as a UUID is declared
the same way: `entity: { name: "announcement", fields: { id: { type: "uuid" } } }`.

## Choosing what is cached

`cache: {}` caches both read routes. Say more only where an answer needs it:

```ts
cache: {
  list: { ttlMs: 30_000 },     // lists expire after 30 seconds
  detail: false,               // a detail is always read fresh
  maxEntryBytes: 256 * 1024,   // an answer over 256 KiB is returned, not stored
}
```

| The answers of a route are | Use |
| --- | --- |
| Always wanted fresh | `list: false` or `detail: false`. The route never touches the cache. |
| Always, or almost always, huge | `false` as well, not a limit: with a limit every request still pays the cache lookup before it reads the data. |
| Sometimes huge, usually small | `maxEntryBytes`. The size is that of the answer as JSON, in UTF-8 bytes. |
| Fine to keep for a shorter or longer time than the default 2 minutes | `ttlMs` on that route. A write still retires them at once. |
| Not worth caching on either route | `cache: false`. Turning both routes off is refused. |

The settings mean the same with every cache adapter. A write keeps retiring the lists and details of a route you turned
off, because during a deployment a process of the previous version may still hold them. If the cache cannot be read or
written, the request is answered from the database and the failure is reported to `telemetry` as `cache.operation.failure`.
The one exception is the invalidation state: with permission rules, a request fails when that cannot be read, because
nothing could then tell a current answer from an old one.

## Keeping audit values readable

The audit sanitizer redacts keys such as `name`, `address` or `email` and ISO dates in any text, which hides what changed in business configuration. Declare the fields that must stay readable:

```ts
audit: { resource: "business-profile", includeValues: true, fieldClassification: { legalName: "reveal", effectiveFrom: "reveal" } }
```

`reveal` keeps that top-level field, including nested objects and arrays. Nested keys that look like credentials are still redacted, and the size limits still apply. It is refused at definition time for credential-like names, encrypted fields and fields classified `confidential` or `restricted`. Reveal only what an auditor needs: audit records are retained. If you pass your own `auditSanitizer` to an operation context, it runs last over the whole value and may redact a revealed field.

## Errors

`defineDrizzleEntity` throws a `ConfigurationError` when a column has no field type and no override, when
`entity.fields` names a key that is not a column, and when the table has no primary column or several and
`entity.primaryKey` is not set. Everything else (an unknown primary key, a tenant field on an entity that is not
tenant-scoped, a tenant scope without a tenant field, conflicting `entity.versionField` and
`optimisticConcurrency.versionField`, a decimal column without precision) is reported by `defineEntity` itself, with
its usual message. A registration the registry refuses (a duplicate name, a reused cache prefix) is reported by the
registry.

## Default validation

When `validation` is omitted, the create body is a strict object of the writable columns and the update body is the
same object with every key optional. A strict object refuses unknown keys. Not writable, and so refused:

- the primary key (the create route assigns it), the tenant field, the entity scope's partition field and the version
  fields (`entity.versionField` and `optimisticConcurrency.versionField`);
- `immutableFields`, `entity.deletedAtField` and a soft-delete lifecycle's `deletedAtField`;
- generated and identity columns, and `date` or `datetime` columns with a default (`defaultNow()`, `$onUpdate()`).

A nullable column accepts `null`; a nullable column or one with a default may be left out on create. Field types map
to `z.string()`, `z.uuid()`, `z.number()` (`z.int()` for integer columns), `z.int()`, `z.boolean()`, `z.json()` and
`z.enum(values)`. A writable `date`, `datetime` or `decimal` field has no default schema: `defineDrizzleEntity`
throws a `ConfigurationError` naming the field and you pass `validation`. Length limits are left to the database.
When `validation` is given, nothing is derived: pass every schema the enabled routes need, in Zod or any Standard
Schema, exactly as for `defineEntity`.

## The hand-written form

`defineDrizzleEntity` is shorthand. The same entity written by hand is a row type, validation schemas, a
`defineEntity` call and a registry entry, and both forms stay supported. A definition built either way is equal; the
equivalence is tested for the fixture entities on PostgreSQL, MySQL and D1.

```ts
import { z } from "zod";
import { integer, pgTable, text } from "drizzle-orm/pg-core";
import { defineEntity } from "@xonava/core/entity";
import { DrizzleEntityRegistry } from "@xonava/adapters/drizzle-pg";

type Project = { id: string; tenantId: string; name: string; version: number };

const body = z.object({ name: z.string().min(1) });

export const projects = defineEntity<Project, z.infer<typeof body>, z.infer<typeof body>>({
  moduleKey: "tenant.projects",
  entity: {
    name: "project",
    primaryKey: "id",
    tenantField: "tenantId",
    versionField: "version",
    fields: {
      id: { type: "string" },
      tenantId: { type: "string" },
      name: { type: "string" },
      version: { type: "number" },
    },
  },
  entityScope: { kind: "tenant" },
  policy: { customCapabilityKey: "projects" },
  validation: { createBody: body, updateBody: body, idParams: z.object({ id: z.string() }) },
});

const projectTable = pgTable("projects", {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  name: text("name").notNull(),
  version: integer("version").notNull(),
});

const registry = new DrizzleEntityRegistry().register(projects, projectTable, {
  id: projectTable.id,
  tenantId: projectTable.tenantId,
  name: projectTable.name,
  version: projectTable.version,
});
```

Write it by hand when the entity is not backed by one Drizzle table, or when its fields should differ from the columns
(a column the API never exposes, for example).
