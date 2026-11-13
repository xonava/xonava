# Roadmap

> This is a plan, not a commitment. Items move between releases as work and review show what they cost.
> Behaviour that ships is described by the [specification](spec/README.md) and the [changelog](../CHANGELOG.md),
> not by this page.

The work toward `0.4.0` ships as small `0.3.x` patches, one theme each. Under the
[versioning policy](governance.md#versioning) a `0.x` patch carries only fixes and backward-compatible additions,
so every item that can be additive ships in a patch. `0.4.0` then contains only the changes that break.

## Goals for 0.4

1. **Declare an entity once.** Today an entity is declared as a TypeScript type, validation schemas, entity
   `fields`, a Drizzle table and a registry column map.
2. **Reach more runtimes.** The handlers are already Fetch-based; ship the thin bindings.
3. **Bound the framework tables.** Outbox, inbox, idempotency, audit and job history need retention.
4. **Make authorization inspectable.** Show why a request was allowed, denied or narrowed.
5. **Manage the framework schema with standard tooling.** Export the framework tables as Drizzle schema.

## Releases

| Release | Theme | Contents | Breaking |
|---|---|---|---|
| 0.3.2 | Small additions | Standard Schema validators; a plain Fetch router for Bun, Deno and Cloudflare Workers; a Next.js App Router binding | No |
| 0.3.3 | Retention and explain | Pruning for outbox, inbox, idempotency, job history and audit; `explain()` for authorization decisions and policy test helpers in `@xonava/testing` | No |
| 0.3.4 | Declare once | `defineDrizzleEntity(table, options)` for PostgreSQL, MySQL and D1, proven equal to the hand-written definition | No |
| 0.3.5 | Framework schema | Framework tables exported as Drizzle schema; a schema version table and an opt-in startup check | No |
| 0.4.0 | Breaking changes only | The schema version check becomes mandatory (done: a plan with a datasource reaches READY only after it passes); schedule backoff counts consecutive failures (new column, migration on every database) | Yes |

A starter (`npm create xonava`) would be a fourth package and change the lockstep rule in
[governance](governance.md#versioning), so it waits for a separate decision after `0.4.0`.

## Rules for every release

- **One theme per release**, on its own branch, merged through `dev` into `main`.
- **No parallel paths.** A new entry point reuses the existing validation, authorization and concurrency code. It
  never re-implements them.
- **Tests that prove behaviour**, not only types: unit and contract tests, a differential or conformance test when a
  new path must agree with an existing one, and mutation testing of the changed modules at or above the
  [mutation gate](../packages/adapters/stryker.config.mjs). New modules join a slice in `.github/mutation-slices.json`.
- **No compatibility aliases or silent fallbacks**, as [governance](governance.md#compatibility-and-versioning) requires.
- **Release evidence.** A patch changeset, the API manifest and [export reference](reference/package-exports.md)
  updated, [known limitations](KNOWN-LIMITATIONS.md) updated, and a green release check on PostgreSQL, MySQL and D1.

## After 0.4

Ordered by how much each closes the gap with comparable frameworks while keeping the guarantees:

- **API surface.** OpenAPI generated from `CRUD()`, checked against handler behaviour; a typed Fetch client that sends
  versions and idempotency keys; relations with authorized includes.
- **Durability.** Savepoints, persistence codecs, child workflows, continue-as-new, workflow versioning, a tracer
  interface with an OpenTelemetry adapter, and an operations CLI for jobs, workflows and the outbox.
- **Differentiators.** Authorized live queries fed by the outbox, PostgreSQL row-level security generated from ABAC
  policies, a libSQL adapter, compiled predicates and indexed policy bundles with published benchmarks.
- **1.0.** Frozen persistence schemas and wire formats, API reports in CI, an external review of the ABAC compiler,
  and migration guides.

Out of scope: a content admin UI, an ORM, MongoDB, and GraphQL before OpenAPI.
