# Xonava

**A TypeScript server framework built from a language-neutral specification, with PostgreSQL, MySQL and Cloudflare D1 behaving the same way.**

[![@xonava/core](https://img.shields.io/npm/v/@xonava/core?label=%40xonava%2Fcore)](https://www.npmjs.com/package/@xonava/core)
[![@xonava/adapters](https://img.shields.io/npm/v/@xonava/adapters?label=%40xonava%2Fadapters)](https://www.npmjs.com/package/@xonava/adapters)
[![@xonava/testing](https://img.shields.io/npm/v/@xonava/testing?label=%40xonava%2Ftesting)](https://www.npmjs.com/package/@xonava/testing)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![node >=22](https://img.shields.io/badge/node-%3E%3D22-339933)](https://nodejs.org)
[![status: experimental](https://img.shields.io/badge/status-experimental-orange)](docs/KNOWN-LIMITATIONS.md)

Xonava gives backend services the parts that are tedious to get right: entities with tenant scoping and optimistic concurrency, authorization enforced inside queries, transactions, transactional outbox and inbox events, durable jobs, schedules and workflows, caching, rate limiting and resilience. Every route is described by an OpenAPI 3.1 document and a typed client, and the `xonava` command applies the framework's migrations and operates jobs, workflows and the outbox. Each capability is a separate subpath of `@xonava/core`, which has no runtime dependencies, so you import only what you use and add the rest later. Reference adapters connect the contracts to PostgreSQL, MySQL, Cloudflare D1, Express, Fastify and Hono. Xonava is open source under the MIT licence and published to npmjs.org with provenance. The packages are native ES modules and require Node.js 22 or later.

> **Experimental.** Xonava is in its `0.x` series. APIs, persistence schemas and wire formats may change in any minor release before `1.0.0`. The framework's own tables are applied with `xonava migrate`; your application's tables remain yours. Read [Known limitations](docs/KNOWN-LIMITATIONS.md) before adopting it.

## Why Xonava

- **Use one capability or all of them.** `@xonava/core` has zero runtime dependencies. Capabilities live on subpaths such as `@xonava/core/cache` and `@xonava/core/workflow`, need no global container or import-time registration, and tree-shake independently. The root export is deliberately small.
- **Specification first.** Semantics are written in a [language-neutral specification](docs/spec/README.md) with a separate [TypeScript profile](docs/typescript/README.md). When prose and behavior disagree, the disagreement is treated as a defect.
- **The same behavior on three databases.** PostgreSQL, MySQL 8 and Cloudflare D1 are covered by integration, conformance, race and crash/replay suites. Differential suites compare each adapter's SQL compilation, ordering and keyset pagination with core's reference evaluator. Intentional differences, such as D1 having no interactive transactions, are [documented](docs/KNOWN-LIMITATIONS.md).
- **Authorization inside the query.** ABAC policies compile into query predicates and field allowlists, so fields a caller cannot read are also not filterable, sortable or searchable. Writes are checked against the pre-image and the post-image.
- **Durable side effects.** Events are appended to a transactional outbox in the business transaction. Consumers use an inbox and fenced claims. Jobs, schedules and workflows are stored in your database, with bounded retries, leases, durable timers and idempotent, buffered signals. Exactly-once delivery to external systems is not assumed.
- **Operations with explicit guarantees.** An operation declares its kind, validation, authorization, atomicity and budget. Optimistic concurrency, idempotency keys and audit records are part of the contract rather than conventions.
- **Every route described and typed.** CRUD routes, custom operations and hand-written endpoints declared with route contracts produce one OpenAPI 3.1 document, a typed Fetch client (`createCrudClient`, `createOperationClient`) and served API docs, with a breaking-change check against the base branch. Public reads are opt-in, with an explicit anonymous policy.
- **Refusals that say what to change.** Every refusal names what was refused, why, and a `Fix:` remedy (`error.remedy`).
- **Resilience primitives.** Rate limiting, quota contracts, jittered and abortable retry, a circuit breaker and a bulkhead.
- **Bring your own HTTP framework.** Handlers are Fetch-based. Thin bindings mount them on Express 5, Fastify 5 or Hono 4 or 5 without changing authorization, validation or concurrency behavior.

## Install

Requires Node.js 22 or later.

```sh
# Core contracts and semantics only
npm install @xonava/core

# PostgreSQL
npm install @xonava/core @xonava/adapters drizzle-orm pg

# MySQL 8
npm install @xonava/core @xonava/adapters drizzle-orm mysql2

# Cloudflare D1 (the D1 binding comes from the Workers runtime)
npm install @xonava/core @xonava/adapters drizzle-orm

# libSQL (a local file or a server), with the D1 stores
npm install @xonava/core @xonava/adapters drizzle-orm @libsql/client

# HTTP framework bindings: install the one you use
npm install hono          # or: fastify, or: express @types/express

# Conformance suites for your own adapters or tests
npm install -D @xonava/testing vitest
```

The packages come from npmjs.org: no token and no `.npmrc` are needed.

`drizzle-orm` is a required peer dependency of `@xonava/adapters`. `pg`, `mysql2`, `express`, `fastify`, `hono` and the matching `@types` packages are optional peers: install only the ones you use.

## Quick start

This defines a tenant-scoped entity, backs it with PostgreSQL, and serves list, detail, create, update and delete routes with Hono. It uses the PostgreSQL install above plus `npm install hono`. The table must exist; the reference DDL ships in `@xonava/adapters` under `migrations/<postgres|mysql|d1>/` (see its README for the apply order and which files are safe to re-run).

**1. Declare the entity once.** `defineDrizzleEntity` reads the Drizzle table and derives the entity fields, the primary key, the tenant field (`tenantId`), the version field (`version`; routes that update or delete require one, for optimistic concurrency), the registry entry, and strict create and update bodies from the writable columns. Pass `validation` with [Zod](https://zod.dev) or any [Standard Schema](https://standardschema.dev) (Valibot, ArkType) to replace the derived bodies. The MySQL and D1 entry points export the same function; see [declare an entity once](docs/guides/declare-an-entity-once.md) for every rule and for the hand-written form.

```ts
import { integer, pgTable, text } from "drizzle-orm/pg-core";
import { DrizzleEntityRegistry, defineDrizzleEntity } from "@xonava/adapters/drizzle-pg";

export const projectTable = pgTable("projects", {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  name: text("name").notNull(),
  version: integer("version").notNull(),
});

export const registry = new DrizzleEntityRegistry();

export const projects = defineDrizzleEntity(projectTable, {
  registry,
  moduleKey: "tenant.projects",
  entity: { name: "project" },
  entityScope: { kind: "tenant" },
  policy: { customCapabilityKey: "projects" },
}).definition;
```

**2. Create a persistence provider.**

```ts
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { assertPgFrameworkSchemaVersion, createDrizzlePersistenceProvider } from "@xonava/adapters/drizzle-pg";
import { registry } from "./entity.js";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
// Refuses to start against a database without the reference migrations (recorded in xonava_schema_version).
await assertPgFrameworkSchemaVersion(pool);
export const persistence = createDrizzlePersistenceProvider({ db: drizzle(pool), registry });
```

An application that compiles a plan with `@xonava/core/bootstrap` runs the same check as a startup check: a plan that declares a datasource reaches READY only through `readyAfterStartupChecks({ startupChecks: [createPgFrameworkSchemaCheck(pool)] })` (see [Schema version check](docs/typescript/persistence.md#schema-version-check)).

**3. Mount the routes.**

```ts
import { Hono } from "hono";
import { CRUD, type CrudRuntime } from "@xonava/adapters/http";
import { createHonoCrudApp } from "@xonava/adapters/hono";
import { projects } from "./entity.js";
import { persistence } from "./persistence.js";

// Trusted-boundary wiring you own: session and scope resolution, CSRF, ABAC bundles, cache.
declare const rest: Omit<CrudRuntime, "createPersistence">;

const handlers = CRUD(projects, { ...rest, createPersistence: () => persistence });

const app = new Hono();
app.route("/projects", createHonoCrudApp(handlers));

export default app;
```

`rest` is the part Xonava deliberately does not guess: who the caller is, which tenant they act for, and which policies apply. See [HTTP framework adapters](docs/typescript/http-adapters.md) for the runtime contract, and the same page for Fastify and Express.

**Capabilities also work alone.** Each one takes the implementation it needs as an argument:

```ts
import { CacheService, type CacheAdapter } from "@xonava/core/cache";
import { checkRateLimit, type AtomicRateLimitStore } from "@xonava/core/rate-limit";

declare const adapter: CacheAdapter;
declare const store: AtomicRateLimitStore;

const cache = new CacheService({ adapter, defaultTtlMs: 30_000 });
await cache.set("account:42", { enabled: true });
const account = await cache.get<{ enabled: boolean }>("account:42");

const decision = await checkRateLimit({ store, key: "tenant:t1:user:u1", limit: 100, windowMs: 60_000 });
```

For custom business logic, declare an operation with `createOperation` and run it with `runOperation`; see [create an operation](docs/guides/create-an-operation.md).

## Standalone application

An application with one deployment and no tenants uses the platform scope. The entity has no tenant column, and the route's fixed scope plan, an optional `scopeFilter` and ABAC isolate it; see the [standalone application guide](docs/guides/standalone-application.md) for the routes, policy, jobs and workflows. This block is compiled and run by the documentation-example test; `MODULE_KEY` and the `Announcement` row type are defined in the guide.

```ts
const body = z.object({ title: z.string().min(1).max(200), region: z.string().min(1), priority: z.number().int() }).strict()
const patch = body.partial()

export const announcements = defineEntity<Announcement, z.infer<typeof body>, z.infer<typeof patch>, Announcement, Announcement>({
  moduleKey: MODULE_KEY,
  entity: {
    name: "announcement",
    primaryKey: "id",
    versionField: "version",
    fields: {
      id: { type: "uuid" },
      title: { type: "string" },
      region: { type: "string" },
      priority: { type: "number" },
      version: { type: "number" },
    },
  },
  // One deployment, no tenants: the row has no tenant or application column.
  entityScope: { kind: "platform", acknowledged: true },
  policy: { customCapabilityKey: "announcements" },
  cache: false,
  audit: false,
  validation: {
    idParams: z.object({ id: z.string().uuid() }).strict(),
    createBody: body,
    updateBody: patch,
  },
})
```

## Packages

| Package | Contents |
| --- | --- |
| [`@xonava/core`](https://www.npmjs.com/package/@xonava/core) ([README](packages/core/README.md)) | Capability contracts and semantics. No runtime dependencies. |
| [`@xonava/adapters`](https://www.npmjs.com/package/@xonava/adapters) ([README](packages/adapters/README.md)) | PostgreSQL, MySQL and D1 persistence through Drizzle, Express, Fastify and Hono bindings, cache and object storage. |
| [`@xonava/testing`](https://www.npmjs.com/package/@xonava/testing) ([README](packages/testing/README.md)) | Contract and conformance suites for repositories, persistence providers, caches, predicates and ABAC. |

## Capabilities

Every row is an import path of `@xonava/core`. The [export reference](docs/reference/package-exports.md) lists the full surface, and the [capability catalog](docs/reference/capabilities.md) maps each one to its specification and conformance suite.

| Area | Subpaths |
| --- | --- |
| Domain, entities, queries, persistence | `domain` (errors, principals, predicates, ABAC), `entity` (definitions, scope, lifecycle), `query` (plans, budgets, cursors, search), `persistence` (providers, repositories, bulk and streaming, durable codecs, read sources) |
| Operations, transactions | `operation` (operations, services, budgets, deadlines, savepoints), `aggregate` (consistency boundaries across entities), `admin` (operator actions behind the `xonava` CLI) |
| Events, execution | `events` (outbox, inbox, audit, idempotency, leases), `workflow` (state machine, timers, signals, compensation), `execution` (jobs and schedules) |
| Protection | `cache`, `rate-limit`, `resilience` (retry, circuit breaker, bulkhead), `quota` |
| Security, operations support | `abac` (permissions on their own), `security` (scope resolution, authorized plans), `secrets`, `feature-flags`, `health`, `telemetry` |
| Data and time | `temporal` (revisions, point-in-time), `sequence` (scoped numbering), `business-calendar`, `live` (signals to connected clients), `notifications` (inbox, preferences, channels), `serialization` (canonical JSON, codecs), `storage` and `object-store` (attachments, objects) |
| Modeling and wiring | `rules` (versioned, effective-dated), `read-model`, `bootstrap` (readiness and runtime plan), `kernel` (validation, clocks) |

## Supported backends

| Kind | Supported | Import |
| --- | --- | --- |
| Database | PostgreSQL | `@xonava/adapters/drizzle-pg` |
| Database | MySQL 8 | `@xonava/adapters/drizzle-mysql` |
| Database | Cloudflare D1 | `@xonava/adapters/drizzle-d1` |
| Database | libSQL: a local file; a server is supported but not yet proven ([guide](docs/guides/libsql.md)) | `@xonava/adapters/libsql` with `@xonava/adapters/drizzle-d1` |
| HTTP framework | Express 5 | `@xonava/adapters/express` |
| HTTP framework | Fastify 5 | `@xonava/adapters/fastify` |
| HTTP framework | Hono 4 and 5 | `@xonava/adapters/hono` |
| HTTP runtime | Fetch (Bun, Deno, Workers) | `@xonava/adapters/fetch` |
| HTTP framework | Next.js App Router | `@xonava/adapters/next` |
| API description | OpenAPI 3.1 document, typed client | `@xonava/adapters/openapi`, `@xonava/adapters/client` |
| Operations | `xonava migrate`, `xonava doctor` and operator commands | `@xonava/adapters/cli`, `@xonava/adapters/migrate` (bin `xonava`) |
| Observability, flags | OpenTelemetry tracing, OpenFeature | `@xonava/adapters/opentelemetry`, `@xonava/adapters/openfeature` |
| Cache, storage | Reference adapters | `@xonava/adapters/cache`, `@xonava/adapters/storage` |

Typechecking an adapter does not show that it meets the contract. Behavior is checked by the suites in [`@xonava/testing`](packages/testing/README.md); see [persistence setup](docs/guides/persistence-setup.md) and [CONTRIBUTING.md](CONTRIBUTING.md).

## Documentation

- [Documentation index](docs/README.md)
- [Installing the packages](docs/guides/installing.md) from npmjs.org, with the peer dependencies by adapter
- [Getting started](docs/guides/getting-started.md): an empty folder to a tested API, with [two runnable examples](examples/README.md) (Hono on PostgreSQL, and a Cloudflare Worker on D1); see also [choose your level](docs/guides/choose-your-level.md), [use one domain on its own](docs/guides/use-one-domain.md) and [permissions on their own](docs/guides/permissions-on-their-own.md)
- [Architecture overview](docs/architecture.md) and [principles](docs/architecture.md#principles)
- [Specification](docs/spec/README.md) and [TypeScript profile](docs/typescript/README.md)
- Guides: [upgrading](docs/guides/upgrading.md), [custom endpoints](docs/guides/custom-endpoints.md), [persistence setup](docs/guides/persistence-setup.md), [events, jobs and workflows](docs/guides/events-and-workflows.md), [create an operation](docs/guides/create-an-operation.md), [transactions and OCC](docs/guides/transactions-and-occ.md), [understanding errors](docs/guides/understanding-errors.md), [ownership for non-staff users](docs/guides/ownership.md), [standalone applications](docs/guides/standalone-application.md), [durable uploads](docs/guides/durable-uploads.md), [supporting reads](docs/guides/supporting-reads.md), [declare route contracts](docs/guides/declare-route-contracts.md), [serve a public read](docs/guides/serve-a-public-read.md), [page a list and choose its total](docs/guides/list-pagination-and-totals.md), [serve API docs and guard the contract](docs/guides/serve-api-docs.md), [secrets providers](docs/guides/secrets.md), [field encryption](docs/guides/field-encryption.md), [approvals](docs/guides/approvals.md), [graceful shutdown](docs/guides/graceful-shutdown.md), [scaling to several processes](docs/guides/scaling.md)
- Reference: [public exports](docs/reference/package-exports.md), [capability catalog](docs/reference/capabilities.md), [the `xonava` CLI](docs/reference/cli.md), [errors](docs/reference/errors.md), [how releases are checked](docs/guides/release-checks.md)
- [Compatibility and versioning policy](docs/governance.md#compatibility-and-versioning)
- [Roadmap](docs/ROADMAP.md)

## Project status

Xonava is experimental. The current release has passed its core, API and architecture gates and the PostgreSQL, MySQL and D1 integration, conformance, race and crash/replay suites. That evidence comes from local multi-backend runs and does not cover your production topology, custom adapters or your own policies; see [how releases are checked](docs/guides/release-checks.md).

Before deploying, read [Known limitations](docs/KNOWN-LIMITATIONS.md) and the [upgrading guide](docs/guides/upgrading.md), which lists the required database migrations and the upgrade steps for each version. Known limitations also covers the MySQL UTC session requirement and accepted differences between databases. Notable changes are in the [changelog](CHANGELOG.md). Until `1.0.0`, pin exact versions: a `0.x` minor release may contain breaking changes. 0.10 (performance, tooling and data security) is released. The next planned release is 0.11: approvals, data governance, webhooks, machine identity, and bulk import and export. 0.x minors continue after that, and `1.0` is not scheduled. See the [roadmap](docs/ROADMAP.md).

## Contributing

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) for setup, the build and test commands, and the database suites, and the [architecture rules](docs/architecture.md#contributor-rules) for where code belongs. Branch from `dev` and open pull requests against `dev`, not `main`. Participation is governed by the [Code of Conduct](CODE_OF_CONDUCT.md).

## Security

Report vulnerabilities privately, not in public issues. See [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE) © Suriyaprakash Somu
