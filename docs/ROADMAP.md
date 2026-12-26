# Roadmap

> This is a plan, not a commitment. Items move between releases as work and review show what they cost.
> Behaviour that ships is described by the [specification](spec/README.md) and the [changelog](../CHANGELOG.md),
> not by this page.

Work ships as small patches, one theme each. Under the [versioning policy](governance.md#versioning) a `0.x` patch
carries only fixes and backward-compatible additions, so every item that can be additive ships in a patch, usually
behind an opt-in. The next minor release then contains only the changes that break, mostly turning those opt-ins
into the default.

**Pace.** There is no date for `1.0` and no hurry toward it. A release ships when every theme in it is finished and proven,
not on a schedule. Each theme lands through its own branches into `dev`, each with its tests, mutation scores and
database runs green, and a pause after each minor release to let the defaults settle before the next one starts. `0.x` minors can keep coming for
as long as the core still has gaps; `1.0` is a decision taken once the list below is empty, not a target.

## Direction: core is the specification

Xonava's product is the semantics that `@xonava/core` enforces, not its adapter collection. Adapters translate those
semantics to a provider; they never weaken them. The goal for the next releases is one rule, applied to every core
capability:

> Inside a protected Xonava execution path, every value that decides authority or correctness is created by core,
> attenuated by core, or verified by core before it can influence a protected effect.

Core already does this for the main operation path: authorization plans and verified scopes are registered in
module-private `WeakSet`s and cannot be forged by a cast, tenant-scoped providers are runtime-branded, plans rewrite
repository predicates and writable fields, post-images are checked, dynamic facts are re-validated before commit,
versioned writes require an expected version, and mutations require authorization and atomicity. The remaining work
is to carry the same discipline through every secondary path (replay, raw access, jobs, workflows, atomic batch,
durable events) so none of them is a weaker route around it.

What core cannot do is make an untrusted adapter, a raw SQL client or a database administrator trustworthy. Adapter
trust is therefore earned through conformance evidence, not declared.

## Done

| Release | Theme | Contents | Breaking |
|---|---|---|---|
| 0.3.2 | Small additions | Standard Schema validators; a Fetch router for Bun, Deno and Cloudflare Workers; a Next.js App Router binding | No |
| 0.3.3 | Retention and explain | Pruning for outbox, inbox, idempotency, job history and audit; `explain()` for authorization decisions and policy test helpers | No |
| 0.3.4 | Declare once | `defineDrizzleEntity(table, options)` for PostgreSQL, MySQL and D1, proven equal to the hand-written definition | No |
| 0.3.5 | Framework schema | Framework tables exported as Drizzle schema; a schema version table and an opt-in startup check | No |
| 0.4.0 | Breaking changes only | The schema version check is mandatory; schedule backoff counts consecutive failures | Yes |

## Next: core hardening (0.4.1–0.4.5, then 0.5.0)

Each gap below was checked against the code or [known limitations](KNOWN-LIMITATIONS.md); the evidence column says
where.

### 0.4.1 — Authority you cannot forget or forge

| Item | Gap today (evidence) | Change |
|---|---|---|
| Mandatory mutation authority | An authorizer returning `{ allowed: true }` without a plan gets no row or field constraint (`authorizationPlanEnforcement.ts`: no plan returns `undefined`). Absence means full authority. | Add `createUnrestrictedMutationPlan({ identity, scope, writableFields })`, a core-issued plan for deliberately unconstrained mutations, and an opt-in strict mode in which an allowed mutation without a plan fails. |
| Core-issued replay grant | `InboxPort.replay()` takes `authorized: true`, a boolean any caller can pass. | `issueReplayGrant(plan, target)` returns a `WeakSet`-registered `ReplayGrant`; adapters accept the grant. The boolean stays, deprecated, until 0.5.0. |
| Raw persistence behind a runtime grant | `InfrastructureRawDataAccessCapability` is a structural object. | Raw access opens only with a core-issued grant bound to one datasource; no operation context exposes the factory. |

Tests: a plain object, a spread copy, a JSON round trip and a cast of every grant or plan fail; only the issued
object works.

### 0.4.2 — Correctness edges

| Item | Gap today (evidence) | Change |
|---|---|---|
| Calendar dates | A server-written `Date` that is not UTC midnight is evaluated as an instant and can slip past a date-equality deny (known limitations, "Date fields on write"). | Opt-in strict `date` fields (`strictDate: true`): accept only a real `YYYY-MM-DD` string and reject anything else, including every `Date`, before authorization. (A `Date` is rejected because drivers serialize it in local time, so storage could write a different day.) |
| Whole-operation retry | MySQL first sequence allocation can deadlock and callers must retry the transaction themselves (known limitations). | `transaction: { isolation, retry: { maxAttempts, on: ["deadlock", "serialization_failure"], backoff } }` on an operation; the whole attempt, including reads and outbox staging, is replayed, never a single statement. |
| Classified driver errors | Any non-framework error that escapes a transaction becomes a `PersistenceError` with driver detail removed (known limitations, "Driver errors"), so callers cannot tell a deadlock from a constraint failure. | A stable, detail-free classification on `PersistenceError` (`deadlock`, `serialization_failure`, `lock_timeout`, `unique_violation`, `unknown`) from every adapter; the retry policy above uses it. |
| Nested atomicity contract | Nested operations join the parent; a failed child fails the parent; no savepoints (known limitations). | State `abort-parent` as the explicit, tested invariant (a nested operation can never commit on its own). Savepoints come later as an opt-in mode that providers without them (D1) refuse at construction. |
| Operation ordering as a contract | The order idempotency reservation → transaction → pre-image authorization → mutation → post-image check → audit/outbox → commit → post-commit effects → idempotency finalize is implemented but not specified. | Specify it in `docs/spec`, and add crash tests that kill the process after each boundary on every database. |

### 0.4.3 — Durable execution

| Item | Gap today (evidence) | Change |
|---|---|---|
| Durable authority for deferred work | Events carry `DurableAuthorityProvenanceV1`; jobs and workflows carry scope but no equivalent provenance. | One versioned `DurableExecutionAuthorityV1` (identity provenance, scope, causation, basis, issued-at, revalidation policy, definition version) on jobs, workflows, schedules and replay. A worker never runs on ambient privileges. |
| Durable outbox provenance at construction | `NewOutboxRecord.provenance` is optional; publication later fails without it. | A durable record type that requires provenance, separate from an explicitly internal record. |
| Workflow signal scope | Signal identifiers are deduplicated across all instances and tenants; a reused id on another instance is silently dropped (known limitations). | Per-instance signal identity (new unique key and migration); global dedupe only on explicit request. |
| Job reservation versus start | A claimed job can lose its lease before it starts, and its attempt was already counted at claim time (known limitations). | Split reserve from start: the attempt counts at start; a reservation that expires spends nothing. |
| Terminal job history | Dead-lettering an exhausted claim is a separate statement and writes no history (known limitations). | Every terminal transition writes its history atomically, or the store advertises that it cannot. |

### 0.4.4 — Adapter trust and inspectability

| Item | Gap today (evidence) | Change |
|---|---|---|
| Certified capabilities | Execution capabilities already distinguish `proven`, `experimental` and `unsupported`; custom adapters are outside certification. | Capability evidence produced by the `@xonava/testing` conformance profiles and checked at startup; operations that need transactions, OCC, tenant predicates or fenced leases refuse a provider without it. |
| Predicate push-down as a security capability | When a projection omits predicate fields, core cannot recheck the row and trusts the database filter. | Adversarial predicate vectors (`NOT`, null logic, Unicode, temporal, numeric bounds, projection) as part of certification. |
| Invariant manifest | An operation's guarantees are spread across its definition. | A compiled, machine-readable manifest per operation (authorization, tenant scope, transaction, OCC, idempotency, audit, effects, required capabilities) that bootstrap and tests can check. |
| Query-plan explain | `explain()` covers decisions, not the repository plan. | `explainAuthorizationPlan()`: the normalized predicate, the allowed fields and which policy produced each restriction. |

### 0.4.5 — Close the remaining known limitations

| Item | Gap today (evidence) | Change |
|---|---|---|
| Reference migrations for every framework table | PostgreSQL and D1 ship no migrations for jobs, job executions, schedules, idempotency, outbox and audit; applications declare them (known limitations, "Framework schema in drizzle-kit"). MySQL ships them all. | **Shipped.** Reference migrations and Drizzle schema exports for those tables on PostgreSQL and D1, proven equal to what the stores expect, as for MySQL. |
| Schema check beyond READY | `CRUD()` handlers and plain stores have no READY state and never run the check; one passed check satisfies a plan with several datasources; only migration ids are compared, not columns (known limitations). | **Shipped.** One check per datasource (`framework-schema-version:<key>`), a memoized `schemaGuard` that `CRUD()` and the Drizzle stores take, and an opt-in column comparison against the shipped schema. |
| One bad schedule row stalls a batch | A schedule whose `scope` is missing or invalid makes `claimDueSchedules` throw; the other schedules in the batch wait for their leases to expire (known limitations, "Unknown schedule scope"). | **Shipped.** Quarantine the bad row (mark it, release its lease, report it) and return the rest of the batch. |
| Pending receipts of ended workflows | Pending signal receipts of an instance that becomes terminal or is cancelled are kept forever (known limitations). | **Shipped.** Close them when the instance ends, and prune them with the other delivery records. |
| D1 job-progress retention | D1 job-progress rows are never pruned (known limitations, "Retention is manual"). | **Shipped.** A D1 job-progress prune, which needs the job status the fence table lacks. |
| Retention runs itself | Nothing calls `prune`; applications must schedule it (known limitations). | **Shipped.** An opt-in retention runner on the existing schedule machinery that calls every configured `prune` with bounded batches and reports what it deleted. |

After 0.4.5, what remains in [known limitations](KNOWN-LIMITATIONS.md) is either a provider fact (D1 has no interactive
transactions, PostgreSQL `text` cannot hold U+0000, MySQL timeouts work through session limits), an operational
requirement (migration order, rolling deployment, the MySQL session time zone), or a deliberate fail-closed choice
(cloned trusted scopes are charged to the caller, the in-memory rate limiter refuses when full). Those stay
documented; they are not defects.

### 0.5.0 — Breaking changes only

The opt-ins above become the default: strict mutation authority, the `authorized: true` replay boolean removed,
durable outbox provenance required, strict `date` fields (`strictDate` defaults to true; `strictDate: false` opts out), attempts counted at start, and
read operations declaring `exposure: "internal" | "protected" | "public"`, where `protected` requires authorization
and `public` must be declared rather than implied by a missing authorizer. The older `tenant:N:` idempotency scope
encoding is removed; only `fscope:v1:` remains, with `migrateLegacyIdempotencyScopes` for stored keys and a startup check that refuses readiness until it has run. Per-instance signal ids are already
the default since 0.4.3, so 0.5.0 changes nothing for them.

**Shipped** in 0.5.0 (2026-12-02); 0.5.1 fixed tenant-scoped CRUD writes against the real idempotency store on PostgreSQL and MySQL.

## Rules for every release

- **One theme per branch.** A release may combine several themes; each theme lands through its own branches into `dev`, and the release ships only when every theme in it is finished and proven.
- **No parallel paths.** A new entry point reuses the existing validation, authorization and concurrency code. It
  never re-implements them.
- **Fail closed.** A new capability that cannot prove its guarantee refuses to run; it never degrades silently.
- **Tests that prove behaviour**, not only types: unit and contract tests, a differential or conformance test when a
  new path must agree with an existing one, adversarial tests for every grant (forged, copied, cast), and mutation
  testing of the changed modules at or above the [mutation gate](../packages/adapters/stryker.config.mjs). New modules
  join a slice in `.github/mutation-slices.json`.
- **No compatibility aliases or silent fallbacks**, as [governance](governance.md#compatibility-and-versioning) requires.
  A deprecated path lives for one minor release at most.
- **Release evidence.** A changeset, the API manifest and [export reference](reference/package-exports.md) updated,
  [known limitations](KNOWN-LIMITATIONS.md) updated, and a green release check on PostgreSQL, MySQL and D1.
- **Publish what users receive.** A merged PR that changes what npm delivers (package code, types, a package README,
  the `xonava` command) is released as a patch right away; changes to CI, tests or repository docs ride with the next
  release.
- **The publish runs the full release check again**, with fresh differential seeds, even right after the release PR's
  own checks passed. A second run explores cases the first did not (0.8.2's caught a reference-model tie that way). This
  stays until `1.0`.

## 0.6.0 — Execution contract

Four themes (atomic batch with authorization, composition, OpenTelemetry, and OpenAPI with a typed client) change
the same ports and the same execution path, so they are done together and the port interfaces change once.
Composition takes two rows below: deadlines and cancellation, then idempotency policy and fencing.

**Shipped** in 0.6.0 (2026-12-02). Idempotency stays outside the fencing abstraction: its tokens bind a request fingerprint, not a lease owner.

| Theme | Today | 0.6.0 |
|---|---|---|
| **Atomic batch with authorization** | Atomic-batch commands are opaque; under strict mutation authority they run only with `unconstrainedCommands: true` and refuse every plan, so D1 CRUD writes are not checked against a plan's writable fields. | A semantic batch command set (insert, conditional update, conditional delete, audit, outbox, idempotency commit, cache generation) that core checks against the mutation plan's row predicates and writable fields and adapters translate; `unconstrainedCommands` is removed (done in 0.6.0); conformance evidence proves each adapter's translation. |
| **Deadlines and cancellation on every port** | Deadlines and `AbortSignal` reach the operation pipeline but not every I/O port. | Every I/O port (persistence, cache, idempotency, outbox, job, workflow, inbox, schedule, lease) accepts a deadline and `AbortSignal`; an expired deadline fails before the I/O starts. |
| **Idempotency policy and one fencing abstraction** | Idempotency is transport-level (HTTP header); jobs, workflows, inbox, schedules and leases each fence their own way. | Operations declare `idempotency` as `required`, `derived` or `forbidden`; one fencing token type and check is shared by jobs, workflows, inbox, schedules and leases. |
| **OpenTelemetry bridge** | Logs only. | An optional bridge emitting operation, transaction, authorization, outbox, job and workflow spans with low-cardinality attributes; W3C trace context is carried through outbox messages; there is no hard OpenTelemetry dependency in core. |
| **OpenAPI and typed client** | None. | OpenAPI generated from `CRUD()` and checked against handler behaviour by tests; a typed Fetch client that sends versions and idempotency keys according to the operation's policy. |

## 0.7.0 — Composition and operability

Five themes, each additive behind an opt-in in a `0.6.x` patch where it can be, with the defaults flipped in 0.7.0.

**Shipped** in 0.7.0 (2026-12-11), with strict effect typing on by default, `bounded-stale` reads over HTTP, typed include results in the client, and operator actions on D1. On D1, `workflows.cancel` and the three cross-table prunes stay refused (known limitations).

| Theme | Today | 0.7.0 |
|---|---|---|
| **Read consistency classes** | Read models declare `strong` or a source list; an operation cannot state what staleness it accepts, and nothing checks that a replica read is inside a bound. | Reads declare `strong`, `transaction`, `bounded-stale` (with a maximum lag) or `eventual`; core picks the source and fails closed when no source can prove the class. |
| **Retry-safe versus commit-only effects** | Effects are collected per attempt; whether an effect may run again on a transaction retry is a convention. | Each effect is typed `retry-safe` or `commit-only`; a commit-only effect issued inside a retryable attempt is deferred to commit or refused, never run twice. Ships in a 0.6.x patch as the opt-in `strictEffectTyping`; 0.7.0 turns it on. |
| **Relations with authorized includes** | Reads return one entity; related rows need a second operation with its own authorization. | Declared relations and `include` on reads; each included entity is authorized by its own policy and plan, with query budgets counted across the include tree ([spec](spec/relations.md)). |
| **Operations CLI** | Jobs, workflows and the outbox are inspected with SQL. | A `xonava` CLI that lists, inspects, retries, cancels and prunes jobs, workflows and outbox messages through the same ports and authorization as the application. |
| **OpenFeature alignment** | Feature flags have their own provider interface. | An OpenFeature provider bridge in adapters, evaluation context derived from the operation context, and no OpenFeature dependency in core. |

## 0.8.0 — Durability

Four themes, each additive behind an opt-in in a `0.7.x` patch where it can be, with the defaults flipped in 0.8.0.

**Shipped** in 0.8.0 (2026-12-12), with definition pinning as the only dispatch behaviour. Savepoints are refused on D1, and child workflows are opt-in per dispatcher (known limitations).

| Theme | Today | 0.8.0 |
|---|---|---|
| **Opt-in savepoints** | An operation is one unit: a failed step rolls back everything, and stores' own `BEGIN`/`COMMIT` are mapped to internal savepoints that operations cannot use. | An operation can run a step inside a savepoint; when the step fails, its writes, effects, audit entries and outbox messages are dropped together and the operation continues. Adapters that cannot prove a savepoint (D1) refuse it before any I/O. |
| **Persistence codecs** | Custom fields with durable codecs are rejected because persistence does not apply the codecs on write or read. | Persistence applies a field's durable codec on every write and read, in CRUD, atomic batch, includes and the typed client; predicates and sorts on a codec field are allowed only when the codec declares that equality or order is preserved, and are refused otherwise. |
| **Child workflows** | A workflow can only signal other instances; starting and awaiting a sub-process is hand-written with jobs and signals. | A workflow step starts a child workflow in the same transaction, with authority no wider than the parent's; the parent is resumed with the child's result, failure or cancellation, cancelling the parent cancels its children, and both are fenced by the existing token. |
| **Workflow definition pinning** | Instances record a model version and state upcasters migrate state, but a deployment that changes a definition changes the running instances' behaviour. | Each instance is pinned to the definition version that started it; the registry holds several versions, the dispatcher runs each instance on its pinned version, an instance moves to a newer version only through an explicit, upcasted migration, and an instance whose pinned version is not registered is refused, never run on another. |

## 0.8.1 — Developer experience

Core is strict by design: it refuses anything it cannot prove. 0.9.0 makes that strictness easy to work with: every
route is described and typed, a new application has a documented path from an empty folder to a secured endpoint,
and a refusal says what to change. Each theme is additive; nothing in core's guarantees is relaxed.

**Shipped** in 0.8.1 (2026-12-17). Planned as 0.9.0; every theme is additive, so it shipped as a patch. `xonava migrate apply` still needs a full operations config; a lighter path is an open question.

| Theme | Before | 0.8.1 |
|---|---|---|
| **OpenAPI and typed client for every route** | OpenAPI and the typed client cover `CRUD()` routes only; custom operations and hand-written endpoints are undocumented and untyped. | Custom operations and endpoints declare their input, output and errors once; the OpenAPI document and the typed client are generated from that declaration and checked against handler behaviour by tests, with examples. |
| **Public reads** | CRUD routes are authenticated-only; a public read is a hand-written endpoint. | A list or detail route can be bound to a `public` route with an explicit anonymous policy and projection, refused unless declared, and documented in OpenAPI without a security requirement. |
| **Served API docs and breaking-change check** | The document is generated but not served; an API break is only caught in review. | The server adapters serve the document and a docs page behind one opt-in, and CI compares the generated document with the base branch and fails on an undeclared breaking change. |
| **Framework schema commands** | Framework migrations are applied by hand from SQL files. | `xonava migrate status` and `xonava migrate apply` report and apply the framework's own migrations on PostgreSQL, MySQL and D1, and `xonava doctor` checks a project's wiring before deploy. |
| **Refusals that say what to change** | Refusal messages are written one at a time. | Every refusal names what was refused, why, and the change that fixes it, enforced by a test over the error catalogue. |
| **Getting started and examples** | The getting-started guide is written for contributors. | An application developer's guide from an empty folder to a secured endpoint, and runnable example applications (Hono with PostgreSQL, Cloudflare Workers with D1) built and tested in CI. |

## 0.8.3 — Small limitation fixes (released)

Patch items from [known limitations](KNOWN-LIMITATIONS.md), each additive or a bug fix:

| Item | Today | Change |
|---|---|---|
| Public-read cursors | Cursor pagination is not wired through `CRUD()` for public reads. | Public list routes accept cursors like authenticated ones. |
| D1 primary-key violation | Surfaces as a `PersistenceError` with `classification: "unique_violation"`. | A `ConflictError`, as on PostgreSQL and MySQL and for unique indexes on D1. |
| Telemetry redaction | The `token` key pattern also redacts keys such as `maxTokens`. | Match token-like keys without the false positives. |
| MySQL first sequence allocation | Concurrent first allocations of one key can deadlock (retry is the workaround). | Pre-create the counter row so the deadlock cannot occur. |
| `xonava workflows list` | No filter by definition version. | A `--version` filter. |
| Schedules | No framework create path; the host writes the `authority` column. | A schedule creation API that issues the authority. |
| Legacy refusal messages | 109 messages without a `Fix:` clause (baseline). | Shrink the baseline. |

Documentation in the same window: move the upgrade sections out of the known-limitations page into an upgrading guide.

## 0.9 — Performance and scale

Cost should grow with what a request asks for (a page, a batch, one row), never with table size, history length or
policy count, and every trade-off a deployment may want to make differently should be a setting. The
[December 2026 audit](performance/audit-2026-12.md) found 61 places where that does not hold yet; this release fixes
them. It is a minor, so defaults may change; each change says what it costs and how to keep the old behaviour. The
differentiators move to 0.10. The working plan, with tasks, settings, breaking changes and the findings each task fixes,
is [plans/0.9-performance-and-scale.md](plans/0.9-performance-and-scale.md). Status: released in 0.9.0 (2026-12-21). Workstreams,
in order of impact:

| Workstream | What changes |
| --- | --- |
| List totals and deep pages | Bounded totals by default: `pagination.total: "bounded" \| "exact" \| "none"` with a cap (`rowCount` plus `rowCountCapped`), reusing `countUpTo`; `total: "none"` skips the count and reports `hasNextPage` (also per request); the `maxCount` probe folds into it; a `maxOffset` that refuses deep offset pages with a pointer to cursor paging. |
| Indexes and retention | One migration per database: `job_executions (job_id)`, retention indexes for audit, idempotency, jobs, outbox, delivery records and D1 guard rows, a MySQL `workflows` due index, admin-list indexes, the idempotency finalizer index, and expression indexes for text cursor sorts. Retention for finished workflow instances and their signals, temporal history and sequence periods. |
| Dispatch loops | The authority-gap count leaves the per-tick path (periodic and bounded); job claims cost what `limit` asks; a `concurrency` setting for claimed jobs; idle backoff; schedule claims without N+1; child settlement batched; indexed discovery of pending deliveries for relays. |
| Projection pushdown on ABAC lists | Opt-in `abacProjection: "pushdown"` in 0.9, the default in 0.10 (`"full"` restores 0.9): the repository reads only the requested fields plus every column the field-read policies depend on, with byte-identical responses and a full read whenever a dependency is unresolved (a team request). |
| Authorization and the operation pipeline | One ABAC bundle resolution per request and a content-addressed bundle cache; policy predicates that grow linearly; operation definitions and read-model plans validated once; field policies precomputed per request, not per row; a short-circuiting predicate evaluator; indexed rule evaluation. |
| Cache | One shared `CacheService` (single-flight and `maxInFlight` apply), batched generation lookups, finer invalidation than a tenant-wide tag, no tag writes that can never be read, separate namespaces and byte bounds for rate limits and pages. |
| Search | `fullText` through the `SearchPort`, prefix search that can use an index, minimum term length and a cap; substring `LIKE` stays opt-in. |
| Round trips and transactions | Batched outbox inserts, fewer statements per workflow commit and job transition, `RETURNING` instead of read-backs, a capped `deleteWhere`, independent queries run in parallel. Request bodies parsed after authentication and rate limiting (H12) moved to 0.10. |
| Settings | Every hard-coded limit the audit lists becomes configuration with the current value as its default, validated at startup with a `Fix:` message, and listed in one [reference table](reference/settings.md). |

**Evidence.** A scale suite seeds large tables on PostgreSQL, MySQL and D1 and asserts, from `EXPLAIN`, that each hot
query uses an index and reads a bounded number of rows; it runs in the release check, so a regression fails a release.
Published benchmarks compare 0.8.3 with 0.9 on the same hardware.

## 0.10 and 0.11 — Two releases

Status: 0.10 released (2026-12-22); 0.11 released (2026-12-24). Each release is one pull request into `dev`. Tasks, order and proof are in the
[plan](plans/0.10-0.11-two-releases.md).

- **0.10, performance, tooling and data security:** measured performance, compiled predicates, CLI tooling, PostgreSQL
  row-level security from ABAC policies, secrets providers, field-level encryption, tamper-evident audit,
  tenant fairness, overload protection, graceful shutdown and a scaling guide.
- **0.11, governance and integration:** approvals, data governance, webhooks, machine identity, bulk import and export,
  an optional worker-thread job adapter.

## 0.12 to 0.14 — Complete the base, then live updates

Status: 0.12 released (2026-12-24, [plan](plans/0.12-complete-the-base.md)); 0.13 released (2026-12-25); 0.14 released (2026-12-25); 0.15 released (2026-12-26).

- **0.12, no gaps in the base.**
  - **Observability.** One trace from the HTTP request through the outbox, jobs, workflows and schedules; metrics
    (request time, queue depth, retries, cache hits, database time); query monitoring: duration, row count and calls per
    statement shape, tied to the route or operation that ran it, with a slow-query threshold and detection of repeated
    queries in one request. Parameter values are never recorded.
  - **Index advice from real traffic.** `xonava explain` plans the statements a project declares. Feed it the slow
    statements monitoring found, so a missing index is reported with the route that needs it. Advice only: it never
    changes a schema.
  - **Audit.** Cover the outbox, and close the window between writing a record and linking it.
  - **Secrets without an external service.** An encrypted local file provider with key versions and rotation, equal in
    behaviour to the Vault and AWS providers.
  - **OpenAPI generator.** Array query parameters, empty responses, non-JSON bodies, `oneOf` and response headers.
  - **Cache.** Fewer writes per cached value on every adapter, not only KV.
- **0.13, a stronger base** ([plan](plans/0.13-a-stronger-base.md)).
  - **Failure testing.** A tool that breaks every call the framework makes to a port, one at a time, and checks the same rules
    after each: an extra (cache, metrics) never fails a request, a safety step always stops it, nothing is half-saved.
  - **Choosing what is cached.** Per entity: switch the list or the detail read off, so the route always reads fresh data
    without the caller asking; an expiry time per route; and a size limit above which an answer is returned but not
    stored. The rules live in the core cache service, so they work the same over every cache adapter (memory, Workers KV,
    a shared store, or one an application writes); no adapter gets an option of its own. Existing entities keep their
    behaviour.
  - **Calendar.** Date and working-time logic behind the `business-calendar` contract: UTC by default, an IANA time zone
    where the caller gives one, working hours and holidays supplied by the application. No country data.
- **0.14, live updates** ([plan](plans/0.14-live-updates.md)).
  - **Connections.** An authorized WebSocket layer with fan-out between processes, and a Cloudflare variant. A
    connection stops receiving data when the permission behind it ends. Notifications and live queries are built on it.
  - **Notifications, live queries and a libSQL adapter.**

- **0.15, one structure, three ways in** ([plan](plans/0.15-one-structure-three-ways-in.md)), released. The whole framework in one
  call, a read and a mutation wrapper for single endpoints, or one domain alone, all over the same core rules.

Decided against for the core, because they are one application's business rules: money and exchange rates, organisation
hierarchy, tenant setup, future-dated changes, and a store for `rules`. The documentation site waits until `1.0` is near.

## After 0.8.1

`0.x` minors continue after 0.9 (0.10, 0.11 and on) until the framework is stable; there is no jump to `1.0` after any
particular minor. The order below is by value and can change; each item becomes a minor (or part of one) when it is
planned in detail.

- **Enterprise features.** Database stores behind the `quota` contract, and localisation of messages.
- **Closing known limitations.** Certificate sets
  for the temporal, sequence, delivery, job, schedule and workflow stores, and evidence from a deployed D1; session
  tokens for replica reads; smaller items listed in [known limitations](KNOWN-LIMITATIONS.md).
- **Documentation.** A guide for every capability that has only a specification, a documentation site with search and
  versions, a generated API reference, a security and architecture overview for evaluators, upgrade guides moved out of
  the known-limitations page, and cookbook scenarios.

**`1.0`** comes when the framework is stable, not after a set number of minors: frozen persistence schemas and wire
formats, API reports in CI, an external review of the ABAC compiler, and migration guides.

## Non-goals

- A reflection-based dependency-injection container. Explicit capability wiring is a strength; a light module graph
  that validates requirements at bootstrap is the most that fits.
- A general ORM or query builder. The repository contract is narrow on purpose; it is what keeps authorization and
  query budgets portable. Raw access stays an explicit, granted escape hatch.
- A Temporal-equivalent workflow engine. Xonava keeps transactional business workflows with durable state, fencing,
  signals and compensation; replay-based durable execution belongs to an integration, not to core.
- A policy language. Xonava turns a decision into an execution constraint; engines such as OPA or CASL can supply the
  decision.
- A frontend cache, a content admin UI, MongoDB, and GraphQL before OpenAPI.
