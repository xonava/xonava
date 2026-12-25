# @xonava/adapters

Reference adapters for the `@xonava/core` contracts: PostgreSQL, MySQL, and Cloudflare D1 persistence through Drizzle, Express, Fastify, and Hono HTTP bindings, an OpenAPI 3.1 generator and typed client, served API docs, server composition, cache, object storage, OpenTelemetry and OpenFeature bridges, and the `xonava` command line (`migrate`, `doctor`, and operator actions for jobs, workflows and the outbox).

[![npm version](https://img.shields.io/npm/v/@xonava/adapters)](https://www.npmjs.com/package/@xonava/adapters)
[![license: MIT](https://img.shields.io/npm/l/@xonava/adapters)](https://github.com/xonava/xonava/blob/main/LICENSE)
[![node >=22](https://img.shields.io/node/v/@xonava/adapters)](https://nodejs.org)

> **Experimental.** Xonava is in its `0.x` series: a minor release may contain breaking changes until `1.0.0`. Pin an exact version. See [Known limitations](https://github.com/xonava/xonava/blob/main/docs/KNOWN-LIMITATIONS.md) before you adopt it.

Provider-specific behavior lives here, not in [`@xonava/core`](https://github.com/xonava/xonava/tree/main/packages/core), which is installed automatically as a dependency.

## Install

```sh
npm install @xonava/adapters drizzle-orm
```

Requires Node.js 22 or later. The package is ESM only.

`drizzle-orm` is a required peer dependency. Everything else is an optional peer, so install only what the subpaths you import need:

| Subpath | Install alongside `@xonava/adapters` |
| --- | --- |
| `./drizzle-pg` | `drizzle-orm pg` (TypeScript users also add `@types/pg`) |
| `./drizzle-mysql` | `drizzle-orm mysql2` |
| `./drizzle-d1` | `drizzle-orm` (needs a Cloudflare runtime that provides a D1 binding) |
| `./libsql` | `drizzle-orm @libsql/client` (used with `./drizzle-d1`) |
| `./live-node` | `ws` |
| `./express` | `express` (TypeScript users also add `@types/express`) |
| `./fastify` | `fastify` |
| `./hono` | `hono` (4 or 5) |
| `./fetch`, `./next` | nothing (no framework dependency) |
| `./opentelemetry` | `@opentelemetry/api` |
| `./openfeature` | `@openfeature/server-sdk` |
| `./cache`, `./storage`, `./secrets`, `./http`, `./server`, `./openapi`, `./client`, `./cli`, `./migrate` | nothing beyond `drizzle-orm` (`./migrate` also needs the driver of the database it migrates) |

For example, PostgreSQL with Hono:

```sh
npm install @xonava/adapters drizzle-orm pg hono
npm install -D @types/pg
```

Supported peer ranges: `drizzle-orm` ^0.45.2, `pg` ^8.16.3, `mysql2` ^3.24.4, `express` ^5, `@types/express` ^5, `fastify` ^5, `hono` ^4 or ^5, `@opentelemetry/api` ^1.9.0, `@openfeature/server-sdk` ^1.23.0.

## Usage

### Serve a whole application

`createApplication` makes the routes, the API document and the client contracts from your declarations. Its `handle` takes a `Request` and returns a `Response`. See [choose your level](https://github.com/xonava/xonava/blob/main/docs/guides/choose-your-level.md).

```ts
import { createApplication, type ApplicationRuntime } from "@xonava/adapters/http";
import type { CompiledEntityDefinition } from "@xonava/core/entity";

declare const runtime: ApplicationRuntime;
declare const people: CompiledEntityDefinition<any, any, any>;

const application = createApplication({ runtime, entities: { people: { definition: people, path: "/people" } } });

export default { fetch: application.handle };
```

### Bind compiled CRUD handlers to Hono

`handlers` is the result of `CRUD(definition, runtime)` from `@xonava/adapters/http`, where `definition` is a compiled `defineEntity()` result. Fastify and Express work the same way. See the [HTTP framework guide](https://github.com/xonava/xonava/blob/main/docs/typescript/http-adapters.md) for both.

```ts
import { Hono } from "hono";
import type { HttpCrudHandlers, HttpHandler } from "@xonava/adapters/http";
import { createHonoCrudApp, createHonoHandler } from "@xonava/adapters/hono";

declare const handlers: HttpCrudHandlers; // the result of CRUD(definition, runtime) from @xonava/adapters/http
declare const writeHandler: HttpHandler;  // for example from createMutationHandler()

const app = new Hono();
app.route("/people", createHonoCrudApp(handlers));
app.post("/action", createHonoHandler(writeHandler));

export default app;
```

### Create a PostgreSQL persistence provider

Register each entity with its Drizzle table and column map, then create the provider. The MySQL and D1 entry points follow the same shape. `defineDrizzleEntity(table, options)` from the same entry points derives the entity, its column map and default validation from the table and registers it in one call; see the [guide](https://github.com/xonava/xonava/blob/main/docs/guides/declare-an-entity-once.md). The hand-written registration looks like this:

```ts
import { drizzle } from "drizzle-orm/node-postgres";
import { pgTable, text, uuid } from "drizzle-orm/pg-core";
import { Pool } from "pg";
import type { EntityDescriptor } from "@xonava/core/persistence";
import { createDrizzlePersistenceProvider, DrizzleEntityRegistry } from "@xonava/adapters/drizzle-pg";

interface Person { id: string; name: string }

const people = pgTable("people", {
  id: uuid("id").primaryKey(),
  name: text("name").notNull(),
});

declare const person: EntityDescriptor<Person>; // from your entity definition

const registry = new DrizzleEntityRegistry().register(person, people, {
  id: people.id,
  name: people.name,
});

const db = drizzle(new Pool({ connectionString: process.env.DATABASE_URL }));
export const persistence = createDrizzlePersistenceProvider({ db, registry });
```

### Use the in-memory cache and rate-limit store

Useful for development and tests. They are scoped to one process.

```ts
import { InMemoryCacheAdapter, InMemoryRateLimitStore } from "@xonava/adapters/cache";
import { CacheService } from "@xonava/core/cache";
import { checkRateLimit } from "@xonava/core/rate-limit";

const cache = new CacheService({ adapter: new InMemoryCacheAdapter(), defaultTtlMs: 30_000 });
await cache.set("account:42", { enabled: true });

const decision = await checkRateLimit({
  store: new InMemoryRateLimitStore(),
  key: "tenant:t1:user:u1",
  limit: 100,
  windowMs: 60_000,
});
```

## Entry points

| Import | Purpose |
| --- | --- |
| `@xonava/adapters` | Deliberately small shared adapter surface |
| `@xonava/adapters/http` | HTTP parsing, handler, and error integration, including `CRUD()` |
| `@xonava/adapters/server` | Server-side composition and finalization |
| `@xonava/adapters/fastify` | Fastify 5 bindings for Fetch handlers and compiled CRUD routes |
| `@xonava/adapters/hono` | Hono 4 and 5 bindings for Fetch handlers and compiled CRUD routes |
| `@xonava/adapters/fetch` | Dependency-free Fetch router for Bun, Deno and Cloudflare Workers |
| `@xonava/adapters/openapi` | `generateOpenApiDocument`: an OpenAPI 3.1 document for the CRUD routes of compiled entity definitions and for routes declared with `defineRouteContract`; `diffOpenApiDocuments`, which classifies differences as breaking or additive |
| `@xonava/adapters/client` | `createCrudClient`: a typed Fetch client for the CRUD routes of compiled entity definitions, with automatic idempotency keys and `If-Match` versions; `createOperationClient`: the same for routes declared with `defineRouteContract` |
| `@xonava/adapters/next` | Next.js App Router route handlers (no `next` dependency) |
| `@xonava/adapters/express` | Express 5 bindings for Fetch handlers and compiled CRUD routes |
| `@xonava/adapters/drizzle-pg` | PostgreSQL persistence and durability implementation |
| `@xonava/adapters/drizzle-mysql` | MySQL persistence and durability implementation |
| `@xonava/adapters/drizzle-d1` | Cloudflare D1 persistence and durability implementation |
| `@xonava/adapters/libsql` | `createLibsqlDatabase`: a libSQL client as the database of `@xonava/adapters/drizzle-d1` and of `createD1SchemaMigrator` |
| `@xonava/adapters/drizzle-pg/schema`, `/drizzle-mysql/schema`, `/drizzle-d1/schema` | The framework tables as Drizzle schema objects, for drizzle-kit |
| `@xonava/adapters/cli` | The `xonava` command (`runCli`); the package `bin` is `xonava` |
| `@xonava/adapters/migrate` | Framework schema migrators for PostgreSQL, MySQL and D1, behind `xonava migrate` and `xonava doctor` (Node only) |
| `@xonava/adapters/opentelemetry` | `createOpenTelemetryTracing`: the core tracing port over `@opentelemetry/api` |
| `@xonava/adapters/openfeature` | OpenFeature bridges in both directions |
| `@xonava/adapters/cache` | Reference cache adapters and cache-backed rate-limit stores |
| `@xonava/adapters/storage` | Reference object storage |
| `@xonava/adapters/secrets` | Secret providers: environment, HashiCorp Vault, AWS Secrets Manager, and a cache ([guide](https://github.com/xonava/xonava/blob/main/docs/guides/secrets.md)) |

Only the paths in the package `exports` map are public. Do not deep-import `src` or `dist`.

## The `xonava` command

The package installs a `xonava` binary (`npx xonava --help`). `xonava migrate status` and `xonava migrate apply` report and apply the framework's own migrations (never your application's), `xonava doctor` checks a project's wiring, and `jobs`, `workflows` and `outbox` commands run operator actions through your own authorization. The commands load a config module that exports your composed application; the CLI never connects to a database itself. See the [CLI reference](https://github.com/xonava/xonava/blob/main/docs/reference/cli.md).

## Reference migrations

The package ships the reference DDL for each database under `node_modules/@xonava/adapters/migrations/<postgres|mysql|d1>/`. The files are numbered; apply them in order. They are copies of the migrations the `@xonava/testing` suites run against, byte-identical except MySQL `0001`, which omits the fixture's table resets (a repository check fails on any other difference and refuses `DROP TABLE` or `TRUNCATE` in a published file).

| Database | Files | Re-running |
| --- | --- | --- |
| PostgreSQL | `0001` to `0012` | Every file is idempotent and safe to re-run. `0002` holds a lock on `workflow_signals` while it backfills; `0008` builds the per-instance signal key under a lock on it. `0010` creates the job, job execution, schedule, idempotency receipt, audit, outbox and tag generation tables with `IF NOT EXISTS` (a table of yours under one of those names is left as it is) and drops the fixture key from `job_progress` to `j1_jobs`. `0011` is safe to re-run: its columns and the swap of the pending signal index are guarded. |
| MySQL | `0001` to `0014` | `0001` and `0007` are safe to re-run: the published copy omits the fixture's `DROP TABLE IF EXISTS` resets and creates every table with `IF NOT EXISTS` (the fixture copy keeps the drops so tests start clean). `0002`, `0004`, `0005`, the `scope_hash` statements of `0006` the `ALTER` of `0008` and the key swap of `0009` add columns or keys that MySQL cannot guard, so apply them once. `0012` adds columns and a key swap (the outbox `created_at` is backfilled once), so apply it once too. `0014` (child workflows) adds columns and keys, so apply it once. `0003` and the `MODIFY` statements of `0006` are safe to re-apply. |
| D1 | `0001` to `0013` | `0001`, `0003`, `0004`, `0006` and `0010` use `IF NOT EXISTS` and are safe to re-run (`0010` creates the job, job execution, schedule, idempotency receipt and assertion, audit, outbox and tag generation tables; a table of yours under one of those names is left as it is). `0002`, `0005`, the `ALTER` of `0007` the `ALTER` statements of `0011`, the `ALTER` of `0012` and the `ALTER` statements of `0013` (child workflows) add columns, which SQLite cannot guard, so apply them once. `0008` rebuilds `framework_workflow_signals` to change its key and keeps the old table as `framework_workflow_signals_before_0008` (drop it once you have checked the copy; the [Known limitations](../../docs/guides/upgrading.md#after-upgrading-past-d1-0008) show how); apply it once. |

The `@xonava/testing` fixtures guard the statements that cannot be re-run: the MySQL fixture applies `0002` only while `workflow_signals.seq` is missing, `0004` only while `jobs_partition_head_idx` is missing, `0005` only while `jobs.scope_key` is missing, `0008` only while `schedules.failure_count` is missing, `0009` only while `workflow_signals_id_idx` is missing, and the `scope_hash` statements of `0006` only while that column is missing. The D1 fixture treats a `duplicate column name` error on a file's first statement as already applied. A production migration tool must do the same (or record applied files) because the files themselves do not guard those statements.

The table, schema and column names in the files are fixture defaults (the PostgreSQL files use the schema `framework_test`). The store factories let you change them through their `schema`, `tables` and column-map options; rename them in the files you apply to match. Read [Known limitations](../../docs/guides/upgrading.md#apply-the-migrations-first) for which migrations are required.

The last file of each database (PostgreSQL and D1 `0006`, MySQL `0007`) creates `xonava_schema_version` with one row per applied reference migration; `assertPgFrameworkSchemaVersion`, `assertMySqlFrameworkSchemaVersion` and `assertD1FrameworkSchemaVersion` read it, and `create*FrameworkSchemaCheck` runs that as a startup check. A compiled plan that declares a datasource reaches READY only after that check passes: `await runtime.readyAfterStartupChecks({ startupChecks: [createPgFrameworkSchemaCheck(pool)] })` ([Schema version check](https://github.com/xonava/xonava/blob/main/docs/typescript/persistence.md#schema-version-check)). To manage the framework tables with drizzle-kit, import them from the `/schema` subpaths ([Managing the framework schema with drizzle-kit](https://github.com/xonava/xonava/blob/main/docs/typescript/persistence.md#managing-the-framework-schema-with-drizzle-kit)); the reference migrations remain the way to upgrade an existing database.

## Verification

Type checking alone does not show that a database adapter meets the contract. The adapters are verified by the integration, conformance, race, and crash suites in [`@xonava/testing`](https://github.com/xonava/xonava/tree/main/packages/testing), run against real databases. Apply the required migrations and review the deployment requirements in [Known limitations](https://github.com/xonava/xonava/blob/main/docs/KNOWN-LIMITATIONS.md) before you run this release.

## Documentation

- [Adapter model](https://github.com/xonava/xonava/blob/main/docs/architecture.md#adapter-model-and-framework-neutrality)
- [Persistence setup](https://github.com/xonava/xonava/blob/main/docs/guides/persistence-setup.md)
- [HTTP framework adapters](https://github.com/xonava/xonava/blob/main/docs/typescript/http-adapters.md)
- [Adapter authoring](https://github.com/xonava/xonava/blob/main/docs/typescript/adapter-authoring.md)
- [Writing and testing adapters](https://github.com/xonava/xonava/blob/main/docs/guides/writing-and-testing-adapters.md)
- [The `xonava` CLI](https://github.com/xonava/xonava/blob/main/docs/reference/cli.md)
- [Serve API docs and guard the contract](https://github.com/xonava/xonava/blob/main/docs/guides/serve-api-docs.md)
- [Public exports](https://github.com/xonava/xonava/blob/main/docs/reference/package-exports.md)

## License

[MIT](https://github.com/xonava/xonava/blob/main/LICENSE)
