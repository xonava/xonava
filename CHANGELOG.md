# Changelog

All notable changes to this project are documented in this file. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

The project is experimental. See [docs/KNOWN-LIMITATIONS.md](docs/KNOWN-LIMITATIONS.md) for known
limitations and [docs/guides/upgrading.md](docs/guides/upgrading.md) for deployment requirements and upgrade steps.

## [0.15.0] — 2026-12-26

One structure, three ways in. Use the whole framework with one call, build one endpoint with a wrapper, or use one domain on its own.
This release renames and removes things so that there is one clear way to do each: read the upgrade notes before you install it.

### Upgrade notes

1. **If you use `createAbacBundleCache` and any policy has a `startsAt` or `endsAt`, upgrade.** See the first item under Fixed.
2. **The migrations are one set per domain.** Run `xonava migrate apply`: it takes over a 0.14 database without touching a row and
   adds the quota tables. A database older than 0.14 is refused; bring it to 0.14 first with the 0.14 package.
3. **Several names changed, and an unknown option is now refused at startup** instead of being ignored.

The [upgrade guide](docs/guides/upgrading.md#upgrading-to-0150-from-014x) has the steps and every old and new name.

### Added

- **[One call](docs/guides/choose-your-level.md).** `createApplication({ runtime, entities, reads, mutations, openapi? })` returns the
  request handler, the routes, the OpenAPI document and the client contracts. The starter and the examples use it.
- **[Read and mutation wrappers](docs/guides/custom-endpoints.md).** `defineRead` with `createReadHandler`, and `defineMutation` with
  `createMutationHandler`. A read is cached per caller unless you say otherwise. `changes: [entity]` on a mutation clears the cached
  answers and sends the live signals, also on a retry after a crash. Your own endpoints pass the same steps as the built-in routes:
  session and scope, CSRF, permission, flag, rate limit, quota.
- **[Domains on their own](docs/guides/use-one-domain.md)**, without the rest of the framework: permissions
  (`@xonava/core/abac`, `createAccessControl`), cache, rate limits, feature flags and more, and
  [with a database](docs/guides/use-one-domain-with-a-database.md) audit, jobs, workflow, webhooks and others. `createCallerContext`
  makes the request context they expect from plain values. Imports load only what they need: `core/cache` 14 files instead of 59.
- **[Tables per domain](docs/guides/persistence-setup.md#choose-the-domains-you-need).** `domains` on the migrators, the schema checks
  and `xonava migrate apply --domains jobs` installs only what you use. Without it you get all of them.
- **[Quotas](docs/guides/quotas.md).** `createQuota` with stores for PostgreSQL, MySQL, D1, libSQL and memory. A limit is not exceeded
  under concurrency, and one idempotency key counts once.
- **[Settings](docs/reference/settings.md)** follow one rule. The runtime takes `defaults` for all entities, an entity overrides them,
  and `describeSettings()` prints each final value and where it came from. `flag` and `quota` are settings of an entity or a route.
- `runQuotaStoreContractTests` in `@xonava/testing`.

### Changed (breaking)

- `createFrameworkWriteHandler` is `createMutationHandler(runtime, defineMutation({ ... }))`.
- Migration files moved to `migrations/<database>/<domain>/0001_baseline.sql`, and `requiredMigrations` on the schema checks is
  `domains`.
- Settings have one name in every domain, for example `ttlMs`, `maxBodyBytes` and `toleranceMs`.
- A caller whom no policy lets read an entity gets 403, not an empty list.
- An entity or route that needs a service the runtime does not have is refused at startup, not on the first request.
- Rate-limit keys name the route. Running counters start again once.

### Removed

- The test tables that the old migrations created. No store used them. An upgraded database keeps them until you drop them.
- Exports without a use of their own; the upgrade guide lists them.

### Fixed

- `createAbacBundleCache`, called without `at`, went on using a policy after its `endsAt` had passed, and did not start using one
  when its `startsAt` arrived, until the bundle left the cache or the process restarted. A permission that was given for a limited
  time therefore stayed in force. The cache now notices when a policy starts or ends. `createAbacBundle` was not affected, and nor
  were policies without dates. Present since 0.9.0.
- Raising some `queryLimits` of an entity (predicate depth, nodes, `in` values, search bytes) had no effect.
- Several numbers were taken as given or silently changed, and are now refused outside their range: `maxAttempts` and `timeoutMs` of
  a bulk job, `retry.backoffMs`, the limits of `findPending` and `drainPendingInvalidations`, `pageSize` of `exportAuditChain`, the
  delivery `leaseMs` and the PostgreSQL transaction `timeoutMs`.
- An operation with a deadline very far away was refused on MySQL. The wait is now capped.
- Two operations that shared an action could replay each other's answer under one `Idempotency-Key`. This is now a 409.

### Not proven

A deployed D1 database, deployed Cloudflare live connections, a remote libSQL server and a real browser were not part of the tests.

## [0.14.0] — 2026-12-25

Live updates. Clients are told when something changed, people have a notification inbox, and libSQL is a supported database
option. Everything new is opt-in. One migration per database.

### Upgrade notes

1. **Apply one migration** (`0024_notifications` on PostgreSQL, `0026` on MySQL, `0025` on D1), also when you do not use
   notifications: the schema version check expects it. It only creates two new tables.
2. **Entities with upper-case letters in their ids** use a new cache tag for single records. While old and new versions run side by
   side, a write on one does not retire a record cached by the other. Clear the cache once after the rollout, or wait for its expiry.

The [upgrade guide](docs/guides/upgrading.md#upgrading-to-0140-from-013x) has the steps.

### Added

- **[Live connections](docs/guides/live-updates.md)** (`@xonava/core/live`). A socket carries signals, never data: the client is told
  that something changed and reads it again through the normal, authorized route. Access is checked when a connection opens, at an
  interval and when the authority lapses, and `revoke` ends a person's connections on every process. Adapters for Node (`live-node`,
  over the optional peer `ws`), Cloudflare Durable Objects (`live-cloudflare`) and PostgreSQL `LISTEN/NOTIFY` between processes
  (`live-postgres`).
- **Live queries.** With `live: { bus }` in the `CRUD()` runtime, committed writes signal the entity's list and records, after the
  cache is invalidated, to callers who may read them. `@xonava/core/live-client` is a browser client without dependencies that
  connects again, subscribes again and says when to read.
- **[Notifications](docs/guides/notifications.md)** (`@xonava/core/notifications`). Written with the work they tell about, once per
  recipient and key. An inbox with unread count, read, read-all and archive; preferences per type and channel; email, push and other
  channels as a port you implement, delivered through the outbox. Stores for PostgreSQL, MySQL and D1, HTTP routes with OpenAPI
  contracts, retention, legal holds and erasure.
- **[libSQL](docs/guides/libsql.md)** (`@xonava/adapters/libsql`). The D1 stores and migrations on a libSQL file or server. The D1 test
  suites run on a local libSQL file; a libSQL server is not proven yet.
- `runLiveBusContractTests` and `runNotificationStoreContractTests` in `@xonava/testing`.

### Fixed

- An update or delete whose URL spelled the record's id in another letter case left the cached detail answer in place.
- On D1, a predicate that compares a text column with a `Date` was refused by the database. It now binds the ISO text.
- The D1 job store replaces U+0000 in failure text with U+FFFD, as the PostgreSQL one does.
- On PostgreSQL, the pruning of finished workflows could, depending on table statistics, read the whole workflow table to check for
  unfinished parents. It now always looks each parent up by its key.

## [0.13.0] — 2026-12-25

A stronger base. Every outside call of the main flows was broken on purpose, one at a time, and the gaps that found are fixed,
two of them serious. Also new: an entity chooses what is cached, and a ready business calendar. No migration.

### Upgrade notes

1. **Upgrade soon if you apply approvals over HTTP on PostgreSQL or MySQL, or use `auditGuarantee: "durable"`.** See the first
   two fixes.
2. **An unknown key in an entity's `cache` section is refused** when the entity is defined. It was ignored before, so a
   misspelled setting now stops the application at startup.
3. **A relay that reads `framework.audit.write` messages** gets `occurredAt` as an ISO string.

The [upgrade guide](docs/guides/upgrading.md#upgrading-to-0130-from-012x) has the steps.

### Added

- **[Choosing what is cached](docs/guides/declare-an-entity-once.md).** `cache.list` and `cache.detail` take `false` (always
  fresh) or `{ ttlMs }`, and `cache.maxEntryBytes` returns a larger answer without storing it. The same over every cache adapter.
- **[Business calendar](docs/guides/business-calendar.md)** (`createBusinessCalendar`). Working days, working windows, and
  adding or measuring working time, over hours and holidays the application supplies, in UTC or any IANA time zone. Schedules
  can skip days with it.
- **[Failure tests](docs/guides/writing-and-testing-adapters.md)** run with the framework's own tests, and every port is
  classified by what its failure may do ([table](docs/governance/port-classes.json)).
- `waitForBestEffort` and `BEST_EFFORT_WAIT_MS` in `@xonava/core/resilience`.

### Fixed

- **Approvals: a change could be reported as applied although it was not.** Applying over HTTP on PostgreSQL and MySQL wrote the
  caller's idempotency receipt before the change. The first call answered 409, and a retry with the same key answered as if the
  change had been applied. The receipt now commits with the change.
- **`auditGuarantee: "durable"` failed every write** with the shipped outbox stores.
- **A cache that fails no longer fails a read.** With permission rules, an answer that could not be stored or read back failed
  the request although the data was there. The data is now returned and the failure reported to `telemetry`. A tag generation that
  cannot be read still fails the request, so old data is never served.
- A custom operation without a cache adapter answered 500 to every retry after its first response was lost.
- A read audit that could not be written failed a detail read. The loss is now reported as `audit.read.failure`.
- The audit sanitizer replaced digits of some UUIDs with `[phone redacted]`. A value that is exactly a UUID is kept.
- Best-effort work that never answers (audit writes, cached lookups, fail-open rate limits and similar) is waited for at most
  five seconds.

## [0.12.0] — 2026-12-24

Completing the base: one trace across the whole system, metrics, query monitoring with index advice, wider audit coverage,
encrypted local secrets, a fuller OpenAPI generator and fewer cache writes. The new features are opt-in. **Two migrations must
be applied before 0.12 starts** (PostgreSQL `0022` and `0023`, MySQL `0024` and `0025`, D1 `0023` and `0024`).

### Upgrade notes

1. **Apply the two migrations first**, then deploy 0.12. They are needed even if you use none of the features: the schema
   version check lists them. On PostgreSQL the first one builds an index on `jobs`, which blocks writes to that table.
2. **Cache: a best-effort `invalidateTag` can now throw.** Over `SharedGenerationCacheAdapter` or the in-memory adapter it
   throws when the tag generation cannot be advanced, instead of relying on tag lists that are no longer written.
3. **Bulk routes.** A successful answer carries `x-correlation-id`, a part download without `part` answers 400 instead of 404,
   and `createBulkRouteContracts` returns three more contracts (`upload`, `report`, `exportDownload`).
4. **`diffOpenApiDocuments`** reports a media type added to a response as breaking.
5. **TypeScript:** `SpanKind` has a new member, `server`.

The [upgrade guide](docs/guides/upgrading.md#upgrading-to-0120-from-011x) has the steps.

### Added

- **[One trace](docs/spec/telemetry.md#distributed-tracing)** from an HTTP request through the outbox, jobs, workflows and
  schedules. HTTP handlers accept `tracing`, `metrics` and `trustIncomingTrace`.
- **[Metrics](docs/spec/telemetry.md)** behind a port: request time, job waiting and run time, retries and more.
  `collectQueueMetrics` reports [queue depth and age](docs/spec/telemetry.md#queue-depth-and-age), and
  `createOpenTelemetryMetrics` implements the port.
- **[Query monitoring and index advice](docs/guides/find-slow-queries.md)** (`@xonava/adapters/query-monitor`). Duration, rows
  and calls per statement shape for node-postgres, mysql2 and D1, tied to the route, operation or job, with callbacks for slow
  and repeated queries. No value is ever recorded. `xonava explain --from <file>` plans the recorded shapes and names the index
  that would serve them.
- **[Audit records linked in the transaction](docs/spec/audit-chain.md#linking-in-the-transaction-012)** of their write, per
  operation (`audit.link: "transaction"`), and **[sealed outbox rows](docs/spec/audit-chain.md#outbox-rows)** that a relay
  verifies before it publishes.
- **[Encrypted local file secrets](docs/guides/secrets.md)** for Node.js (`@xonava/adapters/secrets/file`), with key versions,
  rotation and the `xonava secrets` commands.
- **OpenAPI and route contracts:** array query parameters, `empty()` responses, `binary()` and `text()` bodies, discriminated
  `oneOf` and response headers, in the document, the typed client and the behaviour check. The bulk upload, error report and
  part download are contracts now.

### Changed

- **Fewer cache writes** with no weaker invalidation ([counts per operation](docs/spec/cache.md)). Over Workers KV a set is one
  write instead of two, and a filled read with three tags is 2 writes instead of 7 with a best-effort service. 0.11 and 0.12
  processes can share a KV namespace.

### Fixed

- **`xonava explain` on PostgreSQL** can plan a declared query whose table is outside the `search_path`, and a suggested index
  names the schema (`ON "public"."orders"`).

## [0.11.1] — 2026-12-24

A patch release. No default changes and no migration.

### Fixed

- **MySQL: parallel deliveries of new messages.** Many relays or workers that recorded new inbox or outbox messages, or took a
  new lease, at the same time could deadlock until the retries ran out, and the call failed. New rows are now inserted without
  a gap lock, and a retry waits a short random time. With 32 parallel workers most new messages failed before; none does now.
- **Encrypted text that starts with a byte order mark** (U+FEFF) came back without it from an encrypted field, an encrypted
  document and a subject-encrypted value. The stored values were complete, so they read correctly after the upgrade.

## [0.11.0] — 2026-12-24

Governance and integrations: approvals, data governance, machine identity, webhooks, bulk import and export, access through
related rows, and worker threads. The features are opt-in and no default changes. **Five migrations must be applied before
0.11 starts** (PostgreSQL `0017` to `0021`, MySQL `0019` to `0023`, D1 `0018` to `0022`).

### Upgrade notes

1. **Apply the five migrations first**, then deploy 0.11. They are needed even if you use none of the features: the schema
   version check lists them, and **every framework delete and prune now reads the legal-holds table** and fails without it.
2. **MySQL: a delete refused by a foreign key is a `BusinessRuleError`**, as on PostgreSQL and D1. It was a `PersistenceError`.
3. **A custom semantic batch provider must handle the new `check` command.** The contract suite in `@xonava/testing` tests it.

The [upgrade guide](docs/guides/upgrading.md#upgrading-to-0110-from-010x) has the steps.

### Added

- **[Approvals](docs/guides/approvals.md)** (maker-checker, `@xonava/core/approval`). An operation that declares `approval`
  runs only by applying a proposal that others approved, in the same transaction or atomic batch as its write.
  `defineEntity({ approval: "required" })` refuses every other write to the entity.
- **[Data governance](docs/guides/data-governance.md)** (`@xonava/core/governance`). Legal holds that every delete statement
  checks, business retention, export and erasure of one subject's data as resumable requests, and per-subject data keys.
  Erasure also covers the framework's own tables: audit, outbox, jobs, approvals and webhook deliveries.
- **[Machine identity](docs/guides/machine-identity.md)** (`@xonava/core/machine-identity`). Service accounts and API keys
  with hashed secrets, rotation, revocation, and scopes that only narrow and follow the work a key enqueues.
- **[Webhooks](docs/guides/webhooks.md)** (`@xonava/core/webhooks`). Signed outbound delivery (Standard Webhooks) fed by the
  outbox, with retries, replay, auto-pause and protection against requests to internal addresses, and a verified,
  deduplicated inbound receiver.
- **[Bulk import and export](docs/guides/bulk-import-export.md)** (`@xonava/core/bulk`, `@xonava/adapters/bulk`). CSV and
  NDJSON as resumable jobs that write each row through the generated handlers with the requester's current rights.
- **Access through related rows.** An entity can declare membership fields backed by a link table, and a policy can ask them
  with the `includes` operator on lists, single reads and writes.
- **[Worker threads](docs/guides/scaling.md)** for CPU-heavy jobs on Node.js (`createWorkerThreadPool`, `threadedJob`). The
  parent keeps the claim and commits the result; the thread of a cancelled or lost job is stopped. A job handler may throw
  `JobCapacityError` to give its claim back without using up an attempt.
- **Audit reasons.** Audit records can carry a bounded human reason, optional or required per operation.
- **`checkCommand`** for semantic atomic batches: asserts a row's version or condition without writing it.
- HTTP handlers, OpenAPI contracts and typed browser client calls for approvals, governance, API keys, webhooks, imports and
  exports. File upload and download stay raw requests.

### Fixed

- Row checks against policies with many alternatives are as fast as before 0.9 again; wide `or` predicates had become about a
  third slower.
- Generated create, update and delete on an entity with a `durable` audit guarantee answered 500. They now work on PostgreSQL
  and MySQL. On D1, which cannot honour that guarantee, the refusal names the fix (use `atomic`).
- D1: the job clean-up reads a fixed number of rows per batch, not the whole backlog of expired jobs (359 rows for a batch of 50,
  whatever the backlog). The operator clean-up of jobs and outbox deliveries has the same fix. D1 bills by rows read.
- Redacting email addresses in a very large text with many `@` signs is up to 11 times faster and uses less memory.

## [0.10.2] — 2026-12-23

A patch release. No default changes and no migration.

### Fixed

- **Cached reads with a long query no longer fail with a 500.** With list caching on, a long filter made the cache key exceed
  2048 bytes on every database. The query part of such a key is now a SHA-256 digest; the prefix, tenant and policy parts
  stay literal. A query that cannot be keyed is served uncached. Keys that already fitted are unchanged.
- **D1: claiming many due schedules or jobs at once.** A schedule claim failed from about 30 rows, and a job claim through a
  session without `UPDATE ... RETURNING` from about 50, because D1 allows 100 bound parameters in one statement. A claim now
  binds its ids and tokens as one JSON parameter.
- **Secrets cache:** when a caller's deadline passed just as a read started, the cancelled read was left as an unhandled
  promise rejection, which can stop a Node.js process.

### Added

- **Audit field classification `reveal`** (opt-in): keeps a named field readable, such as a legal name or an effective date,
  where the audit sanitizer would redact it. Declared in code only. Refused for credential-like names, encrypted fields and
  fields classified confidential or restricted; nested credential-like keys stay redacted. See
  [declare an entity once](docs/guides/declare-an-entity-once.md#keeping-audit-values-readable).

## [0.10.1] — 2026-12-23

A patch release. No default changes, no migration and no API change.

### Fixed

- **D1: large filters and includes no longer fail.** D1 allows 100 bound parameters in one statement, so an `in` filter with
  99 or more values, or an included list from page size 98, failed with a 500. An `in` list of more than 10 values now binds
  one JSON parameter. A repository statement that would still need more than 100 is refused with a validation error that
  says how to shorten it. Lists with fractional, unsafe or unusual text values are still bound one by one.
- **D1: job and outbox table retention** deletes ids in groups, so a large batch no longer exceeds the same limit.

### Added

- The three packages now contain `CHANGELOG.md` and the upgrade guide (`docs/guides/upgrading.md`), breaking changes first.

### Documentation

- New guides: [several roles and branches per user](docs/guides/several-roles-and-branches.md) and
  [activate the audit chain](docs/guides/activate-the-audit-chain.md).
- Field encryption keys from versioned Worker bindings, tenant-aware uniqueness, aggregates on D1, pruning from a Worker,
  and why anonymous writes are refused. Known limitations no longer say that sequence and temporal checks are uncertified.

## [0.10.0] — 2026-12-22

Performance, tooling and data security. Two defaults change: a refused write is answered before its body is read, and
ABAC lists read only the columns they need. Everything else is opt-in or additive. **Six migrations must be applied
before 0.10 starts** (PostgreSQL `0015` and `0016`, MySQL `0017` and `0018`, D1 `0016` and `0017`).

### Upgrade notes

1. **Apply the new migrations first**, then deploy 0.10: PostgreSQL `0015_audit_chain.sql` and `0016_tenant_fairness.sql`,
   MySQL `0017_audit_chain.sql` and `0018_tenant_fairness.sql`, D1 `0016_audit_chain.sql` and `0017_tenant_fairness.sql`.
   They add nullable audit columns, one table and one index on `jobs`, and are needed even if you use neither feature,
   because the schema version check lists them.
2. **A 401, 403 or 429 now wins over a 400 or 415 about the body**, and invalid bodies count toward rate limits. A
   session, admission or CSRF step that reads the request body must declare it (`readsRequestBody` on the request
   normalization, `csrfReadsRequestBody` on the adapter dependencies), or consuming the body answers 500.
3. **`assertValidCsrf` may return a promise, and it is awaited.** A returned promise used to be ignored, so a check that
   rejected did not refuse the write. If yours is asynchronous, it starts to protect with this release.
4. **Express and Fastify no longer buffer the body** before calling a handler. Check custom handlers that relied on it.
5. **ABAC lists that name `fields` read only the columns they need.** Responses are byte-identical, and the cached pages
   of those lists miss once. A `projectResult` hook keeps the full read until it declares `list.projectResultReads`.
   Restore the 0.9 read with `list: { abacProjection: "full" }`.
6. **MySQL with several workers:** this release fixes a deadlock between concurrent job claims that is present in 0.9.0.

The [upgrade guide](docs/guides/upgrading.md#upgrade-notes-by-version) has the details of each.

### Changes

#### Refusals before the body (breaking default)

Write handlers read the body after authentication, scope admission, CSRF, route permission and the rate limit. A declared
`Content-Length` above the route's limit is still refused with 413 first, and a step that runs earlier cannot read past
that limit. A large unread body closes the connection.

#### Cheaper requests

- **Projection pushdown** is the default for ABAC list routes (upgrade note 5). When the read set cannot be proven, the
  full row is read.
- An execution scope's id is encoded once per distinct scope, and a row's field-read decision is reused between rows that
  match the same policies.
- **Compiled predicates:** the policies of a verified bundle and the rules of a compiled rule set become closures once
  they are used repeatedly, never source text, so this runs under a strict CSP and on edge runtimes. A record decision
  looks only at the policies that can apply. Decisions, evidence and errors are unchanged. Measurements are in
  `docs/performance`.

#### PostgreSQL row-level security (opt-in)

`definePgRowSecurity` generates row policies from your ABAC policies, as a second line of defence under the repository.
The provider sets a context signed for each transaction; without one, no row is returned. A policy that SQL cannot
express exactly is refused, and so is one on an encrypted or encoded column. A policy the database does not know refuses
its table until the SQL is applied again. `xonava rls sql` and `rls diff` generate and compare it, and `doctor` checks
roles, enforcement and drift. Each call outside a transaction costs about five round trips
([guide](docs/guides/row-level-security.md)).

#### Field-level encryption (opt-in)

`encrypted` fields are stored with AES-256-GCM under a key per tenant, record and field, and bound to their place, so a
value moved to another row or tenant fails to open. Blind indexes allow equality lookups, and `reencryptFields` rotates
keys and migrates plaintext. Audit and outbox records mask these fields, and idempotent responses are sealed
([guide](docs/guides/field-encryption.md)).

#### Secrets providers (opt-in)

`@xonava/adapters/secrets` reads secrets from environment variables or Worker bindings, HashiCorp Vault KV v2 and AWS
Secrets Manager, with a bounded cache. The Vault and AWS providers are tested against local fakes, not the real services.
`runSecretProviderConformanceTests` checks your own provider.

#### Tamper-evident audit (opt-in)

Audit records can be sealed with a keyed HMAC in the business transaction and linked into per-scope hash chains, with
signed checkpoints, retention that leaves signed markers, and a signed export. New commands: `audit activate`, `link`,
`verify`, `checkpoint` and `export`. [The specification](docs/spec/audit-chain.md) says exactly what is and is not
detected.

#### Running at scale (opt-in)

- **Tenant fairness:** `fairness` shares job claims between the tenants that have due work, with an optional
  `maxRunningPerTenant`. A `system` dispatcher must set `reach: "all-tenants"`, because it then takes every tenant's jobs.
- **Overload protection:** `createOverloadProtection` answers 503 with `Retry-After` past your limits, and never refuses
  health paths.
- **Graceful shutdown:** `createShutdownCoordinator` and `@xonava/adapters/node` drain and release work in time-limited
  stages. Work that ignores its signal keeps its claim until the lease lapses, so it is never handed to a second worker
  while it may still run, and the report names it.
- A [scaling guide](docs/guides/scaling.md) covers processes, load balancers and workers.

#### Tooling

- `xonava init` writes a small working project for PostgreSQL, MySQL or D1, and `xonava generate entity` adds an entity
  that refuses every action until you allow it. Neither overwrites a file.
- `xonava explain` finds full table scans in the queries a project declares, and names the index that would fix each one.
- `xonava doctor` also reports missing indexes and risky database settings.
- `workflows prune-instances`, `temporal prune` and `sequence prune` are new, and every prune accepts `--dry-run`.
- `xonava openapi diff` exits 9 on a breaking API change, so CI can gate on it.
- New example: `examples/hono-mysql`.

### Fixed

- MySQL: concurrent job claims no longer deadlock on the dead-letter sweep, which could fail a claim after its retries.
- MySQL: `updateOneWhere` no longer reads the whole table to find a row by a string primary key.
- `createIdempotencyFinalizerService(...).stop()` returns a promise that resolves when a drain under way has finished.

## [0.9.0] — 2026-12-21

Performance and scale. A request's cost now grows with what it asks for (a page, a batch, one row), not with table
size, history length, tenant count or policy count, and every hard-coded limit the December 2026 audit named is a
setting. It is a minor, so five defaults change; each is listed below with the setting that restores the 0.8 behaviour.
**Six migrations must be applied before 0.9 starts** (PostgreSQL `0013` and `0014`, MySQL `0015` and `0016`, D1 `0014`
and `0015`). Everything else is additive or opt-in.

### Upgrade notes

1. **Apply the new migrations first**, then deploy 0.9 (the schema version check lists them): PostgreSQL
   `0013_indexes_and_retention.sql` and `0014_dispatch_indexes.sql`, MySQL `0015_indexes_and_retention.sql` and
   `0016_dispatch_indexes.sql`, D1 `0014_indexes_and_retention.sql` and `0015_dispatch_indexes.sql`. They add indexes
   (and, on MySQL, virtual generated columns); the PostgreSQL and D1 statements are `IF NOT EXISTS` and safe to rerun,
   the MySQL `ALTER`s run once, in order. To build indexes on a large PostgreSQL table without the lock, create them
   with `CONCURRENTLY` by hand. A compiled plan reaches READY only after the schema version check, which lists the new files, so apply them before
   the first 0.9 instance starts (see the rolling deployment order).
2. **Offset list totals are bounded by default.** `rowCount` stops at `totalCap` (default 10 000) and the response
   carries `rowCountCapped: true` when more rows matched; a deeper offset page is refused. Restore the 0.8 behaviour
   with `pagination: { strategy: "offset", total: "exact" }` on the entity (or `pagination: { total: "exact" }` in
   `CRUD()`), and raise `maxOffset` (or `queryLimits.maxOffset`) if you serve pages deeper than 10 000 rows. Raise
   `totalCap` to keep a bounded count with a higher ceiling.
3. **A repository behind a list route must implement `countUpTo(filter, limit)`.** Bounded totals and
   `queryLimits.maxCount` are refused on a repository without it instead of counting in full. The PostgreSQL, MySQL and
   D1 repositories implement it; add it to a test double or custom repository, or set `total: "exact"` (and drop
   `maxCount`) on the routes that use one.
4. **List search is prefix by default, at least 2 characters, over at most 3 columns.** `?search=` now matches
   `term%`, not `%term%`. Restore the old mode with `searchStrategy: { kind: "contains" }`. A search text shorter than
   `queryLimits.minSearchChars` (default 2) is refused: set it to `1` to allow single characters. An entity that
   declares more than `queryLimits.maxSearchableColumns` (default 3) `searchableColumns` fails at startup with a `Fix:`
   message: raise the limit, or use `searchStrategy: { kind: "fullText", portKey }`.
5. **Caches start cold, and a write retires less.** Cache tags and keys change, so every cached page misses once. A
   create, update or delete advances the entity's own list (and row) tags instead of the tenant-wide `scope` tag, but
   only for an entity whose cached reads provably depend on its own rows; any other entity keeps the tenant-wide tag.
   Restore the old invalidation everywhere with `cache: { invalidation: "entity+scope" }` on the entity. `InMemoryCacheAdapter`
   keeps rate-limit buckets and nonces in their own bounded namespaces (`maxRateLimitEntries`, `maxNonceEntries`, 10 000
   each), so size `maxEntries` for pages alone.
6. **The authority-gap warning runs less often.** It runs on a worker's first tick and then every
   `authorityGapCheckIntervalMs` (default 5 minutes). Set `authorityGapCheckIntervalMs: 0` to check on every tick, as
   before. `countWithoutAuthority` is a bounded probe that stops at 1000 rows.
7. **Create text cursor sort indexes** for your own entities if you want text keyset pages served by an index: generate
   them with `pgCursorSortIndexSql` or `mysqlCursorSortIndexSql`. Nothing fails without them.
8. To use the new options: see the sections below. Every other setting added in 0.9 defaults to today's value; the
   [performance settings reference](docs/reference/performance-settings.md) lists each name, default and range.

### Changes

#### List totals and deep pages (breaking default)

`pagination.total` on the entity and per route through `CRUD(definition, { pagination })` is `"bounded"` (new default),
`"exact"` or `"none"`. A bounded list counts through `countUpTo(filter, totalCap + 1)`, never `COUNT(*)`, and returns
`rowCount` (at most the cap, default 10 000) with `rowCountCapped: true` when more rows matched. `"none"` runs no count:
the page reads `pageSize + 1` rows and returns `pageInfo: { kind: "offset", hasNextPage, hasPreviousPage }` with no
`rowCount`. A request may lower its own cost with `?total=` (`exact`, then `bounded`, then `none`) and never raises a
route above its setting; an unknown value is refused with a `Fix:` message. `pagination.maxOffset` (default 10 000 rows)
refuses a deeper offset page before any read, with a `Fix:` that points to cursor pagination; the tighter of it and
`queryLimits.maxOffset` applies.

A list runs at most one count: the `queryLimits.maxCount` probe is folded into the bounded count, and the count runs
beside the page query (when `maxCount` is set the guard still runs first). Repositories accept `probeNextPage: true`
for offset pagination. OpenAPI documents `rowCountCapped`, the `pageInfo` of a no-count page and the `total` parameter
(additive changes to the baseline), and the typed client exposes `total`, `rowCountCapped` and `CrudOffsetPageInfo`.
The list cache key includes the effective total mode and cap.

**To restore 0.8:** `total: "exact"` and a raised `maxOffset`; see upgrade note 2.

#### Search without a table scan (breaking default)

The default search mode changes from substring to prefix (`term%`), which an index can serve; on D1 a prefix match is a
range over the column. A search text must be at least `queryLimits.minSearchChars` (default 2) characters, and one
search fans out over at most `queryLimits.maxSearchableColumns` (default 3) columns.
`searchStrategy: { kind: "fullText", portKey }` is now served by the list through the `SearchPort` passed to `CRUD()` as
`searchPorts`, under the same tenant, ABAC and caller filters as before; it fails at startup when the port is missing,
mismatched or may return more keys than `maxInValues`. `@xonava/adapters/drizzle-pg`, `drizzle-mysql` and
`drizzle-d1` export `create{Pg,MySql,D1}FullTextSearchPort`, `*FullTextIndexSql` (a GIN `tsvector` index, a `FULLTEXT`
index, an FTS5 table with its triggers) and `*PrefixSearchIndexSql`. D1 refuses with a `Fix:` message when FTS5 or its
table is missing and never scans. No migration: the index statements are for your own migrations.

**To restore 0.8:** `searchStrategy: { kind: "contains" }`, `queryLimits.minSearchChars: 1`, and a raised
`queryLimits.maxSearchableColumns`; see upgrade note 4.

#### Indexes and retention (migrations pg 0013, mysql 0015, d1 0014)

New indexes for `job_executions (job_id)`, audit `created_at`, idempotency receipts by expiry and finalizer state,
jobs by terminal time, outbox by state and time, delivery records by state and time (expression indexes on PostgreSQL
and D1, virtual generated columns on MySQL), the MySQL workflow due poll, admin lists for jobs and workflows, D1 guard
rows by `created_at_ms`, temporal snapshots by time and sequence rows by name and period. The job prune runs the
`job_executions` orphan sweep only after a batch that deleted jobs, and the delivery prune uses the new indexes (the
same rows are selected). `pgCursorSortIndexSql` and `mysqlCursorSortIndexSql` generate the `COLLATE "C"` and
`CONVERT ... COLLATE` expression indexes for text cursor sorts from an entity's declared unique sort fields, and fail
closed on an unknown field.

New runner prunes with `olderThan` and batch settings like the existing ones: `workflowInstanceRetentionPrune`
(finished instances and their signals, at least 24 hours), `temporalRetentionPrune` (revisions and snapshots older than
the newest snapshot before the cutoff) and `sequenceRetentionPrune` (periods before the cutoff, at least two periods
kept, never for a `never` reset). Stores implement `WorkflowInstanceRetentionPort`, `TemporalRetentionPort` and
`SequenceRetentionPort`. The MySQL workflow claim retries a deadlock (the claim transaction rolls back whole).

The workflow-instance prune reads about one batch, not the backlog: PostgreSQL compares the cutoff with `now()` instead
of `clock_timestamp()` so the `(status, updated_at)` index serves it, PostgreSQL and D1 read each finished status in
index order with its own `LIMIT`, and the picked PostgreSQL rows are locked by primary key after the limit.

**To restore 0.8:** the migrations only add indexes and columns; there is nothing to switch back, and the new prunes
run only if you schedule them.

#### Cheaper dispatch loops (migrations pg 0014, mysql 0016, d1 0015)

The authority-gap warning is checked on a worker's first tick and then every `authorityGapCheckIntervalMs` (default
5 minutes; `0` checks on every tick, as in 0.8), and `countWithoutAuthority` stops at 1000 rows. `DispatcherConfig.concurrency`
(default 1) runs claimed jobs side by side. `childWorkflows.settleLimit` and `settleConcurrency` batch child-workflow
settlement. `runDispatchLoop({ tick, pollIntervalMs, maxIdleIntervalMs, idleBackoffMultiplier, jitter, signal })`
(`@xonava/core/execution`) lengthens the wait after each empty claim; the default keeps a flat interval.

Store changes, no API change: the PostgreSQL and D1 job claims skip the partition checks for jobs without a partition
key; the D1 claim is one `UPDATE ... RETURNING` when the session offers it; the MySQL claim reads the claimed rows back
in one statement; the schedule claim on all three databases is a fixed three statements, with `FOR UPDATE SKIP LOCKED`
on PostgreSQL. Migration `dispatch_indexes` adds a partial `jobs_claim_idx (priority, run_at, id)` over the claimable
jobs (MySQL: a virtual `jobs.claimable` column) and a partial due index on the inbox and outbox delivery records (MySQL:
a virtual `atomic_records.record_next_attempt_at` column). `OutboxStore.listDue` and `InboxPort.listDue` (optional,
additive; `ListDueDeliveriesArgs`, `MAX_DUE_DELIVERY_LIMIT`) return the due `pending` and `retry_scheduled` records
oldest first; the shipped stores implement them and a relay claims what it found with `claim`.

**To restore 0.8:** `authorityGapCheckIntervalMs: 0`, and leave `concurrency` at 1 (its default).

#### Projection pushdown on ABAC lists (opt-in)

`list: { abacProjection: "pushdown" }` on an entity (default `"full"`, so nothing changes unless you set it) makes a
list request that names `fields` read only those columns, the sort fields of a cursor route, the foreign keys an
`include` needs, the primary key and version, and every column named by the conditions of the module's read policies
that carry `fieldAccess.read`. The response is byte-identical to a full read. Fail closed: a name that is not a declared
column, a malformed policy condition, a request without `fields`, and a `crud.list.projectResult` hook that does not
declare `list.projectResultReads` all keep the full-row read. A pushed-down page is cached under a key that includes its
read set. `@xonava/core/domain` exports `resolveAbacReadSet`, `collectPredicateFields` and `selectFieldReadPolicies`;
`@xonava/core/entity` exports `EntityListReadConfig` and `assertEntityListRead`. The benchmark is
`npm run bench:abac-pushdown -w @xonava/testing`.

#### Authorization and the operation pipeline

Same decisions, less work per request. `createAbacBundleCache({ maxEntries })` (`@xonava/core/domain`) is the
recommended way to implement `resolveAbacBundle`: it asks the policy provider on every call and returns the same
verified bundle for the same policies, context, catalog, mode and time. A request resolves one ABAC bundle per module and
the CRUD handlers share it, so a write no longer asks the host again inside its transaction; handlers skip repeated
digest and durable-predicate checks on a verified bundle. The tiered ABAC scope is right-nested and linear in the number
of policies (a single-tier scope is byte-identical). The predicate evaluator checks depth once per frozen node and looks
`in` lists up in a set; the plan-constrained repository is built once per entity. `createOperation` and
`defineReadModel` validate a definition once (a copy or a spread is validated in full). `evaluateRuleSet(compiled,
facts, at, { trace: "none" })` skips the per-rule trace (the default `"full"` is unchanged). `@xonava/core/domain` also
exports `isVerifiedAbacBundle`, `isVerifiedPolicyList`, `createAbacBundleCache`, `AbacBundleCache` and
`AbacBundleCacheOptions`; `@xonava/core/rules` exports `RuleEvaluationOptions`; `policiesForAction` returns a read-only
list.

#### Cache

One `CacheService` per adapter and mode serves every CRUD read and invalidation, so single-flight and `maxInFlight`
apply across requests. A cache access costs fewer round trips: the key nonce is read together with the tag generations,
all generations come from one `getTagGenerations` call (new optional `CacheAdapter` method; `DbTagGenerationStore`, the
MySQL store and `SharedGenerationCacheAdapter` implement it as one `IN` statement), tag memberships are no longer written
by a correctness-critical cache, and tags advance concurrently. `CacheConfig.recheckOnHit` (default `true`) can skip the
second generation read after a hit. Invalidation is finer where it is provably safe (see upgrade note 5);
`cache: { invalidation: "entity" | "entity+scope" }` always wins, and anything that advances the entity's own cache tag
still retires every read of the entity. `InMemoryCacheAdapter` accepts `maxRateLimitEntries`, `maxNonceEntries`,
`maxBytes` and `maxEntryBytes`.

**To restore 0.8:** `cache: { invalidation: "entity+scope" }`; caches start cold either way.

#### Fewer statements and round trips

Results, errors, atomicity and rollback are unchanged; each saving is measured by a statement-counting test.
`OutboxSink.appendMany` (optional) stages all of an operation's outbox records, durable audit entries included, in one
call (N records cost 2 statements instead of N or 2N). `deleteWhere` on PostgreSQL returns the keys of the deleted rows
and takes an opt-in `maxRows` on all three databases. The outbox table prune checks a page of delivery records with one
read (`OutboxStore.getMany`) and resumes after the rows it examined, so undelivered rows at the head no longer hide the
deliverable ones. Atomic delivery-record transitions take 4 statements on PostgreSQL (was 6) and 3 on MySQL (was 4); a
plain workflow commit is one statement on PostgreSQL and MySQL; signal delivery drops a duplicate lookup; the PostgreSQL
schedule claim takes its winners from the claim `UPDATE`; D1 `insert` uses `INSERT ... RETURNING`. Cursor pages on
PostgreSQL and D1 compare `(a, b, id) > (?, ?, ?)` when every sort column shares a direction, so the composite index
serves the page (MySQL keeps the OR form, which it plans as a range scan). Create and update build their response from
the returned row when the structural and read scopes provably admit it, and a single-row update that pins the primary
key skips the candidate lookup (PostgreSQL, D1). Opt-in: `lagProbeTtlMs` on `createPgReplicationLagPort` and
`createMySqlReplicationLagPort` (default 0) and `includeLimits.concurrency` (default 1, ceiling 8).

Not in this release: reading request bodies after authentication (it changes the specified error order, TM8, and needs
a threat-model decision; planned for 0.10).

#### Performance settings

Every hard-coded limit the audit named that bounds cost is a setting whose default is today's value, validated when the
entity, operation, store or adapter is built, with a `Fix:` message: `includeLimits.keysPerQuery` and `pageSize`,
`audit.valueLimits: { maxNodes, maxDepth }` (`@xonava/core/events` exports `AuditValueLimits`,
`ResolvedAuditValueLimits`, `resolveAuditValueLimits` and `sanitizeAuditValue`), read-model `maxIndexedRows`,
`deadLetterSweepLimit`, `deliveryCheckConcurrency`, `sweepBatch` on `InMemoryCacheAdapter` and `InMemoryRateLimitStore`,
and `maxTagMembers` on `KvCacheAdapter`. The dispatcher, workflow and dispatch-loop settings now fail with a `Fix:`
message too. One table lists them all: [performance settings](docs/reference/performance-settings.md).

#### Evidence

`npm run test:scale:<db>` seeds large tables on PostgreSQL, MySQL and D1 and asserts from `EXPLAIN` (and, on D1, the
rows read) that each hot query uses an index and reads a bounded number of rows; it runs in the release check.
`npm run bench:compare` runs the same list, get, update, dispatch-tick and prune-batch workloads against 0.8.3 and the
built workspace on one PostgreSQL server. See [release checks](docs/guides/release-checks.md#scale-suite).

## [0.8.3] — 2026-12-17

Closes seven known limitations: public reads page by cursor, schedules can be created from an operation, D1
primary-key conflicts and MySQL first sequence allocations behave like the other databases, telemetry keeps token
counts, `workflows list` filters by version, and every refusal message names its fix. `@xonava/adapters` now accepts
Hono 4 and 5. No migrations; every change is additive or opt-in.

### Upgrade notes

1. Nothing is required. To use the new options:
   - Cursor paging on a `CRUD()` list: declare `pagination: { strategy: "cursor", uniqueFields }` on the entity and
     pass `cursorIntegrity` to `CRUD()`. Such a route refuses `page` and `pageSize`.
   - MySQL sequences: build the store as `new DrizzleMySqlSequenceStore(transactionConnection, { provision: pool })`
     so concurrent first allocations of a key cannot deadlock. Code that reads `framework_sequences` directly must
     ignore the unallocated value `MYSQL_SEQUENCE_UNALLOCATED`.
2. Telemetry attributes such as `maxTokens` or `gen_ai.usage.input_tokens` now keep their numbers; check dashboards or
   filters that matched on the redacted value.
3. Developer-facing refusal messages were reworded (classes and codes unchanged). Tests that match exact message text
   may need updating; match on the error code instead.

### Changes

#### Public reads page by cursor

Public list routes accept `cursor`, `before` and `limit` through `CRUD()`, on the same handler as authenticated lists,
so projection, query limits, client-identity rate limits and cache separation apply on every page. A cursor is bound to
its entity, filters, fields, sort, scope and exposure: one minted on a public route is refused on an authenticated route
and the reverse. The OpenAPI document and the typed client (`CrudCursorPageInfo`) describe cursor lists.

#### Create schedules from an operation

`createScheduleFromOperation` creates a cron schedule whose durable execution authority the framework issues from the
operation, like job enqueue and workflow start; the host no longer writes the `authority` column. It is idempotent by
schedule id and refuses forged or copied authority, cross-tenant requests, unknown jobs and invalid cron expressions.
`disableScheduleFromOperation` disables one. The PostgreSQL, MySQL and D1 schedule stores implement the new
`ScheduleWriteStore`.

#### Fixed: D1 primary-key violations are `ConflictError`

A D1 error carrying `SQLITE_CONSTRAINT_PRIMARYKEY` is classified `unique_violation` and surfaces as `ConflictError`,
as on PostgreSQL and MySQL.

#### MySQL sequences without the first-allocation deadlock

With a `provision` connection, `DrizzleMySqlSequenceStore` creates a missing counter row outside the allocating
transaction, so concurrent first allocations no longer deadlock behind a rolled-back inserter. Committed numbers stay
gapless and unique.

#### Telemetry keeps token counts

Keys such as `maxTokens`, `tokenCount` and `gen_ai.usage.input_tokens` keep numeric values. Credential keys
(`accessToken`, `idToken`, `refresh_token`...) and any non-number under a count key are still redacted.

#### `xonava workflows list --version`

The CLI and the `workflows.list` admin operation filter workflow instances by definition version.

#### Every refusal message names its fix

The legacy refusal-message baseline is empty: every developer-facing refusal says what was refused, why, and how to fix
it. The checker also follows helper functions and errors that build their own message.

#### Hono 5

The `@xonava/adapters` peer range for `hono` is `^4.0.0 || ^5.0.0`; CI runs the Hono adapter tests against both.

#### Documentation

Deployment requirements and per-version upgrade steps moved from Known limitations into a new
[upgrading guide](docs/guides/upgrading.md).

## [0.8.2] — 2026-12-17

A maintenance release: the first published through npm trusted publishing, with refreshed package READMEs and one
performance fix. No migrations and no API changes.

### Upgrade notes

1. Nothing to change. Every release is now published by the repository's Publish workflow through npm trusted
   publishing, with provenance.

### Changes

#### Package READMEs for the public release

The README of each package, shown on its npm page, lists the current entry points (`@xonava/core/admin`, the adapters
`cli`, `migrate`, `opentelemetry` and `openfeature` subpaths, route contracts and `createOperationClient`, and
`@xonava/testing/contracts/read-consistency`), the optional OpenTelemetry and OpenFeature peers, the `xonava` command, and
links to the errors guide, CLI reference and changelog. The `@xonava/adapters` `bin` path is written as
`dist/cli/bin.js`, the form npm stores, so publishing no longer rewrites the manifest.

#### Fixed: audit redaction stays linear on inputs dense in `@`

The audit sanitizer's text redaction memoised its per-`@` domain analysis in a `Map`, whose growth made the cost per
character roughly triple between 200 kB and 3.2 MB of adversarial input. A position-indexed typed array keeps it flat
(3.2 MB: from about 950 ms to 171 ms). Output is unchanged.

## [0.8.1] — 2026-12-17

Developer experience, all additive: OpenAPI and a typed client for every route, opt-in public reads, served API docs
and a breaking-change check, `xonava migrate` and `xonava doctor`, refusals that say what to change, and a
getting-started guide with runnable examples. Planned as 0.9.0; nothing in it changes existing behaviour, so it ships
as a patch.

### Upgrade notes

1. Xonava is MIT licensed again and published to the public npm registry (npmjs.org) with provenance. Install with a
   plain `npm install @xonava/core`; drop any `.npmrc` line or token that pointed `@xonava` at GitHub Packages.
   Releases are published by the repository's Publish workflow through npm trusted publishing.
2. No migrations and no breaking changes. Existing applications upgrade without edits.
3. Applications that pass `reportError` to an HTTP adapter now receive the 401, 403 and 5xx errors the CRUD and write
   handlers answer themselves; before, those were silent. Check that the reporter tolerates the extra volume.
4. Refusal messages were rewritten. Code that matches on message text should match on the error class and `code`
   instead; both are unchanged. The fix is also available as `error.remedy`.
5. Optional: declare route contracts for custom operations, `publicRead` on entities that need anonymous reads,
   serve the docs with your adapter's `…ApiDocs…` helper, and apply framework migrations with `xonava migrate apply`
   or the migrators in `@xonava/adapters/migrate`.

### Changes

#### OpenAPI and typed client for every route

OpenAPI and a typed client for every route, not only `CRUD()`. (1) `defineRouteContract` and `contractSchema` (`@xonava/adapters/openapi`) declare a custom operation or hand-written endpoint once: method, `{param}` path, path and query parameters, a JSON body, the success body, the error codes it adds by status, its idempotency policy (`required`, `derived` or `forbidden`; a write must declare one), `If-Match` versioning, exposure (`authenticated` or `public`), rate limiting, CSRF and named examples. Scalars are entity field descriptors, so they are described exactly as entity fields are; the same declaration gives the JSON Schema and the TypeScript types. A contract is accepted only from `defineRouteContract` (a spread copy, a JSON round trip or a cast is refused). (2) `generateOpenApiDocument` takes `operations` (a contract, or `{ contract, binding }` to have the compiled route binding checked for transport, method, path and exposure) beside the CRUD resources, with the same fail-closed validation (duplicate operation ids, two routes on one method and path template, a missing security scheme) and the same error responses (shared names for a status and codes CRUD already documents). `OpenApiCrudResource.examples` and a contract's `examples` are emitted as media-type and parameter examples and checked against their schemas at generation: an example that does not match fails generation. The document type is unchanged apart from these optional additions, and a document without them is byte-identical. (3) `createOperationClient` (`@xonava/adapters/client`) is the typed client for contracts, sharing one transport with `createCrudClient` (base URL, headers, `Idempotency-Key` and `If-Match` behaviour, error envelopes, no throw for an HTTP error status): input and output types are inferred from the declaration, a call that does not match the contract's schemas is refused before sending, and an error whose status or code the document does not list is `UNEXPECTED_RESPONSE`. (4) `assertOpenApiMatchesHandlers` takes `operations`, a fixture per `operationId` with a valid request and requests that provoke each declared error: it holds the real handler to the contract (a field outside the declared output, an undeclared status or error code, a missing or unenforced `Idempotency-Key`, `If-Match` or required query parameter, a session requirement that is not honoured, a header the handler needs that the document omits) and reports the declared statuses no scenario provoked. (5) The JSON Schema subset validator moved to `@xonava/core/serialization` (`validateJsonSchema`, `unsupportedSchemaKeywords`) so that generation and the behaviour check run one function; `@xonava/testing/openapi` still exports it. Unit, type-level, golden, client/document agreement and behaviour tests cover it; see `docs/guides/declare-route-contracts.md` and `docs/spec/openapi.md`.

#### Public reads

Add opt-in public reads. An entity can declare `publicRead` (anonymous ABAC policies, an explicit field projection and query limits) so its list and detail CRUD routes can be bound to a `public` route. The anonymous request flows through the normal authorization, scope, soft-delete, budget and projection pipeline, is rate limited by client identity, never mixes cache entries with authenticated reads, and is documented in OpenAPI with `security: []` and only the projected fields. Create, update and delete stay authenticated-only.

#### Served API docs and a breaking-change check

Served API docs and an OpenAPI breaking-change check, both opt-in. Each HTTP adapter can serve the generated OpenAPI document (`<mount>/openapi.json`) and a self-contained docs page (`<mount>/`): `createHonoApiDocsApp`, `createExpressApiDocsRouter`, `fastifyApiDocsPlugin`, `createFetchApiDocsHandler` and `createNextApiDocsRoutes`, all over one shared `createApiDocsHandlers` in `@xonava/adapters/http`. Nothing is served unless the application calls one, and `access` is required with no default: `{ authenticate }` (the caller must satisfy the application's own check, otherwise 401 and none of the document) or `{ public: true }`. The page contains no script and loads nothing from another origin, escapes everything it renders, and both routes send `Cache-Control: no-store`, `X-Content-Type-Options: nosniff` and a Content-Security-Policy of `default-src 'none'`. `diffOpenApiDocuments` and `formatOpenApiDiff` in `@xonava/adapters/openapi` classify the differences between two OpenAPI documents as `breaking` or `additive`, direction-aware and deterministic, failing closed on keywords they do not understand. `npm run verify:openapi` (part of `verify` and CI) holds the document generated for a fixture application to the committed baseline `docs/governance/openapi-baseline.json`: any difference fails, breaking ones marked, and a breaking change is declared by updating the baseline in the same pull request. See `docs/guides/serve-api-docs.md`, `docs/spec/openapi.md` and `docs/KNOWN-LIMITATIONS.md`.

#### Framework schema commands

The `xonava` CLI gains framework schema commands. Additive.

- `xonava migrate status` lists the framework's own migrations and which are applied, from the `xonava_schema_version` records and the same schema check the compiled plan uses. It exits 0 only when the schema is current, else 5.
- `xonava migrate apply --yes [--dry-run]` applies the missing framework migrations in order on PostgreSQL, MySQL and D1, under a lock (PostgreSQL advisory lock, MySQL `GET_LOCK`, a lease row on D1), stops at the first failure and names the migration, and refuses a database whose framework schema is newer than the CLI knows. Without `--yes` it is refused (exit 2); `--dry-run` only prints the plan. It never applies application migrations.
- `xonava doctor` checks the project's wiring (database reachable, schema up to date, audit sink, provider capabilities against the project's entities and operations, read sources, ports for jobs, workflows, child workflows and the outbox), lists pass, fail and skip with the fix for each failure, and exits 6 if any check failed. It is read-only.
- `@xonava/core/admin` adds the operator actions `schema.status` (read) and `schema.apply` (confirmed mutation), the `schema` port group of `defineOperationsConfig`, and the matching result types. They go through the application's authorizer and audit like every other operator action.
- `@xonava/adapters/migrate` (new, Node only) exports `createPgSchemaMigrator`, `createMySqlSchemaMigrator` and `createD1SchemaMigrator`.

#### Refusals that say what to change

Refusals say what to change. Developer-facing refusals (configuration, entity and operation definitions, strict mutation authority, effects, read consistency, savepoints, durable codecs, workflows, the CLI and the typed client) now name what was refused, why, and end in `Fix: <the change>`. The change is exposed as `FrameworkCoreError.remedy`. Error classes, codes, categories and `instanceof` are unchanged, and the safe message and public code of every error are unchanged. Messages no longer interpolate tenant identifiers or supplied row values. A new `verify:refusals` check, part of `npm run verify`, fails when a refusal lacks the clause, and a shrink-only baseline lists the messages written before the rule. Code that matched the exact text of a refusal message must match the new text or, better, the error class and code.

#### Fixed: `reportError` on the HTTP adapters

Fix `reportError` on the Hono, Fetch, Next.js, Express and Fastify adapters never firing for errors raised inside the CRUD and write handlers. Those handlers answered their own errors with a module-level handler that had no reporter, so 401, 403, 500 and 5xx refusals were silent to the application. The adapter now hands its reporter to the handler for the request it serves, so list, detail, create, update, delete, write-handler and idempotent-replay-recovery errors reach it. What is reported is unchanged and now documented: unexpected errors, and framework errors answered 5xx, 401 or 403. A reporter that throws or rejects no longer changes the response. Response bodies and messages are unchanged.

#### Fixed: linear-time remedy and base URL parsing

Reading `error.remedy` from an error message and removing the trailing slashes of a typed client's `baseUrl` now run
in linear time on any input. Both used a regular expression that could backtrack quadratically on long runs of
whitespace or slashes (CodeQL `js/polynomial-redos`). A `Fix:` clause that is only whitespace no longer yields a
whitespace remedy; `remedy` is absent instead.

#### Getting started and examples

The getting-started guide is rewritten for application developers, from an empty folder to a tested API.
`examples/hono-postgres` and `examples/cloudflare-d1` are runnable applications consumed through the packages' public
exports; CI builds and tests them, checks that every guide snippet matches their source, and runs one against the packed
packages installed outside the workspace.

## [0.8.0] — 2026-12-12

Durability: operation savepoints, durable field codecs applied by persistence, child workflows started in the parent's
transaction, and workflow definition pinning, which is now the only dispatch behaviour.

### Upgrade notes

1. **Apply the child-workflow migrations** before running workers of this version: PostgreSQL
   `0012_workflow_children.sql`, MySQL `0014_workflow_children.sql`, D1 `0013_workflow_children.sql`. They add nullable or
   defaulted columns and keys to the workflow table and record themselves in `xonava_schema_version`; existing instances
   become top-level roots.
2. **Workflow definition pinning is always on.** Remove the `pinning` option from `dispatchWorkflows` (passing it at all,
   `false` included, is refused with `WorkflowDefinitionError`). Each instance runs on the version stored with it and is
   never upcast on claim, so before upgrading, register every version that still has running instances in every worker,
   or move those instances forward with `xonava workflows migrate <instance-id> --to-version <n> --yes`. An instance whose
   version no worker registers is deferred (`workflow.dispatch.version_deferred`), never run on another version. The
   event's `pinned` attribute is gone.
3. **D1 operator authorization plans** must include `workflowVersion` and `variables` among the writable fields (they are
   in `D1_ADMIN_WRITABLE_FIELDS`) for `workflows.migrate`.
4. Optional: declare `savepoints: true` in an operation's atomicity to use `operation.savepoint` (PostgreSQL and MySQL;
   refused on D1), give `custom` fields a `durableCodec` with a `preserves` declaration, and enable child workflows with
   `childWorkflows` on `dispatchWorkflows`.

### Changes

#### Workflow definition pinning by default (breaking)

Breaking: workflow definition pinning is the only behaviour and the `pinning` option of `dispatchWorkflows` is removed, mirroring the `requireMutationPlan` flip in 0.5.0 and the `strictEffectTyping` flip in 0.7.0. Each instance runs on exactly the definition version stored with it (`workflow_version`); the dispatcher no longer upcasts a claimed instance to the newest registered version and no longer persists an upcast. An instance whose version the worker does not register is handed back (`deferred`, `workflow.dispatch.version_deferred`) and never run on another version. Passing `pinning` at all (`true`, `false` or `undefined`) is refused with a `WorkflowDefinitionError` that says the option was removed in 0.8.0 and pinning is always on, as 0.5.0 and 0.6.0 refused their removed options; `WorkflowDispatchOptions.pinning` no longer exists, and the `pinned` attribute of `workflow.dispatch.version_deferred` is gone (it was always `true`). `registry.decode` and `planWorkflowMigration` still upcast, so `workflows migrate` is unchanged. To migrate, remove the option, then register every version that still has running instances in every worker, or move those instances forward with `xonava workflows migrate <instance-id> --to-version <n> --yes` before upgrading. No schema change. See "Upgrading to 0.8.0: workflow definition pinning" in docs/KNOWN-LIMITATIONS.md.

#### Workflow definition pinning and migration

Workflow definition pinning. The dispatcher runs each instance on exactly the definition version stored with it (`workflow_version`, written when the instance starts) and never upcasts it: an instance whose pinned version the registry does not hold is handed back (`deferred`, `workflow.dispatch.version_deferred`) and is never run, failed or compensated on another version. An instance moves to a newer version only through `planWorkflowMigration({ instance, registry, toVersion })` and the store's `migrateVersion(plan)` (`DrizzlePgWorkflowStore`, `DrizzleMySqlWorkflowStore`, `DrizzleD1WorkflowStore`, and `createD1WorkflowAdminBatch().migrateVersion` for D1 atomic batches), exposed as the operator action `workflows.migrate` and `xonava workflows migrate <instance-id> --to-version <n> --yes` under the same authorization and transactional audit as the other operator actions. The plan upcasts the variables through the registry's upcasters and fails closed for a terminal or compensating instance, a downgrade, the same version, an unregistered target, a missing upcaster, state the target does not decode, a target that lacks the current step or a compensation handler, and an authority that does not allow the target version. It is issued by core (a literal, spread copy, JSON round trip or cast is refused by the stores) and applied as one compare-and-set on the stored version, revision, status and a free lease, so a worker's claim beats it and a worker fenced out by it cannot commit. `startRegisteredWorkflow` starts an instance only on a registered version and step. `workflows list` shows `workflowVersion` in the CLI table. No schema change and no migration: an instance written before this release is pinned to the `workflow_version` its row stores. `AdminWorkflowPorts.registry` (the registry migrations are planned against) and `WorkflowAdminPort.migrateVersion` are optional, so existing operations configs are unaffected; on D1 the authorization plan's writable fields must now also include `workflowVersion` and `variables` (they are in `D1_ADMIN_WRITABLE_FIELDS`). See "Upgrading to 0.8.0: workflow definition pinning" in `docs/KNOWN-LIMITATIONS.md` and the definition pinning section of `docs/spec/workflow.md`.

#### Operation savepoints

Opt-in operation savepoints. A mutation operation that declares `atomicity: { kind: "standard", mode: "required", savepoints: true }` can run a step with `await operation.savepoint(async step => ...)`. When the step throws, its writes are rolled back to a database savepoint, and so are the audit, outbox and idempotency rows, cache invalidations and effects it registered. The operation continues and the step's own error is rethrown unchanged. When the step succeeds its work joins the parent, and savepoints nest. The step receives a scoped mutation context that goes through the same repository, authorization and mutation-plan pipeline, and the query, deadline, nesting-depth and deferred-effect budgets count across savepoints. Retry-safe effects registered in a step are held until the outermost step succeeds. Using a savepoint without declaring it, outside a transaction, after the attempt ended, from a stale, sibling, parent or forged handle, or concurrently on one transaction is refused with a typed error. Providers declare the new guarantee `transaction.savepoint` (`execution["transaction.savepoint"]`, `SavepointProvider`, `supportsSavepoints`, `declaresSavepoints` in `@xonava/core/persistence`); PostgreSQL and MySQL prove it with conformance scenarios, D1 declares it unsupported and an operation that opts in is refused before any I/O. A failed `ROLLBACK TO SAVEPOINT` (for example a MySQL deadlock that already discarded the transaction) is fatal for the operation and keeps its classification so whole-operation retry still applies. Certification derives `transaction.savepoint` for operations that opt in. Opt-in, nothing changes for operations that do not declare it. See `docs/spec/operations.md` (Savepoints) and `docs/KNOWN-LIMITATIONS.md`.

#### Persistence codecs

Persistence applies a field's durable codec on every write and read. A `custom` field with a `durableCodec` is no longer refused at definition time. The Drizzle PostgreSQL, MySQL and D1 repositories encode writes (round-trip checked with `assertDurableRoundTrip`, canonical JSON, fail closed with no partial write) and decode rows; the CRUD handlers, the OpenAPI document (the codec's `encodedSchema`) and the typed client use the encoded form as the wire form; semantic atomic-batch commands carry the encoded form and are checked against it; audit and outbox images are the encoded form. Codecs gain an optional `preserves: { equality, order }` declaration: `eq`, `neq` and `in` need equality, range operators, sorts and cursor pagination need order, text, boolean and array operators are never allowed, and a use that is not allowed is a `ConfigurationError` (400 for a caller's HTTP filter or sort) at entity definition, plan, request and ABAC policy time. New in `@xonava/core/persistence`: `withDurableCodecs`, `encodeDurableFields`, `decodeDurableFields`, `assertEncodedDurableFields`, `assertDurablePredicate`, `assertDurableSort`, `durableFieldBindings`, `hasDurableFields`; `PersistenceCapabilities.durableCodecs` (all three Drizzle providers declare it). `defineDrizzleEntity` accepts `durableCodecs` and `entity.fields` overrides for codec columns. Unit, contract, adversarial and differential tests (codec entity against an equivalent plain entity) run on PostgreSQL, MySQL and D1. The entry in `docs/KNOWN-LIMITATIONS.md` is replaced by the limits that remain.

#### Child workflows

Child workflows (opt-in, additive). A workflow step's `next`, `wait` or `sleep` result may carry `children` (`{ key, workflowType, workflowVersion, variables }` only); core plans them from the parent's stored row and the stores insert them in the same transaction (D1: batch) as the parent's fenced commit, so a rolled-back, stale-fenced or replayed commit starts nothing (or nothing twice; the id is `wfchild:<parentId>:<key>`). A child runs in the parent's execution scope with authority derived by core through `deriveDurableExecutionAuthority` (never wider, never caller-supplied); plans are core-issued objects that stores refuse to accept as literals, copies, JSON round trips or casts. `childWorkflows: { maxDepth?, maxChildrenPerParent?, maxTreeSize? }` on `dispatchWorkflows` enables the feature (defaults 4, 32 and 256; ceilings 16, 1000 and 10000) and the stores enforce the limits atomically (the tree-wide one under the root's row lock), failing closed (`CHILD_DEPTH_EXCEEDED`, `CHILD_LIMIT_EXCEEDED`, `CHILD_TREE_LIMIT_EXCEEDED`, `CHILD_KEY_DUPLICATE`, `CHILD_PARENT_MISMATCH`, `CHILD_PLAN_INVALID`). A commit that would complete a parent while a child has not ended fails the step (`CHILD_LIVE_AT_COMPLETION`) and cancels those children. Each tick the dispatcher delivers ended children's results into the parents' signal waits (`workflow.child.<key>`, receipt id = child id, so duplicates wake the parent once); the resumed step reads `context.childResult` (succeeded, failed or cancelled), built from the child's own row. Cancelling a parent, or a parent that fails or compensates, cancels its live descendants at every depth in the same transaction. The names `wfchild:` and `workflow.child.` are reserved to core. `WorkflowView` and `xonava workflows get` show the parent, key, depth and children. Requires the new migrations: PostgreSQL `0012_workflow_children.sql`, MySQL `0014_workflow_children.sql` (also adds `has_children`, `root_id` and `tree_size`), D1 `0013_workflow_children.sql` (they add nullable or defaulted columns and keys to the workflow table, and the framework schema check lists them); nothing changes for instances without children until a dispatcher opts in. See "Child workflows" in `docs/spec/workflow.md` and `docs/KNOWN-LIMITATIONS.md`.

## [0.7.0] — 2026-12-11

Composition and operability: read consistency classes from the repository to the HTTP route, typed retry-safe and
commit-only effects (strict by default), relations with authorized includes and typed include results, an operations CLI
whose actions commit atomically with their audit record on PostgreSQL, MySQL and D1, and an OpenFeature bridge.

### Upgrade notes

1. **Apply D1 migration `0012_assertion_retention`** before running workers of this version. It adds `created_at_ms` to
   `idempotency_assertions`. There are no PostgreSQL or MySQL migrations.
2. **Effects are typed by default.** `addBestEffortEffect(name, fn)` is refused with `UntypedEffectError` unless the
   environment sets `strictEffectTyping: false`. Replace it with `await addEffect(commitOnlyEffect({ name, run: fn }))`, or
   use `retrySafeEffect` for work that may run once per transaction attempt.
3. **Typed client:** pass `consistency` in the read options (`{ consistency }`) instead of the list query.
4. **HTTP behaviour:** an `include` parameter on a route without an include allowlist is a 400; a read that declares a
   consistency class bypasses the response cache; the detail route now honours and validates `consistency`.
5. **Operator prune** commits one batch per transaction with one audit record per batch; a failure after the first batch
   is reported in the result (`stoppedBy`) instead of rolling everything back.
6. Optional: declare `readConsistency` on routes and a `readSource` on providers, `relations` and `includes` on entities,
   wire `@xonava/adapters/cli` with `defineOperationsConfig`, schedule `assertionRetentionPrune` on D1, and use
   `@xonava/adapters/openfeature`.

### Changes

#### Strict effect typing by default (breaking)

Breaking: `strictEffectTyping` now defaults to on, mirroring the `requireMutationPlan` flip in 0.5.0. Unless the environment sets `strictEffectTyping: false`, the untyped `addBestEffortEffect(name, fn)` is refused with `UntypedEffectError` and the effect never registers; only effects issued by `retrySafeEffect` and `commitOnlyEffect` are accepted. Only an explicit `false` opts out, the flag resolves to a concrete boolean on every run context, and nested operations inherit it. To migrate, replace `addBestEffortEffect(name, fn)` with `await addEffect(commitOnlyEffect({ name, run: fn }))`, or set `strictEffectTyping: false`. Core's own effects (audit, nested hand-off) are already typed, so no framework path needs the opt-out. See "Upgrading to 0.7.0" in docs/KNOWN-LIMITATIONS.md.

#### Retry-safe and commit-only effects

Retry-safe and commit-only operation effects. `retrySafeEffect` and `commitOnlyEffect` issue core-registered descriptors (a literal, spread copy, JSON round trip or cast is refused with `UntypedEffectError`); `operation.addEffect` runs a retry-safe effect once per transaction attempt and defers a commit-only effect to commit, discarding it when its attempt is rolled back or retried, so it runs exactly once. A commit-only effect that cannot be deferred is refused with `EffectNotDeferrableError`. Opt in with `createOperationContext({ strictEffectTyping: true })` to refuse the untyped `addBestEffortEffect`; untyped effects keep their behaviour in 0.6.x and the flag defaults to on in 0.7.0.

#### Read consistency classes

Read consistency classes. A read declares `strong`, `session`, `transaction`, `eventual` or `{ class: "bounded-stale", maxLagMs, fallbackToPrimary? }`; core selects the source that proves the class and fails closed with `ReadConsistencyUnprovableError` when none can (no transaction, lag unknown or over the bound, no source). Inside an operation transaction every class is promoted to `transaction`, so a weaker class never reads a replica that cannot see the transaction's writes. Replicas report lag through the new `SourceLagPort`; `createPgReplicationLagPort` and `createMySqlReplicationLagPort` implement it, and `pgDatasourceCapabilities`, `mySqlDatasourceCapabilities`, `d1DatasourceCapabilities` and `d1ReadSource` declare what each adapter proves (D1 never proves `transaction`). `TrustedPersistenceRouter.resolveRead` routes a read; a selection is issued by core and a forged, copied or cast one is refused. Additive and opt-in: a repository still proves `strong` only until its provider is given a `readSource`, and existing read model definitions load unchanged. New `@xonava/testing/contracts/read-consistency`.

#### Read consistency over HTTP

HTTP reads can ask for `bounded-stale`. The list and detail routes take `consistency=bounded-stale&maxLagMs=<ms>` next to the existing `strong`, `session` and `eventual`. Each route declares what it accepts in the entity's new `readConsistency` (`list` and `detail`: `allow`, `minLagMs`, `fallbackToPrimary`): a class outside `allow`, a bound below `minLagMs`, a malformed or negative bound, `transaction` and any `fallbackToPrimary` from the caller are 400, and the fallback is the route's alone. A bound no replica can prove is a retryable 503 (`READ_LAG_EXCEEDED`, `READ_LAG_UNKNOWN`, with `Retry-After`). A read that declared a class reports what served it in `x-xonava-read-source`, `x-xonava-read-lag-ms` and `x-xonava-read-fallback` (and `ListResult.readSource` / `ReadSourceReport` in core). `CRUD()` takes an optional `resolveReadPersistence` to route a declared read through `TrustedPersistenceRouter.resolveRead`. Included relations are read through that same persistence and class, so one response comes from one source; an included entity whose own read route does not accept the class or bound makes the request a 400. OpenAPI documents the parameter with the route's enum and bounds, the headers and the 503 codes. Additive and opt-in: a route that declares nothing accepts exactly the three classes it did before.

Behaviour changes to be aware of:

- Typed client: `consistency` is no longer part of the list query (`CrudDefaultListQuery`); pass it in the read options (`{ consistency }`), where it is checked against the route's policy before the request is sent. Results now carry `readSource`.
- A read that declares a class bypasses the response cache (it is neither served from nor stored in it), so the headers always describe the read that ran.
- The detail route now honours `consistency` (it previously ignored it) and validates it like the list route.

#### Relations with authorized includes

Relations with authorized includes, additive and opt-in. `defineEntity` accepts `relations` (one-to-one, many-to-one, one-to-many, by key), a per-route `includes` allowlist and `includeLimits`. CRUD list and detail accept an allowlisted `include` parameter: every included entity is authorized by its own read policy, field plan and tenant scope before the root is read, rows its predicates deny are omitted, one budget (depth, relations, queries, fan-out, rows) covers the whole tree and fails closed with 400, and lookups are batched per node. `@xonava/core/operation` adds `createPlanIncludeReader` for plan-constrained reads. OpenAPI documents the `include` parameter and the included shapes; `createCrudClient` takes a typed `include` option. A request with `include` to a route without an allowlist is now 400 instead of ignored. See docs/spec/relations.md.

#### Typed include results in the client

The typed CRUD client infers included relations. `defineEntity` carries each relation's name, cardinality and target type (through the lazy `() => Target` thunk, so cycles work) and the route include allowlists as literal types, in two new type parameters of `CompiledEntityDefinition` and `defineEntity`. `client.get(id, { include: ["author", "posts"] })` then returns `author: Author | null` and `posts: Post[]`, nested paths such as `posts.comments` are typed to the depth the allowlist reaches, and a path outside the route's allowlist does not compile. Types only: no runtime change. `CrudRecordWith` now makes requested relations required (the server always attaches them). TypeScript infers type parameters all or none, so a definition declared with explicit row type arguments passes the relations and includes as the eighth and ninth type arguments, or keeps using the explicit type argument of `get` and `list` as an override. New types: `RelationTo`, `NoRelations`, `NoIncludes`, `RELATION_TYPES` (`@xonava/core/entity`), `CrudIncludedRelations`, `CrudIncludePaths` (`@xonava/adapters/client`).

#### Operations CLI

Add the operations CLI (opt-in, additive). `xonava` lists, inspects, retries, cancels and prunes jobs, workflows and outbox deliveries through the application's own stores, authorization and audit trail.

- `@xonava/core/admin`: `defineOperationsConfig`, `createAdminRunner` and the validated operator actions. Every action runs as an operation under the operator identity the application resolves; destructive actions need `confirm: true`.
- Optional `JobAdminPort`, `WorkflowAdminPort` and `OutboxAdminPort`, implemented by the PostgreSQL, MySQL and D1 stores (`list`, `requeue`/`reopenCompensation`), with `retryWorkflowCompensation` and `requeueOutboxDelivery` as the pure transitions.
- `@xonava/adapters/cli` and the `xonava` bin: `node:util` argument parsing, `--json` output, documented exit codes, SIGINT cancellation.
- Atomic audit: each group of ports is an `AdminPortsBinding` bound per action to the operation's persistence. `bindPgAdminPorts` and `bindMySqlAdminPorts` build the stores over the operation's transaction (store writes and the audit record commit or roll back together); `staticAdminPorts` (D1) serves reads and refuses every change.
- The MySQL audit sink now hands Drizzle ordinary objects for audit values the framework freezes without a prototype (it failed to insert such values).

#### Operator actions on D1

The operations CLI changes data on D1. Job retry and cancel, workflow retry and outbox retry and prune run as one atomic D1 batch with their audit record, each a compare-and-set pinned to the row as it was read: a row that changed meanwhile aborts the batch (no audit record, no change) and the action is planned again, so a lost race reports "not applied" as on PostgreSQL and MySQL. Cancelling a leased job with `--force` fences the worker out. Opt-in: give the D1 stores to `atomicBatchAdminPorts` (`@xonava/core/admin`) with `createD1JobAdminBatch`, `createD1WorkflowAdminBatch` and `createD1OutboxAdminBatch` (`@xonava/adapters/drizzle-d1`), and list `D1_ADMIN_WRITABLE_FIELDS` as writable in your authorization plan. A D1 prune changes at most 49 rows per run. `workflows.cancel` and the three cross-table prunes stay refused on D1. Also fixes the MySQL and PostgreSQL operation bindings: a multi-row `jobs.prune` failed on MySQL (array binding) and the outbox backend prune failed on PostgreSQL (timestamps returned as strings).

#### OpenFeature bridge

OpenFeature alignment for feature flags, additive and opt-in. `@xonava/adapters/openfeature` adds `createOpenFeatureFlagProvider` (a Xonava `FeatureFlagProvider` over an OpenFeature client), `createXonavaOpenFeatureProvider` (an OpenFeature server `Provider` over a Xonava provider) and `createOpenFeatureTelemetryHook`; `@openfeature/server-sdk` is an optional peer dependency loaded only by that subpath, and core gains no dependency. `@xonava/core/feature-flags` adds the documented flat evaluation-context mapping (`featureFlagContextFromOperation`, `validateFeatureFlagContext`, `toFlatFeatureFlagContext`, `fromFlatFeatureFlagContext`), `createGuardedFeatureFlagProvider` (fact validation, stale-fact re-evaluation, fail-closed errors) and the `feature_flag.evaluated` telemetry event.

#### D1 guard row retention

D1 guard rows can be pruned. Every D1 atomic batch that updates or deletes, or commits an idempotency key, writes a guard row to `idempotency_assertions`, and nothing deleted them. Migration `0012_assertion_retention` adds `created_at_ms`, the batches stamp it, `createDrizzleD1AssertionRetention` (`@xonava/adapters/drizzle-d1`) deletes guard rows older than a window in bounded batches, and `assertionRetentionPrune` (`@xonava/core/execution`) registers it with the retention runner. Opt-in: nothing is deleted until you schedule it. Apply `0012` before running workers of this version.

#### Operator prune per batch and smaller fixes

Operator prune is one transaction per batch. `jobs.prune`, `jobs.prune-progress`, `workflows.prune-signals`, `outbox.prune` and `outbox.prune-table` now run each batch as its own operation: one transaction, the batch's deletes, and one `admin.<action>` audit record (its input carries `maxBatches: 1`), so a failure stops at a batch boundary, never mid-batch. A failed first batch throws and deleted nothing; a failure after committed batches is reported as the prune's result (`stoppedBy: "error"`, `aborted` or `time`, with the rows deleted so far). `--max-batches` still bounds the run. Previously all batches shared one transaction and one audit record. The MySQL job store no longer issues `SAVEPOINT` as query text when it dead-letters an expired final-attempt lease (the operator transaction shim refuses it): the history row is written first by one `INSERT ... SELECT` and then the job is updated. `@xonava/adapters` also simplifies `buildCrudIncludeConfig` in the CRUD include path (no behaviour change). Tests: a real-process SIGINT test of the `xonava` bin, application-scoped includes and the cross-scope 403 on PostgreSQL, MySQL and D1, and a mutation score of 96% for the include reader.

## [0.6.0] — 2026-12-02

The execution contract: atomic batches under authorization plans, composition (deadlines and cancellation on every port, a
declared idempotency policy on every mutation, one fencing token), an OpenTelemetry bridge, and OpenAPI with a typed client.

### Upgrade notes

There are no database migrations in 0.6.0. The changes are in code:

1. **Declare `idempotency` on every mutation**: `{ mode: "required" }`, `{ mode: "derived", key }` or `{ mode: "forbidden" }`. Remove
   `scope.idempotency` from `CRUD()` configuration and `idempotencyRequirement` from route bindings; both are refused.
2. **Move atomic-batch mutations to `commands: "semantic"`** and build them with `insertCommand`, `updateCommand` and `deleteCommand`.
   `unconstrainedCommands` is refused; opaque batches run only with `requireMutationPlan: false`.
3. **Custom store implementers**: job, schedule, workflow, job-progress, inbox, outbox and lease methods take a `FencingToken`
   (`fence`) instead of `workerId`/`claimToken` pairs, and a stale fence is refused as `"fenced-out"` / `FencedOutError`.
4. **CRUD behaviour**: CRUD routes must be bound to authenticated routes, and an update that changes nothing is a 400
   `VALIDATION_ERROR`.
5. Optional: pass a `tracing` port (`@xonava/adapters/opentelemetry`) and generate OpenAPI or the typed client from your `CRUD()`
   modules.

### Changes

#### Atomic batch: semantic commands constrained by authorization plans

Add semantic atomic-batch commands, so an atomic-batch operation can run under a mutation plan. This is the core command model and plan enforcement; database adapters translate the commands in a later change.

- **Command set.** `@xonava/core/persistence` exports the closed, versioned `AtomicBatchCommand` union (`insert`, `update`, `delete`, `audit`, `outbox`, `idempotencyCommit`, `cacheGeneration`), constructors that validate and freeze (`insertCommand`, `updateCommand`, `deleteCommand`, `auditCommand`, `outboxCommand`, `idempotencyCommitCommand`, `cacheGenerationCommand`), `normalizeAtomicBatchCommand`, and the optional provider port `SemanticAtomicBatchProvider` (`capabilities.semanticAtomicBatch`, `executeSemanticAtomicBatch`) with `supportsSemanticAtomicBatch`.
- **Opt in with `commands: "semantic"`.** An atomic-batch definition that declares it returns these commands from `prepare()`. Core re-validates every command, accepts a restricted or unrestricted mutation plan, lets an insert or update set only `writableFields`, requires an insert's values to satisfy the plan's row predicate, and adds the plan's row predicate (and the update post-image residual) to every update and delete condition, using the same helpers as plan-constrained repositories. `commands: "semantic"` together with `unconstrainedCommands` is a `ConfigurationError`, as is a semantic definition on a provider without the capability. Opaque atomic batches are unchanged.
- **`@xonava/testing`:** `createInMemorySemanticBatchProvider` (the all-or-nothing reference provider) and `runSemanticAtomicBatchContractTests`, the contract the PostgreSQL, MySQL and D1 adapters will pass.

#### Atomic batch: adapters run semantic commands; `unconstrainedCommands` removed

Translate semantic atomic-batch commands in the PostgreSQL, MySQL and D1 adapters, move the CRUD handlers onto them, and remove `unconstrainedCommands`.

- **Breaking: `unconstrainedCommands` is removed** from `AtomicBatchOperationDefinition`, the standard mutation's `atomicBatch` fallback and the validator. A definition that still declares it is a `ConfigurationError` naming the removal. Under strict mutation authority (the default) an opaque atomic-batch mutation is now always refused with a `ConfigurationError` that names `commands: "semantic"`; with `requireMutationPlan: false` opaque batches run as before.
- **Migrating.** Declare `commands: "semantic"` on the definition (or on the `atomicBatch` fallback) and return commands built with `insertCommand`, `updateCommand` and `deleteCommand` (plus the audit, outbox and receipt commands) instead of adapter-bound values. Return an explicit plan from the authorizer (`createUnrestrictedMutationPlan` for a row-unconstrained handler). If you cannot migrate yet, create the operation context with `requireMutationPlan: false`.
- **Adapters.** `createDrizzlePersistenceProvider` for pg, mysql and d1 report `capabilities.semanticAtomicBatch` and implement `executeSemanticAtomicBatch`: pg and mysql in one transaction, d1 in one `db.batch` with the mutation-assertion guard, so a conditional update or delete that matches no row fails the whole batch with `ConflictError` (d1 needs `mutationAssertionTable` for updates and deletes). Pass `auditTable`, `outboxTable` and `mapOutboxRecord`, `idempotencyTable`, and `tagGenerationTable` (pg) or `tagGenerationStore` (mysql) to use the matching commands.
- **Tenant scope.** `createTenantScopedPersistenceProvider` forwards the capability and attenuates every command (tenant injected or verified on insert, ANDed into update and delete conditions, audit, outbox, cache tags and idempotency scopes checked) before any I/O. `AtomicBatchEntityRef` gains an optional `tenantField`.
- **Behaviour change: an empty CRUD update is refused.** A CRUD update with nothing to change (body `{}`, or only undefined or stripped fields) is now a 400 `VALIDATION_ERROR` before any batch or transaction on every dialect. The interactive path used to accept it on a versioned entity as a version bump, and fail in the database on an unversioned one.
- **CRUD handlers.** The built-in create, update and delete handlers use semantic commands for their atomic-batch fallback, and `allowCrudMutation` returns the unrestricted plan on every provider, so D1 CRUD now enforces writable fields.
- **`@xonava/testing`:** `runSemanticAtomicBatchTypedTests` (type mapping, version chains, rollback of mixed batches, tenant isolation), and the `batch.semanticAtomic` conformance check, which the release check requires of every built-in adapter.

#### Every mutation declares an idempotency policy

Every mutation declares its idempotency policy; the transport-level `scope.idempotency` option is removed.

- Every operation definition with `kind: "mutation"` (standard and atomic-batch) now requires `idempotency`, one of `{ mode: "required" }`, `{ mode: "derived", key: (input) => string }` or `{ mode: "forbidden" }` (`OperationIdempotencyPolicy`, `@xonava/core/operation`). A missing, malformed or unknown policy is a `ConfigurationError` naming the allowed modes; a `derived` policy without a `key` function is a `ConfigurationError`; a read that declares `idempotency` is a `ConfigurationError`. `resolveOperationIdempotencyPolicy` exposes the validated policy to transports.
- `required`: the HTTP write handler needs the `Idempotency-Key` header and answers a missing one with 400 `REQUIRED_HEADER_MISSING`, as before. `derived`: the key is `key(input)` of the validated input and travels the same scope, fingerprint and store path as a client key; a supplied header is refused with 400 `IDEMPOTENCY_KEY_NOT_ALLOWED` (new `IdempotencyKeyNotAllowedError`, `@xonava/core/domain`); a derived key that is not a non-empty string without surrounding whitespace of at most 255 characters is a `ValidationError` before any idempotency I/O. `forbidden`: no receipt is acquired and the idempotency port is never touched; a supplied header is refused with 400 `IDEMPOTENCY_KEY_NOT_ALLOWED`.
- Operations invoked outside HTTP (nested operations, jobs) are not subject to the policy; it governs how a transport obtains the key.
- The built-in CRUD create, update and delete operations declare `{ mode: "required" }`.

- Route bindings no longer carry `mutation.idempotencyRequirement`: `mutation` is `{ allowed: boolean }`. The invariant manifest derives the route's requirement from the bound operation's policy (`required | derived | forbidden`; `optional` is gone), and `deriveGuaranteeRequirements` needs the `idempotency.atomicCommitReceipt` guarantee for `required` and `derived` operations. A route that still sets `idempotencyRequirement` is a `ConfigurationError` from `compileFramework`.

Migration:

- Add `idempotency` to every mutation definition. Use `{ mode: "required" }` where clients send keys, `{ mode: "derived", key }` where the key follows from the input, and `{ mode: "forbidden" }` where keys are never used.
- Remove `idempotencyRequirement` from route `mutation` configs (declare `idempotency` on the operation instead).
- Remove `scope: { idempotency: { required } }` from `CRUD()` and `createFrameworkWriteHandler()` configuration; setting it is now a `ConfigurationError`. The old "optional key" mode no longer exists: CRUD writes always require `Idempotency-Key` and a `createIdempotencyPort`, even where the option was `{ required: false }` or omitted on a custom write handler.
- A custom write handler that is `required` or `derived` needs `resolveResourceIdentity` and `recoverCommittedResponse`; `invalidateTags` needs a `required` or `derived` operation.
- A `derived` operation resolves its input before the reservation is taken, from the request alone; a write handler with `resolveExistingRecord` cannot be `derived` (`ConfigurationError`), use `required`.
- `@xonava/testing` fixtures and documentation examples declare the policy; the guides' `adapterDeps` now include an idempotency port.

#### One fencing token for jobs, workflows, schedules, deliveries and leases

One fencing token type and one check for jobs, workflows, schedules, inbox and outbox deliveries, leases and job progress.

- `FencingToken` (`@xonava/core/domain`): `{ resource, owner, token }`, created only by the store that grants a claim and passed back unchanged. `resource` is built by `fencingResource(kind, ...parts)` (`job:<id>`, `workflow:<id>`, `schedule:<id>`, `inbox:...`, `outbox:...`, `lease:...`); a store refuses a fence whose resource is not the one addressed, so a token never fences another resource or another component kind. New helpers: `createFencingToken`, `isFencingToken`, `fencingTokensEqual` (exact, constant-shape, no prefix matching), `fenceCovers`, `fencingResourceKind`, `FENCING_KINDS`, `FENCED_OUT`.
- One refusal everywhere: `FencedOutError` (a `StaleClaimError`, code `STALE_CLAIM`) for methods that throw; `{ applied: false, reason: "fenced-out" }` for job results; `false` for boolean methods. `WorkflowLeaseLostError` now extends `FencedOutError`.
- Port changes (breaking for custom store implementers):
  - `JobStore`: `RenewLeaseArgs`, `StartJobArgs`, `CompleteJobArgs`, `RetryJobArgs`, `ReleaseJobArgs`, `FailJobArgs` take `fence` instead of `workerId` + `claimToken`; `StoredJob.fence` carries the claim (`claimToken` and `leaseOwner` stay as data). `JobStartResult.reason` and `JobTransitionResult.reason` use `"fenced-out"` instead of `"LEASE_LOST"`. `JobProgressFence` is `{ jobId, attempt, fence }`.
  - `ScheduleStore`: `AdvanceScheduleArgs`, `ReleaseScheduleArgs`, `RenewScheduleLeaseArgs` take `fence`; `FencedScheduleClaim.fence` replaces `claimToken`.
  - `WorkflowStore`: `WorkflowFence` is `{ instanceId, revision, fence }`; `WorkflowClaim` is `{ instance, fence }`.
  - `InboxPort` / `OutboxStore`: `renew`, `acknowledge`, `scheduleRetry`, `deadLetter`, `markPublished`, `recordFailure` take `fence` in place of the token (same positions, so the `io` slots are unchanged); the pure transitions take `fence` too (`inboxClaimFence` / `outboxClaimFence` derive it from a claimed record). The stored record is unchanged.
  - `LeasePort`: `renew(resource, fence, durationMs)`, `release(resource, fence)`, `assertCurrent(resource, fence)`; `FencedLease` carries `fence` instead of `claimToken` (`fencingToken`, the monotonic counter, stays). `LEASE_IO` slots are now `renew: 3, release: 2, assertCurrent: 2`.
- No database change: `fence.owner` and `fence.token` map onto the existing owner and claim-token columns and are compared in the same SQL `WHERE` (or the same row-locked / compare-and-set transition) as before. No migration.
- `@xonava/testing`: `runFencingContractTests` with `jobFencingSubject`, `workflowFencingSubject`, `scheduleFencingSubject`, `inboxFencingSubject`, `outboxFencingSubject` and `leaseFencingSubject`, run against in-memory models and the PostgreSQL, MySQL and D1 stores.

Migration for custom store implementers:

- Return the `FencingToken` from your claim method (`StoredJob.fence`, `FencedScheduleClaim.fence`, `WorkflowClaim.fence`, `FencedLease.fence`) built with `createFencingToken(fencingResource(kind, id), owner, token)`; pass `fence.owner` / `fence.token` to the columns you used for the worker and claim token.
- Check `fenceCovers(fence, kind, ...parts)` (or compare `fence.resource`) before touching the row and refuse a foreign fence as a stale one; compare the token with `fencingTokensEqual` when you compare in code.
- Return `reason: "fenced-out"` where you returned `"LEASE_LOST"`; throw `FencedOutError` where you threw `StaleClaimError` for a stale claim.
- Delivery and lease stores that persisted the claim keep doing so; derive the fence from the persisted claim.
- Callers: replace `{ workerId, claimToken }` with `fence: job.fence` (and `claim.fence`, `lease.fence`); a `FencedLease` is no longer passed to the lease port, pass `lease.resource` and `lease.fence`.
- `IdempotencyPort` and `IdempotencyFinalizationPort` are unchanged.

#### Deadlines and cancellation on every I/O port

Deadlines and cancellation on every I/O port. Every port method now accepts an `io` (`{ signal?, deadline? }`, the new `IoContext`) and an expired deadline or an aborted signal fails before the I/O starts, whatever the adapter does with it. The change is additive: an adapter that ignores `io` keeps compiling and keeps working.

- **One type, one check.** `IoContext` reuses `ExecutionDeadline`; `assertIoActive(io, clock)` is the same abort and deadline check `assertExecutionActive` runs, so the errors are the pipeline's own: `CancelledError` (or the framework error the signal was aborted with) and `TimeoutError`.
- **Where `io` goes.** Positional ports take an optional trailing `io` (`findById(id, io?)`, `claim(key, owner, leaseMs, maxAttempts?, io?)`, and `TransactionOptions.io` for `runInTransaction`): persistence repositories, the cache adapter, the rate-limit store, the idempotency, outbox, inbox, audit, lease, workflow, sequence and temporal ports and their retention ports. The job store and the schedule store, whose every method takes one args object, take an `io` field of it. `docs/spec/operations.md` lists them.
- **A core-side guard.** `guardIo(port, IO_PORT_SPECS.<port>, { clock, io })` (from `@xonava/core/operation`) rejects before calling the adapter and hands the merged `io` to it. A port method added without a declared slot fails to compile. Core applies it to the persistence view an operation's code receives (repository calls and `runInTransaction`), the audit and outbox sinks, and the stop signal of the job, schedule and workflow dispatchers, the delivery runners and the retention runner. The raw transaction provider is still what infrastructure receives, because adapters look their session up by that object.
- **Behaviour changes to know.** `runInTransaction` always receives `options.io` from the pipeline, and repository calls made by an operation's code carry a trailing `io` argument, so a test double that asserts exact call arguments sees one more. `DispatcherConfig.signal` and `materializeDueSchedules({ signal })` are new stop signals: they gate claiming and starting, never recording the outcome of work that already ran. `checkRateLimit`/`enforceRateLimit` take `io` and never wave a cancelled caller through under `fail-open`. `allocateSequence` takes `request.io` and `reconstructAsOf` takes `options.io`.
- **Adapters.** PostgreSQL derives its `statement_timeout` from `io.deadline` and refuses to open a cancelled or expired transaction. MySQL does the same and also interrupts the statement in flight with its `KILL QUERY` watchdog when `io.signal` aborts inside a transaction on a pooled client. D1, the KV cache adapter and the R2 store check before the I/O only: their bindings take no signal. The HTTP write handler carries the request's signal and deadline to rate limiting and idempotency acquisition. The per-driver table is in `docs/KNOWN-LIMITATIONS.md`.
- **Testing.** `runIoDeadlineContractTests` (`@xonava/testing/contracts/io-deadline`) proves the pre-I/O check through the guard on the job, schedule and workflow stores; it runs against PostgreSQL, MySQL and D1.
- **Not yet.** The atomic-batch execution methods, `CacheService` (its single-flight resolvers are shared between callers) and the object, secret and health ports (which keep their own `signal` and numeric `deadline` options) take no `io`.

#### `io` on the atomic-batch execution methods

The atomic-batch execution methods take `io`. `executeAtomicBatch(plan, io?)` and `executeSemanticAtomicBatch(items, io?)` accept the same optional trailing `IoContext` as every other I/O port, and the core guard covers both, so an expired deadline or an aborted signal refuses the batch before the adapter is called and nothing is written.

- **Pipeline.** The atomic-batch pipeline passes its run's `signal` and `deadline` to both calls. A deadline that passes while the batch is being prepared is a `TimeoutError` before the batch is sent.
- **Tenant-scoped wrappers.** `createTenantScopedPersistenceProvider` forwards `io` to both methods, and only when it is given.
- **Adapters.** PostgreSQL and MySQL pass `io` into `TransactionOptions.io` of the transaction that runs the semantic batch, so the statement timeout and the MySQL `KILL QUERY` watchdog apply to it. D1 checks `io` before its batch; its binding takes no signal, so the batch runs to completion once submitted.
- **Ports.** `IO_PORT_SPECS.atomicBatch` declares the two slots (`@xonava/core/operation`).
- **Behaviour change.** A test double that asserts the exact arguments of either method sees a trailing `io` once the pipeline runs.

#### OpenTelemetry bridge

OpenTelemetry bridge. Core gains a dependency-free `TracingPort` (`@xonava/core/telemetry`: `startSpan`, `inject`, `extract`, `SpanHandle`, `SPAN_NAMES`, `SPAN_ATTRIBUTES`, `parseTraceContext`) and, when a `tracing` port is configured, starts spans for operations, transactions, authorization, outbox appends, outbox delivery and publishing, inbox consumption, job claim and run, and workflow claim and step. Attributes are an allowlist of low-cardinality `xonava.*` names (operation key and kind, outcome, framework error code and class, dialect, job and workflow type and version, outbox event type); ids, tenants, actors, inputs, idempotency keys, SQL and error messages are never recorded. A tracer that throws never changes an operation's result. Durable outbox records and `EventEnvelope` gain an optional `traceContext` (W3C `traceparent` and `tracestate`, validated on every read, never thrown on); delivery and the inbox continue the producer's trace. No migration: the delivery stores keep the envelope as JSON, and the deployment-owned outbox table stores `record.traceContext` through `mapRecord`.

`@xonava/adapters/opentelemetry` adds `createOpenTelemetryTracing(tracer, propagator?)` over `@opentelemetry/api` (optional peer dependency `^1.9.0`, loaded only by that subpath). `@xonava/testing` adds the trace propagation integration tests. Everything is additive and off unless you pass `tracing`.

#### OpenAPI from `CRUD()`

OpenAPI generated from `CRUD()`, checked against the handlers.

- `generateOpenApiDocument(compiled, options)` (`@xonava/adapters/openapi`) returns an OpenAPI 3.1 document, as plain JSON, for the routes the built-in CRUD handlers serve. It takes the compiled entity definition and compiled route bindings of each module and the `scope` and `update` settings given to `CRUD()`, and documents each enabled route: paths and methods, the `id` path parameter, the pagination, sorting, filtering, `fields` and `consistency` query parameters the list handler reads, request bodies built from the entity's writable fields, the record, page and error envelopes, only the statuses and error codes each handler can answer with, the `Idempotency-Key` and `If-Match` headers (required where the handler requires them, with the response their absence gets), and security requirements on authenticated routes only. The same input gives byte-identical JSON. Disabled and internal routes are never documented. A field type that has no JSON Schema, a binding that does not match its handler (method, operation key, `/:id` path, shared collection path) and a missing security scheme are `ConfigurationError`s. The new export is added to the approved public export manifest.
- `assertOpenApiMatchesHandlers(compiled, document, options)` (`@xonava/testing/openapi`) drives the real handlers through their HTTP router and checks the document against them: it is structurally valid, every served route is documented and nothing else is, every response (status, body schema, content type, required headers) is documented, a documented required header or query parameter is enforced with the documented error and an optional one can be omitted, and routes refuse a caller without a session. It throws `OpenApiMismatchError` listing every difference. `validateJsonSchema` and `validateOpenApiDocument` are exported with it.
- CRUD routes are authenticated-only: `CRUD()` refuses, with a `ConfigurationError`, a list, detail, create, update or delete route bound to a `public` route binding (the list and detail handlers need the caller's ABAC policy set, so an anonymous read could only ever answer 403), and `generateOpenApiDocument` refuses the same binding. Anonymous reads are not supported; serve a public read through a hand-written endpoint.
- Documented in `docs/spec/openapi.md`.

#### Typed Fetch client

A typed Fetch client for the CRUD routes.

- `createCrudClient(resources, { baseUrl, fetch?, headers?, idempotencyKey?, credentials? })` (`@xonava/adapters/client`) returns `list`, `get`, `create`, `update` and `delete` for each resource. It is derived from the compiled entity definitions and route bindings through the route resolution `generateOpenApiDocument` uses, typed from the entity and `CRUD()` types (including a custom `idParams` and `listQuery` schema), with no code generation, no runtime dependency and the global `fetch`.
- A call returns `{ ok: true, status, outcome, data, ... }` or `{ ok: false, status, error: { code, message, details }, ... }`; an HTTP error status is never thrown. `create` and `update` model `CREATED_OUTSIDE_READ_SCOPE` and `UPDATED_OUTSIDE_READ_SCOPE` as the `"outside-read-scope"` outcome. Record fields are optional (field-level read policy can omit them) and a masked value is a `string`. It throws `CrudClientTransportError` when a request does not complete and `CrudClientMisuseError` before sending when it is used wrongly.
- Writes whose operation policy is `required` (every CRUD write) get an `Idempotency-Key` from `crypto.randomUUID()` or the `idempotencyKey` option; the result and `CrudClientTransportError` carry the key, and `{ idempotencyKey }` retries with it. The header is never sent for `derived` or `forbidden` operations. `update` and `delete` require `{ version }`, by type and at runtime, and send it as a strong `If-Match`.
- The client and the OpenAPI document are held to each other by a test: one client operation per documented route, with the same path, method, required headers and status decoding. `docs/spec/openapi.md` states the rule; the guide is `docs/typescript/client.md`.
- `describeCrudClient` lists the operations; `resolveCrudRoutes` now also serves the client, and the generator reads the CRUD idempotency policy from one shared function.

## [0.5.1] — 2026-12-02

### Patch changes

- Fix a 500 on PostgreSQL and MySQL when a `CRUD()` write on a tenant-scoped entity runs against the real Drizzle idempotency store. The store (and the audit sink, outbox sink and MySQL tag generation store) found its Drizzle session by the exact provider object the adapter built. Inside the operation's transaction it receives the tenant-scoped or plan-constrained view of that provider, which the lookup did not know, so `markCommittedInTransaction` threw `No Drizzle session found for this persistence provider` and the request answered 500. Platform-scoped entities were not affected (their provider is the one the adapter built); no suite covered either path because the CRUD integration suites used no real idempotency store. `@xonava/core/persistence` exports `persistenceRoot(provider)`, which returns an opaque, frozen root key shared by an adapter provider and every view the framework derives from it (tenant-scoped, plan-constrained), plus whether the argument is such a view. The key names no provider and exposes no session; the read-only view is deliberately not linked. The PostgreSQL, MySQL and D1 adapters keep one `root key -> session` map that the framework stores resolve through, so they work with the operation's views. `getDrizzleSession` and `getDrizzleMySqlSession` stay exact: they still refuse a view, so user code holding the tenant-scoped provider cannot obtain the raw session and bypass the tenant scope. The CRUD committed-read integration suites now run the real idempotency store on PostgreSQL and MySQL, and a new suite proves create, update and delete replay (same key, same response, one write).

## [0.5.0] — 2026-12-02

Breaking changes only: the opt-ins and deprecations of 0.4.x become the defaults or are removed.

### Upgrade order

1. **Back up, then backfill execution authority.** Job, workflow instance and schedule rows written before 0.4.3 with a `NULL` `authority` column are never run from 0.5.0. Backfill them from a trusted source before upgrading (see "Durable execution" below and [Jobs and schedules](docs/KNOWN-LIMITATIONS.md#jobs-and-schedules)).
2. **MySQL: apply migration `0013_idempotency_scope_width.sql`** before the new version writes.
3. **Deploy, then run `migrateLegacyIdempotencyScopes`** for each datasource and resolve the conflicts it reports. The runtime is not READY while a `tenant:`-encoded idempotency scope remains (see "Idempotency scopes" below).
4. **Update code** for the defaults and removals below: authorization plans for mutations (or `requireMutationPlan: false`), `exposure` on every read operation, `YYYY-MM-DD` strings for ABAC `date` fields (or `strictDate: false`), replay grants, and the removed APIs.

### Breaking changes

#### Durable execution: compatibility paths removed

Remove the durable-execution and operation compatibility paths that 0.4.x deprecated.

**Before upgrading, backfill execution authority for every job, workflow instance and schedule row written before 0.4.3 (rows whose `authority` column is `NULL`): from 0.5.0 they are never run. See [Jobs and schedules](docs/KNOWN-LIMITATIONS.md#jobs-and-schedules) in the known limitations for how to count and drain them.** Dispatchers keep leaving such rows pending and untouched and report their count on every dispatch, so nothing is lost, but nothing runs until the column is backfilled from a trusted source or the work is re-enqueued from a trusted operation.

- `JobStore.start` and `JobStore.capabilities` (`@xonava/core/execution`) are required, and `JobStoreCapabilities.reserveStart` is always `true`. A store that counts the attempt at claim time is no longer supported: `dispatchDueJobs` refuses a store without `start`, or without `capabilities.reserveStart: true`, with a `ConfigurationError` before it claims anything. Implement `start` as the reserve/start port describes (`claimDue` returns `reserved: true` jobs and `start` counts the attempt); the shipped PostgreSQL, MySQL and D1 stores already do. `runJobStoreConcurrencyContractTests` (`@xonava/testing`) now requires a store that reserves on claim, and the dispatcher never runs a claimed job without `reserved: true`: it reports it in `DispatchResult.errors` (action `store_contract_violation`, error `STORE_CONTRACT_VIOLATION: ...`) and leaves its lease to lapse.
- `legacyAuthority` on `dispatchDueJobs` and `dispatchWorkflows`, `LegacyExecutionAuthorityOptIn` (`@xonava/core/security`) and the `legacy-system` authority source are removed, and `resolveRunAuthority` no longer takes `legacy` or `now`. A record without stored authority is never claimed or run; one that reaches a worker anyway is dead-lettered (jobs) or failed (workflows) with `AUTHORITY_MISSING` and reported in the dispatch result. Backfill the `authority` column (or re-enqueue the work) instead of opting in.
- `execution: { kind: "retryable-transaction" }` is removed, together with `RetryableTransactionExecution`, `RetryableMutationOperationDefinition` and `RetryableOperationContext` (`@xonava/core/operation`). A definition that still declares it fails validation with a `ConfigurationError` naming the replacement: declare `atomicity: { kind: "standard", mode: "required", retry: { maxAttempts, on } }` instead. Unlike the removed mode, `retry` replays only failures whose `classification` is listed in `on` (`deadlock`, `serialization_failure`, `lock_timeout`); an unclassified `RetryablePersistenceError` is no longer retried, and `execute` receives the full mutation context.

#### Idempotency scopes: one `fscope:v1:` encoding

Remove the `tenant:` idempotency scope encoding. Every idempotency scope is now rooted in the execution scope id (`fscope:v1:<base64url canonical JSON>`) and the runtime understands nothing else. Stored rows in the old encoding must be rewritten once before the runtime becomes ready.

- **One encoding.** The HTTP write handler uses `${requestContext.scopeId}:<moduleKey>:<action>:principal:<identity>` for every scope kind, tenants included. The tenant-scoped idempotency port and the tenant-scoped atomic batch accept a scope only when it equals the tenant's execution scope id or starts with that id followed by `:` (an exact prefix comparison against the encoded id, not a parse). Another tenant's id, an id with no `:` boundary and the old `tenant:<len>:<id>` form throw `TenantScopeViolationError`.
- **Removed from `@xonava/core/persistence`:** `encodeTenantIdempotencyScope` (the decoder was never exported). `assertTenantIdempotencyScope`, `encodeTenantCacheTag` and `assertTenantCacheTag` stay with the new semantics. Use `encodeExecutionScopeId({ kind: "tenant", tenantId })` where you built the old prefix.
- **Cache tags** move to the same root: `encodeTenantCacheTag(tenantId, tag)` is `<fscope id>:<tag>`, and explicit entity cache tags must not start with `fscope:v1:` (was `tenant:`). Cache entries are ephemeral and need no migration; entries written under the old tags are never read again, so tenant caches go cold once after the upgrade, and the old `tag_generations` rows are unused.
- **Job stores.** `idempotency_scope` of a job is the job's execution scope id (the old values were `tenant:<tenant id>` and the bare `platform` / `system`, which also ignored a platform or system key). `getByIdempotencyKey` looks in the requester's scope id: a tenant requester finds its tenant's jobs, a platform or system requester finds jobs under the framework default key.
- **New startup check, fail closed.** `compileFramework` adds the readiness requirement `framework-idempotency-scopes:<datasource key>` for every datasource (`frameworkIdempotencyScopesCheckKey`, `FRAMEWORK_IDEMPOTENCY_SCOPES_CHECK_KEY`, `isFrameworkIdempotencyScopesCheckKey` in `@xonava/core/bootstrap`). It is satisfied only by a passed startup check, cannot be declared by a definition or claimed in `satisfiedReadiness`, and the adapters provide the check: `createPgLegacyIdempotencyScopeCheck`, `createMySqlLegacyIdempotencyScopeCheck`, `createD1LegacyIdempotencyScopeCheck` (all with `datasourceKey`; also `assertNoLegacyIdempotencyScopes`). While any idempotency or job row has a `tenant:` scope (or a bare `platform` / `system` job scope), readiness fails with an error that names `migrateLegacyIdempotencyScopes`.
- **New data migration helper** in each of `@xonava/adapters/drizzle-pg`, `drizzle-mysql` and `drizzle-d1`: `migrateLegacyIdempotencyScopes(client, options?)` returns `{ rewritten, conflicts, conflictSamples }`. It rewrites in bounded batches (`batchSize`, default 500) every idempotency row whose scope is `tenant:<len>:<id>[:rest]` and every job whose `idempotency_scope` is `tenant:<tenant_id>`, `platform` or `system`, keeping the `:rest` suffix. A job's tenant comes from its `tenant_id` column and a row where the two disagree is refused with a `ConfigurationError`. It is idempotent and never deletes: when the rewritten `(scope, key)` already exists, does not fit the column or the legacy scope cannot be parsed, the legacy row stays and is counted as a conflict.
- **SQL migration (MySQL only).** `0013_idempotency_scope_width.sql` widens the three scope columns (see Upgrade, step 0). PostgreSQL and D1 need no schema change (`text`). `scope LIKE 'tenant:%'` is index-assisted on MySQL and on PostgreSQL databases using the C collation; elsewhere the startup check reads each table once, stopping at the first match.

**Upgrade.**

0. **MySQL operators: run migration `0013_idempotency_scope_width.sql`** (shipped in `@xonava/adapters/migrations/mysql`) before the new workers write. It widens `idempotency.scope`, `jobs.idempotency_scope` and `outbox.idempotency_scope` to `VARCHAR(512)` and rebuilds their `(scope, key)` keys in place; the schema version check lists it, so a MySQL database without it fails readiness.
1. Deploy 0.5.0. The runtime stays `SEALED` until the new check passes: add the adapter's legacy scope check next to the schema check in `readyAfterStartupChecks` (`createPgLegacyIdempotencyScopeCheck(pool, { datasourceKey })`, and so on).
2. During the maintenance window, before readiness, run `migrateLegacyIdempotencyScopes(pool, options?)` once per database that holds framework tables. Pass `schema` (PostgreSQL) or `database` (MySQL) and `tables: { idempotency, jobs }` when they are not the defaults, and `additionalIdempotencyTables` for custom idempotency tables.
3. Resolve the conflicts it reports (a request that already ran under the new scope: keep the row you trust and delete the other; an unparseable scope: fix or delete it), then run it again until `conflicts` is `0`. Start the application.

Known bound: a tenant HTTP write scope holds the tenant's scope id twice. On MySQL the scope must be at most 512 characters; a longer one fails the write loudly (data too long) and is never truncated. Sizing: a UUID tenant is a 100-character scope id, so with a UUID actor and subject and `orders.write` / `create` the scope is about 330 characters. PostgreSQL and D1 use unbounded `text`. See [Known limitations](docs/guides/upgrading.md#upgrading-to-050-idempotency-scopes).

#### Strict mutation authority by default

Strict mutation authority is now the default.

- `createOperationContext` resolves `requireMutationPlan` to `true` unless you pass `requireMutationPlan: false`. A mutation whose authorizer allows it without an authorization plan (`{ allowed: true }`) now fails with `ForbiddenError` before it runs, and nested operations inherit the setting. Return a restricted plan, or `createUnrestrictedMutationPlan({ identity, scope, writableFields })` (`@xonava/core/security`) where full row authority is intended. To keep the previous lenient behaviour for an environment, set `requireMutationPlan: false` explicitly. Reads are unaffected.
- Atomic-batch mutations are refused under strict mode with a `ConfigurationError` that names `unconstrainedCommands`, before the authorizer runs, unless the definition declares `unconstrainedCommands: true`: an explicit acknowledgement that its opaque commands are not constrained by any authorization plan. A flagged batch runs only if its authorizer allows it without a plan; any mutation plan is still rejected for an atomic batch. The flag must be the boolean `true` and is accepted only on atomic-batch mutation definitions, and in the `atomicBatch` fallback of a standard mutation; anywhere else `validateOperationDefinition` throws a `ConfigurationError`. With `requireMutationPlan: false` the flag is not needed.
- The generic CRUD handlers (`create`, `update`, `delete`) now return an explicit unrestricted plan limited to the entity's declared fields on providers with interactive transactions, so they keep working under the new default; their atomic-batch (D1) fallback declares `unconstrainedCommands: true`. The decision is otherwise unchanged: ABAC is still enforced by the handlers.

#### Read operations declare `exposure`

Read operations must declare `exposure`.

- Every operation definition with `kind: "read"` now requires `exposure: "internal" | "protected" | "public"` (`ReadOperationExposure`, exported from `@xonava/core/operation`); a missing or other value is a `ConfigurationError` naming the operation and the allowed values. `protected` requires an authorizer. `public` is deliberately open: an authorizer is optional, and one that is present still runs. `internal` operations are callable only from server code and nested operations, and may not be bound to a route. A read that used to rely on a missing authorizer must now declare `exposure: "public"` (or `"internal"`), and a read with an authorizer declares `"protected"`.
- A mutation must not declare `exposure` (a `ConfigurationError`): mutations always require authorization.
- `compileFramework` checks each route against the operation it binds. Register operations with the new `operationRegistration(definition, { definitionVersion })` (`@xonava/core/bootstrap`), or set `operationKind` and `readExposure` on the registry entry. Binding an `internal` read to any route, binding a `protected` read or a mutation to a public route, allowing mutations on a public route, or binding an operation whose registry entry does not declare its `operationKind` is a `ConfigurationError` naming the route and the operation.
- The CRUD list and detail handlers in `@xonava/adapters` run their reads as `internal` operations (the handler authorizes before it runs them). Their behaviour does not change.

#### Strict ABAC `date` fields by default

ABAC `date` fields are now strictly validated by default: only a real `YYYY-MM-DD` string is accepted, and a `Date`, number or other type is refused with a `ValidationError` before authorization. Set `strictDate: false` in a field's catalog entry to keep the previous lenient behaviour.

#### Inbox replay requires a core-issued grant

`InboxPort.replay()` accepts only a core-issued grant. The deprecated `authorized: true` boolean is removed and is never honoured, so a replay without a grant is refused. To migrate, issue a grant with `issueReplayGrant(plan, key)` from `@xonava/core/events` (where `plan` is a mutation `AuthorizedExecutionPlan`) and pass it as `grant`. Each grant authorizes one replay; issue a new one to replay again.

#### Bootstrap and persistence compatibility paths removed

Remove the bootstrap and persistence compatibility paths that 0.4.x deprecated.

- `CapabilityClaim.evidence` and `requireProvenPersistenceCapability` (`@xonava/core/persistence`) are removed, and the shipped PostgreSQL, MySQL and D1 providers no longer declare evidence strings. A provider's `execution` status is its declaration only; to prove a guarantee, verify a certificate set with `verifyCertificateSet` and gate on `assertCertifiedOperations` (`@xonava/core/bootstrap`), or compare `status === "proven"` yourself when you only need the declaration.
- The bare `FRAMEWORK_SCHEMA_VERSION_CHECK_KEY` no longer satisfies the per-datasource readiness requirement of a plan with one datasource. The constant stays exported as the prefix of the per-datasource keys. Create the adapter check or schema guard with `datasourceKey` (`createPgFrameworkSchemaCheck(pool, { datasourceKey })`, key `frameworkSchemaCheckKey(datasourceKey)`).
- The PostgreSQL and D1 schedule stores require `quarantinedAt` and `quarantineReason` in the schedule column map (a type error, and a `ConfigurationError` at construction), and a row with an unreadable scope is always quarantined instead of failing the claim. Map both columns (the Drizzle schema exports already do) and apply migration `0011` first.
- `compileFramework` no longer accepts `certifications` or `evidenceArtifactDigests`. Pass `certificateSets` built with `verifyCertificateSet`; their evidence binds to the framework revision, not your application `sourceRevision`.

#### Deprecated aliases removed

Remove the deprecated APIs that 0.4.x kept for one minor version.

- `NewOutboxRecord` (`@xonava/core/events`) is removed: use `ClassifiedNewOutboxRecord`, or `NewDurableOutboxRecord` (provenance required) or `NewInternalOutboxRecord` (`kind: "internal"`).
- `defineInfrastructureRawDataAccess` (`@xonava/core/operation`) is removed: use `issueRawDataAccessGrant` and `openRawDataAccess`.
- `assertMySqlUtcSession` (`@xonava/adapters/drizzle-mysql`) is removed: no replacement is needed, because the framework no longer depends on the MySQL session time zone; only your own SQL that compares `TIMESTAMP` columns with session-zone literals still needs a UTC session.
- `jobFences` and `xonavaJobFences` (`@xonava/adapters/drizzle-d1/schema`) are removed: use `jobProgress` and `xonavaJobProgress` (`job_progress`); the fixture table `framework_j1_jobs` is no longer declared by the schema.

## [0.4.1] — 2026-11-24

### Patch changes

- `CRUD()` checks explicit entity cache key prefixes over the resources it is given. A new optional `resources` runtime option lists the other compiled entity definitions served alongside the one being built; `CRUD()` runs the same `assertUniqueEntityCachePrefixes` check the Drizzle registries run and refuses construction with the same `ConfigurationError` when two entities share an explicit prefix. Pass the same list to every `CRUD()` call of the set. A definition repeated in the list is one resource, not a duplicate of itself, and a resource that is not a `defineEntity()` result is refused. Before, a duplicate between `CRUD()` resources was detected only when they were also registered in a Drizzle registry.
- D1 job progress now works with real jobs and can be pruned. The D1 progress store used to fence its writes on the fixture table `framework_j1_jobs`, which no job store writes (so a progress write for a real job failed unless you mirrored the claim into that table by hand), and its rows were never deleted because that table has no job status. `DrizzleD1JobProgressStore` now fences on the live claim of the shipped `jobs` table (the job is `running`, with the writer's worker, claim token and attempt and an unexpired lease on the D1 clock), reads and writes the new table `job_progress`, and implements `JobProgressRetentionPort`: `prune({ limit })` deletes the rows of jobs that are gone or no longer `pending`, `retrying` or `running` (the existing `jobProgressRetentionPrune` plugs it into the retention runner). It takes optional `jobsTable`, `progressTable`, `jobColumns` and `fenceColumns` for tables of your own. D1 migration `0011_quarantine_and_retention.sql` creates `job_progress` (without the foreign key to the fixture table, which SQLite cannot drop) and copies the progress rows whose job exists in `jobs`; `framework_j1_jobs` and `framework_job_progress` stay, unused. `createD1FrameworkSchema()` declares `job_progress`; `jobFences` and `xonavaJobFences` stay as `@deprecated` exports, removed in 0.5.0. Integration tests write progress and prune it against real D1 jobs claimed and finished through the job store. See the upgrade notes in `docs/KNOWN-LIMITATIONS.md`.
- MySQL outbox table retention now works on the shipped table. The MySQL `outbox` table had no `created_at`, which `createDrizzleMySqlOutboxTableRetention` ages rows by, so retention needed a table of your own. MySQL migration `0012_quarantine_and_retention.sql` adds `outbox.created_at` as `DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3))` (MySQL 8.0.13 or later, like `0011`): the outbox sink needs no change and new rows are stamped by the database. Existing rows are backfilled once with the earlier of their `occurred_at` and now, so a backlog becomes eligible as soon as its events are published; retention still deletes only rows whose event the delivery store reports published. The Drizzle schema export `xonavaOutbox` declares the column. Integration tests run the retention scenarios on the shipped MySQL `outbox` table and cover the migration (default, backfill, applied once). See the upgrade notes in `docs/KNOWN-LIMITATIONS.md`.
- The packages are no longer marked private. They are published privately to GitHub Packages (`https://npm.pkg.github.com`, scope `@xonava`) by the manual Publish workflow, under the proprietary `UNLICENSED` license, and never to npmjs.org. Each package's `prepublishOnly` guard refuses any other registry.
- Reference migrations and Drizzle schema exports for every framework table on PostgreSQL and D1, as MySQL already had. PostgreSQL and D1 `0010_remaining_framework_tables.sql` create `jobs`, `job_executions`, `schedules`, `idempotency_receipts`, `audit_records`, `outbox_events` and `tag_generations` (and, on D1, `idempotency_assertions` with its ownership-fence trigger) with `IF NOT EXISTS`, so tables you created yourself are left as they are. `@xonava/adapters/drizzle-pg/schema` and `/drizzle-d1/schema` export them (`xonavaJobs`, `xonavaJobExecutions`, `xonavaSchedules`, `xonavaIdempotencyReceipts`, `xonavaAuditRecords`, `xonavaOutboxEvents`, `xonavaTagGenerations`, and `xonavaIdempotencyAssertions` on D1), and integration tests prove they equal the migrated database and that the stores run on it. PostgreSQL `0010` drops the fixture key from `job_progress` to `j1_jobs`, which made progress writes for real jobs fail. The schema version check now lists `0010_remaining_framework_tables` as required. The built-in guarantee conformance suites and the certificate end-to-end run use only shipped migrations on every database. See the upgrade notes in `docs/KNOWN-LIMITATIONS.md`.
- Retention can run itself. New `createRetentionRunner` in `@xonava/core/execution` takes the prunes you configure (each with an explicit retention window; there are no default windows) and returns a system-scope `JobDefinition` to register and schedule like any job, so schedule leasing and the job claim make one worker run each occurrence. A run loops each prune in batches of its limit until a batch comes back short, stopping a prune at `maxBatchesPerPrune` (default 10) or `maxDurationMsPerPrune` (default 30 s) so one large table cannot starve the next; it reports per prune the records deleted, batches, whether more may remain and why it stopped. A failing prune is reported and does not stop the others; the run is then marked failed, which fails the scheduled job (the next occurrence retries). It fails closed: no prunes, a duplicate or invalid name, an invalid limit or window, a non-positive budget, an unknown name in a schedule's `only` payload, or a prune reporting an invalid deleted count. Ready-made prunes cover every retention port: `jobRetentionPrune`, `jobProgressRetentionPrune`, `idempotencyRetentionPrune`, `outboxRetentionPrune`, `inboxRetentionPrune`, `outboxTableRetentionPrune` and `auditRetentionPrune`; any `{ name, limit, run(limit) }` object also works, so new prune functions need no runner change. No adapter change is needed: the PostgreSQL, MySQL and D1 stores already implement the ports. Integration tests on all three show a scheduled run deleting exactly the expired rows of several prunes, and two workers running it once.
- One bad schedule row no longer stalls a batch. A schedule whose `scope` is missing or invalid (or whose tenant, platform or system identity does not fit it) used to make `claimDueSchedules` throw, so the other schedules of the batch waited for their leases to expire. The PostgreSQL, MySQL and D1 schedule stores now quarantine the row: `quarantined_at` and a detail-free `quarantine_reason` (`invalid_scope`) are recorded, the lease the claim took is released and the prior `last_status` restored, the rest of the batch is returned, and the row is reported through the new `onQuarantined` callback of `ClaimDueSchedulesArgs`. `materializeDueSchedules` logs a `Schedule quarantined` warning per row (id and reason only) and returns them as `quarantined` on its result. A quarantined row is never claimed again until an operator clears it with `clearScheduleQuarantine` (the new `ScheduleQuarantineAdmin` interface, implemented by the three stores). New migrations `0011_quarantine_and_retention.sql` (PostgreSQL, D1) and `0012_quarantine_and_retention.sql` (MySQL) add the two columns, and the schema version check lists them as required; map `quarantinedAt` and `quarantineReason` in your PostgreSQL or D1 schedule column map (a map without them keeps the old behaviour, deprecated: both become required in 0.5.0). The Drizzle schema exports declare the columns. Integration tests on all three databases show a corrupt row quarantined while the rest of the batch is claimed, never claimed again, re-quarantined when cleared but not repaired, and claimed once repaired and cleared. See the upgrade notes in `docs/KNOWN-LIMITATIONS.md`.
- The framework schema check now covers more than READY. (1) One check per datasource: `compileFramework` adds `framework-schema-version:<datasource key>` for each datasource (`frameworkSchemaCheckKey`), READY needs all of them, and a check for one datasource never satisfies another; failures say `framework schema check failed for datasource <key>: ...`. The adapters' `create<Dialect>FrameworkSchemaCheck` take `datasourceKey`; a check without it (the bare `framework-schema-version` key) still satisfies a plan with exactly one datasource and is deprecated, but satisfies none of several. A plan with several datasources that relied on one check must now check each database. (2) A startup guard for code without READY: `createSchemaGuard`/`withSchemaGuard` in `@xonava/core/bootstrap` and `createPgSchemaGuard`/`createMySqlSchemaGuard`/`createD1SchemaGuard` return a memoized assertion that `CRUD()` and the PostgreSQL/D1 job, schedule and repository stores (and MySQL repositories) take as `schemaGuard`: it runs before the first operation, remembers only success (no query afterwards) and fails closed on every call until the schema is fixed. (3) `columns: true` on the checks, guards and `assert*FrameworkSchemaVersion` compares the live catalog with the shipped Drizzle schema (missing tables and columns, types, nullability, primary keys), listing table and column names only; off by default. Unit tests cover memoization, fail-closed and per-datasource requirements; integration tests on PostgreSQL, MySQL and D1 cover missing migrations, dropped and altered columns, a plan with one datasource behind, and `CRUD()` refusing before its first query. See the upgrade notes on the per-datasource schema check in `docs/KNOWN-LIMITATIONS.md`.
- The pending signal receipts of a workflow that ends no longer stay forever. When an instance becomes terminal (`succeeded`, `failed`, `compensation_failed`) or is cancelled, the PostgreSQL, MySQL and D1 workflow stores close its pending receipts in the same transaction (D1: the same atomic batch) as the transition, recording `closed_at` and `closed_reason` (`terminal` or `cancelled`, `workflowSignalClosedReason`). A closed receipt is never consumed and is not selected by a wait or a delivery, so the consumed receipts of an (instance, name) stay a prefix of its delivery order; it stays readable and its id still deduplicates until pruned. A signal that races the end of an instance is closed with it or refused, so an ended instance never keeps an open receipt; a cancellation that must compensate first leaves the receipts pending until the compensation ends the instance. The stores implement the new `WorkflowSignalRetentionPort` (`@xonava/core/workflow`): `prune({ olderThanMs, limit })` deletes closed and consumed receipts older than the window (at least `MIN_WORKFLOW_SIGNAL_RETENTION_MS`, one day), keeping pending receipts and the receipt a live instance's current step resumed from, and `workflowSignalRetentionPrune` (`@xonava/core/execution`) plugs it into the retention runner. Migrations PostgreSQL `0011_quarantine_and_retention.sql`, D1 `0011_quarantine_and_retention.sql` and MySQL `0012_quarantine_and_retention.sql` add the columns, make the pending index exclude closed receipts and add the prune indexes (PostgreSQL also adds the check `workflow_signals_closed_chk`); the Drizzle schema exports declare them and the schema version check requires the ids. Receipts of instances that ended before the upgrade stay open until you close them (see the upgrade notes in `docs/KNOWN-LIMITATIONS.md`). Integration tests on all three databases cover closing on complete, fail and cancel, compensation, races between a delivery and the end of an instance, and the prune (windows, limit, the resume receipt).

## [0.4.0] — 2026-11-20

### Minor changes

- New `explainAuthorizationPlan` in `@xonava/core/domain` explains a collection operation's repository plan without executing anything: the normalized predicate the repository receives (the structural predicate ANDed with the ABAC row scope), the field read plan, and a list of restrictions, each attributed to the policy that produced it. A refused plan returns `allowed: false` with the reason code enforcement throws, and no plan. The predicate and refusal come from the same functions enforcement uses. The shared predicate builder `buildCollectionAccessPredicate` is now used by both the authorized repository and the explanation. Results are deeply frozen, and an unverified or forged bundle is rejected.
- Built-in guarantee certificate sets. Each built-in adapter (`drizzle-pg`, `drizzle-mysql`, `drizzle-d1`) now exposes its build identity at `@xonava/adapters/drizzle-<dialect>-build` (`ADAPTER_PACKAGE_NAME`, `ADAPTER_PACKAGE_VERSION`, `ADAPTER_BUILD_ID`), and its release certificate set at `@xonava/adapters/<dialect>-certificate`. The build id is a SHA-256 over the adapter's relative-import closure in `dist/` and its shipped migrations. The release check emits the sets from proven evidence only and prints their pins, which deployers copy into `verifyCertificateSet`. The conformance suites behind the sets call the adapter's public API (the built `dist/`) against a database migrated with the shipped migrations, with an adversarial case per guarantee, and the certification's migration state, schema version and ids are the ones the suite read back from the database's `xonava_schema_version` table (the emitter refuses evidence that differs from the shipped migration files). See the certification spec, section "Built-in certificates", for the table of what each guarantee's evidence exercises and what the sets do not prove.
- Certified capabilities. `verifyCertificateSet` (`@xonava/core/bootstrap`) checks a per-adapter-build certificate set against a digest the deployer pins and returns a branded, frozen set. `assertCertifiedOperations` derives the guarantees each operation needs from the invariant manifest and the runtime entity descriptors (transactions, atomic and durable audit, outbox, required idempotency, tenant-scoped writes, writes to versioned entities), certifying each write resource against its own datasource, and refuses a datasource whose adapter has no verified proven certification; messages name operation, guarantee and adapter package only. `compileFramework({ production: true })` now adds the reserved readiness requirement `framework-certified-operations`, satisfied only by `createCertifiedOperationsStartupCheck`. `compileFramework({ certificateSets })` satisfies `requiredGuarantees` from verified sets; `certifications` and `evidenceArtifactDigests` are deprecated (removed in 0.5.0). Evidence is bound to the set's framework version and revision, not the application's. `V1_REQUIRED_GUARANTEES` gains `mysql`. `requireProvenPersistenceCapability` and string `execution.evidence` are deprecated (removed in 0.5.0). The unused `GuaranteeCertificationRecord` and `GUARANTEE_CERTIFICATION_REQUIRED_FIELDS` are removed.
- New `compileInvariantManifest` in `@xonava/core/operation` compiles a versioned, deep-frozen, machine-readable manifest of the guarantees each route and unbound operation relies on: authorization policy and port, tenant scope, transaction atomicity and retry, optimistic concurrency, idempotency, audit, declared effects and required capabilities. It reads the validated operation definitions and the compiled framework plan, so it describes what enforcement uses. `serializeInvariantManifest` gives byte-identical canonical JSON for snapshots and diffs, and `assertInvariantManifest` opt-in checks an actual manifest against a stored one, failing with a detail-free error that lists the differing entries and fields. Compilation fails closed when a route, operation or runner has no counterpart.
- **Breaking:** the framework schema version check is mandatory. `compileFramework` adds the readiness requirement `framework-schema-version` (`FRAMEWORK_SCHEMA_VERSION_CHECK_KEY`, now exported by `@xonava/core/bootstrap`; the adapter subpaths re-export the same constant) to every plan that declares a datasource, and only a passed startup check with that key satisfies it. Such a runtime no longer becomes READY through `ready()`: it throws `framework readiness requirements missing: framework-schema-version` and stays `SEALED`. Passing `framework-schema-version` in `satisfiedReadiness` and declaring it in a definition's `readiness` now throw a `ConfigurationError`. There is no opt-out; plans without a datasource are unchanged. To upgrade: apply the schema version migration after every earlier reference file (PostgreSQL and D1 `0006_schema_version.sql`, MySQL `0007_schema_version.sql`), then start the runtime with `await runtime.readyAfterStartupChecks({ satisfiedReadiness, startupChecks: [createPgFrameworkSchemaCheck(pool)] })` (or `createMySqlFrameworkSchemaCheck(pool)` / `createD1FrameworkSchemaCheck(env.DB)`). See "Breaking changes in 0.4.0" in docs/KNOWN-LIMITATIONS.md. Integration tests on PostgreSQL, MySQL and D1 show a runtime reaching READY against a migrated database and staying `SEALED`, with the check's error, against one missing the version table or rows.
- The MySQL Drizzle repository now honours `findMany` `projection`: it selects exactly the projected columns, as the PostgreSQL and D1 repositories already did. Previously every column was returned regardless of the projection, so a caller asking for two fields received the whole row. An unmapped projection field is refused with a `ValidationError`, as on the other dialects. This is a minor bump because MySQL results change shape for callers that pass a projection.
- MySQL correctness no longer depends on the session `time_zone`. The adapter's SQL used `CURRENT_TIMESTAMP(3)` against `DATETIME(3)` columns that hold UTC, so in a non-UTC session lease expiry, job claims, schedule due checks, idempotency expiry and retention cutoffs were shifted by the zone offset. It now uses `UTC_TIMESTAMP(3)` everywhere and reads the database clock as UTC epoch milliseconds. New migration `0011_utc_timestamp_defaults.sql` changes the six `DATETIME(3)` column defaults to `(UTC_TIMESTAMP(3))` (needs MySQL 8.0.13 or later); apply it after `0010`, and `MYSQL_FRAMEWORK_MIGRATIONS` and the schema version check now expect it. Rows that a non-UTC session already inserted through a default keep their values.
  
  Predicates on MySQL `TIMESTAMP` columns bind instants as `FROM_UNIXTIME(epoch)`, exact in any session zone (they were shifted by the zone offset). A repository created with `mysqlBinaryCollation: true` now verifies the column collations once before its first predicate query and fails closed with `ConfigurationError` when a mapped character column is not NO PAD binary; `assertMySqlBinaryCollation` takes an optional `database`. `assertMySqlUtcSession` is deprecated and removed in 0.5.0. The docs no longer claim the session is verified at startup.
- The predicate compiler agrees with the core oracle where a real-database differential found it did not (the proof behind `predicate.pushdownEquivalence`). PostgreSQL float and numeric columns made every comparison UNKNOWN for a stored `NaN` (the engine ordered it above every number, so `gt`, `gte`, `neq`, `between` and `not` of the rest admitted NaN rows); integer columns (`smallint`, `integer`, `bigint`) order against integer bounds, so a fractional or out-of-range literal is decided by the compiler instead of being a server error; bigint columns (bigint mode) compare only with safe-integer numbers and are UNKNOWN for strings, booleans, instants and substring tests (PostgreSQL raised an error, MySQL coerced `'5'` to `5`); a PostgreSQL predicate with a text value containing U+0000, which the server cannot take and no row can hold, is refused with a `ConfigurationError` instead of being approximated; SQLite/D1 `contains`, `startsWith` and `endsWith` compare bytes, because `length()` and `substr()` stop at an embedded NUL. A number compared with a PostgreSQL `numeric` or MySQL `DECIMAL` column of more than 15 digits of precision (or an unconstrained PostgreSQL `numeric`) is refused with a `ConfigurationError`: entities hydrate decimals as doubles, which hold 15 digits exactly, so the database's exact comparison could disagree with the oracle. Declare compared decimal columns with precision 15 or less. The SQL these emit changes (a NaN guard on PostgreSQL float and numeric comparisons, `CAST(col AS BLOB)` matching on SQLite).
- Predicate push-down is now a security capability. A plan-constrained `findMany` widens the repository projection with every field of the required predicate (the same helper that adds the tenant field), re-evaluates every returned row with the core evaluator, and strips the widened fields. A row missing a predicate field throws a detail-free `ConfigurationError` (the adapter ignored the widened projection; the old "trusted to the pushed-down filter" branch is gone), and a row that fails the recheck throws a detail-free `PersistenceError` instead of being dropped (database and oracle disagree, for example a stored `NaN` that PostgreSQL orders above every number); `findOneWhere` fails the same way. The predicate oracle compares bigint row values exactly (with bigints and safe-magnitude numbers; larger numbers, infinities and NaN are UNKNOWN) and treats milliseconds as the normative instant precision: an RFC 3339 string with a non-zero sub-millisecond digit is UNKNOWN in the evaluator and a validation error for ABAC `datetime` literals. New guarantee id `predicate.pushdownEquivalence`, required by `assertCertifiedOperations` for every datasource-bound read or write under a tenant scope or an authorization policy key and for unbound operations; it is not yet in `V1_REQUIRED_GUARANTEES`, so production startup with data access fails until the adapters ship proofs. `@xonava/testing`: `predicate-semantics` vectors add adversarial Unicode, NaN, infinity, negative zero, bigint, decimal-string, sub-millisecond, offset and projection-omitted cases, and the tags `$inf`, `$negzero`, `$bigint`.
- Breaking: schedule failure backoff counts consecutive failures. The delay after the n-th failure in a row is now `min(maxDelayMs, initialDelayMs * 2^(n-1))` (default 5 s doubling to 15 minutes) instead of twice the time since the previous failure, which made the delay depend on polling cadence and jumped to the maximum when failures were far apart. The count is persisted in a new `failure_count integer NOT NULL DEFAULT 0` column on the schedules table: apply `postgres/0007_schedule_failure_count.sql`, `mysql/0008_schedule_failure_count.sql` or `d1/0007_schedule_failure_count.sql` (or the `ALTER TABLE` in docs/KNOWN-LIMITATIONS.md, "Breaking changes in 0.4.0") before deploying, and on PostgreSQL and D1 add `failureCount: integer("failure_count").notNull().default(0)` to the Drizzle schedules table: the store refuses a column map without `failureCount`, and there is no fallback to the old rule. `ScheduleClaim` gains the required `consecutiveFailures`; the PostgreSQL, MySQL and D1 stores return it, increment the column in the fenced write that records a failure (clamped at the new `MAX_SCHEDULE_FAILURE_COUNT`, 2147483647) and reset it to 0 on any other advance, so a stale owner cannot change it. Custom `ScheduleStore` implementations must do the same; a claim without a valid count is reported as an error and left to lapse. New `scheduleFailureBackoffDelayMs` and `validateScheduleFailureBackoff` in `@xonava/core/execution`.

### Patch changes

- New `explainAbacDecision` in `@xonava/core/domain` explains an ABAC decision without enforcing it: the relevant policies with how each matched (`matched`, `unknown`, `not-matched`, `shadowed`), the deciding tier, and the collection scope, field read plan or refused write fields. Its verdict and refusal reason always equal what enforcement decides for the same input; a differential suite checks this over generated bundles. `formatAbacExplanation` renders it as text. New `expectAbacDecision` in `@xonava/testing/abac` asserts a decision in a policy test with any test runner and reports a mismatch with the full explanation.
- Audit retention. New `AuditRetentionPort` and `validateAuditPrune` in `@xonava/core/events`, and `createDrizzlePgAuditRetention`, `createDrizzleMySqlAuditRetention` and `createDrizzleD1AuditRetention` over the table an audit sink writes to. `prune({ olderThanMs, limit })` deletes up to `limit` rows whose `createdAt` is older than `olderThanMs` by the database clock. The store checks at creation that the table has an `id` column and a supported `createdAt` column (a timestamp on PostgreSQL, a datetime or timestamp on MySQL, ISO text, epoch milliseconds or a drizzle integer timestamp on D1). Nothing is deleted unless you call `prune`.
- Conformance evidence is now written only when every test in the suite passed. Previously the PostgreSQL, D1 and MySQL guarantee suites and the crash suites wrote `proven` evidence from `afterAll` even when tests failed, so a red run could still produce release evidence. `writeGuaranteeEvidence` now takes the suite's source file and the passing test names: `assertions` is the measured count of passing tests, `tests` lists their names, and `sourceDigest` is the SHA-256 of the suite's source file bytes rather than of its labels. The new `ConformanceEvidenceTracker` records each test's outcome from inside the test body and, in afterAll, also requires vitest's own final result to be `pass` for every test in the file, with the same names. A failed, skipped or never-started test, an afterEach or onTestFinished failure, an `expect.soft` or `expect.assertions` failure, or a raw `it` the tracker never saw leaves the suite not proven and removes any stale proven file. Unknown guarantee ids are rejected. Temporal, sequence and fencing properties that are not core guarantee ids are emitted under a separate `checks` list. The adapter name is now any lowercase slug, so custom adapters can use the producer. Crash evidence is proven only when every failpoint replay passed and the 20-repetition floor was met.
- Core audit fixes, batch 1:
  
  - ABAC: a policy clause whose `operator` is present but not a string is now rejected instead of being stored as `equals`. An omitted operator still defaults to `equals`.
  - Behaviour change: `defineEntity` now throws `ConfigurationError` at definition time for unknown keys in `audit`, `routes` and `validation`, instead of silently dropping them. TypeScript types already forbid such keys, but existing definitions from JavaScript or `any`-cast callers that carry unknown keys will now fail.
  - An optional durable audit on an operation that opens no transaction takes its best-effort fallback; an outbox audit is never appended outside a transaction.
  - Schedule failure backoff is clamped to the Date range, so a very large `maxDelayMs` no longer aborts the materialization tick.
  - A half-open circuit-breaker probe that has not settled within `resetAfterMs` is abandoned and the next call becomes the probe. `CircuitBreakerState` gains an optional `trialStartedAt`.
- Core audit fixes, batch 2:
  
  - ABAC: on create, a policy condition that is UNKNOWN because a present field is null stays UNKNOWN (and fails closed) even when another referenced field is omitted. Only UNKNOWN caused solely by omitted fields is discarded.
  - Cache: `delete` and `set` now fence an in-flight tagged `getOrSet` for the same key, so its stale result is neither written nor joined.
  - Cache: a valid tag set too large for a readable generation key is cached under a SHA-256 generation key instead of never being cached (or throwing in correctness-critical mode).
  - Cache: `delete` and `set` now reach tagged entries that are already stored. Each tagged entry is stored under a random per-key nonce kept in the backend; `delete` and `set` retire the nonce, which makes the key's tagged entries unreadable on every instance sharing the backend. Tagged storage keys change from `__generation__:"<generation>":<key>` to `__generation__:"<nonce>|<generation>":<key>`, so existing tagged entries are not read after upgrade (they expire by TTL). A tagged `getOrSet` makes one extra backend read, and `delete`/`set` one extra backend delete.
- Core audit fixes, batch 3 (durable execution authority and replay):
  
  - A derived authority (`deriveDurableExecutionAuthority`) inherits its parent's grant without re-checking expiry, so a schedule keeps materializing occurrences after the grant that created it expires. Creating new authority from an expired grant is still refused.
  - A derived authority can no longer drop or change its parent's `revalidate-on-run` policy or relax an `exact` definition version rule.
  - New authority error code `AUTHORITY_REVALIDATION_UNAVAILABLE`: a revalidator that throws a retryable framework error, or does not answer in time, no longer dead-letters the job or fails the workflow. The handler still does not run and the work is retried within its retry policy. `DurableExecutionAuthorityError.kind` is now `"permanent" | "retryable"` (it was always `"permanent"`); `AUTHORITY_REVALIDATION_UNAVAILABLE` is `"retryable"`, and an exhaustive `switch` over `kind` must handle the new `"retryable"` value.
  - The job dispatcher bounds authority revalidation by half the lease and passes it an abort signal.
  - `createFactBackedAuthorityRevalidator` answers false when no recorded fact could be rechecked, and capturing `authorization-facts` revalidation from a plan with no recheckable fact is a `ConfigurationError`.
  - A replay grant is single-use and bound to its requester: `assertReplayAuthorization` requires the request's `requestedBy` actor and subject to be the plan's identity and consumes the grant when it is presented, even if the replay then fails eligibility; a new grant is needed to try again.
  - Inbox history entries of a replayed generation carry the replay's requester, reason and request time (`InboxHistoryEntry.replay`), so a second replay does not erase the first operator's attribution.
- Core audit fixes, batch 4:
  
  - ABAC: each bound of a `between` clause is validated as a value of the field, so a policy using `between` no longer fails its whole bundle.
  - `projectResponseRecord` checks own properties only, so an entity field named like an `Object.prototype` member no longer leaks into a response.
  - Nested operations: `abandon()` always gives cancelled children at least `NESTED_ABANDON_GRACE_MS` to settle, even when the run deadline has already passed.
  - `guardPersistence` guards a method reached through `Object.getOwnPropertyDescriptor`.
  - `before`, `after` and `afterCommit` hooks are checked to be functions when an operation definition is validated.
  - A job cannot be enqueued with `maxAttempts` 2147483647, which is the stored "use the definition" sentinel.
  - A schedule lease-renewal failure keeps the store's error as its cause.
  - A failing `countWithoutAuthority` and a thrown workflow claim are reported instead of being read as zero or counted silently.
  - Workflow: a step error that carries the code `CANCELLED` is recorded as `STEP_CANCELLED` and fails the workflow instead of cancelling it. Each version deferral emits `workflow.dispatch.version_deferred`.
  - Cache: an `undefined` resolver result is returned without being cached.
  - `compileFramework` refuses a caller format registry that claims a framework format reads or writes a version the runtime registry does not support.
  - Scoped persistence refuses `delete` and `deleteWhere` on an append-only entity, and rejects an atomic batch item of unknown kind.
  - An authorized execution plan's copy of a framework-built mandatory predicate keeps its trusted brand.
  - A versioned codec's `readableVersions` array is frozen.
- Re-exports `GUARANTEE_IDS`, `V1_REQUIRED_GUARANTEES` and the `GuaranteeId` and `V1AdapterKey` types from `@xonava/core/bootstrap`, so release tooling and conformance suites share one guarantee list with the certificate verifier. No behaviour change.
- Declare an entity once. `defineDrizzleEntity(table, options)` in `@xonava/adapters/drizzle-pg`, `/drizzle-mysql` and `/drizzle-d1` reads a Drizzle table and derives the entity `fields` (nullable unless `NOT NULL`), the primary key (the column marked `.primaryKey()`), the tenant field (`tenantId` for a tenant-scoped entity), the version field (`version`), the registry column map and, when `validation` is omitted, strict create and update bodies of the writable columns. It calls `defineEntity` with the result, so the compiled entity is exactly what `defineEntity` returns; every other option passes through unchanged, and `registry` registers it. Each derived part can be overridden (`entity.primaryKey`, `entity.tenantField`, `entity.versionField` or `false`, `entity.fields`, `validation`). A column whose Drizzle type has no field type, an override for a column that does not exist, and a table without exactly one primary column are `ConfigurationError`s. `defineEntity` and the registries are unchanged.
- Delivery record retention. The fenced outbox and inbox stores on PostgreSQL, MySQL and D1 implement the new `OutboxRetentionPort` and `InboxRetentionPort`: `outbox.prune({ publishedTtlMs, limit })` deletes published delivery records older than `publishedTtlMs`, and `inbox.prune({ processedTtlMs, limit })` deletes processed records older than `processedTtlMs`, which must be at least `MIN_INBOX_PROCESSED_TTL_MS` (seven days, the longest retry delay). Pending, claimed, retry-scheduled and dead-lettered records are never deleted; times use the database clock. `AtomicRecordBackend` gains an optional `prune`. The PostgreSQL and MySQL record backends now re-lock a row that disappears between the placeholder insert and the lock, and refuse to commit a transition whose update changed no row, so a transition can never silently act on a pruned record.
- Classified driver errors. `PersistenceError`, `RetryablePersistenceError` and `TransactionRolledBackError` in `@xonava/core/domain` carry a readonly `classification` of type `PersistenceFailureClassification` (`deadlock`, `serialization_failure`, `lock_timeout`, `unique_violation` or `unknown`); `ConflictError` and `TimeoutError` carry it when the database failure is recognised. The PostgreSQL, MySQL and D1 adapters set it from engine codes (PostgreSQL SQLSTATE 40P01, 40001, 55P03, 23505; MySQL errno 1213, 1205, 1062; D1 `SQLITE_BUSY`, `SQLITE_LOCKED` and `UNIQUE constraint failed`) found along the bounded `cause` chain that drizzle wraps drivers in. The field never carries driver messages, SQL or values, anything unrecognised is `unknown`, and the error types themselves are unchanged.
- Behaviour change: deferred work carries durable execution authority, and a worker never runs on ambient privileges. A new versioned `DurableExecutionAuthorityV1` (`framework.execution-authority`, version 1) in `@xonava/core/security` holds the existing `DurableAuthorityProvenanceV1` (identity, grant, policy evidence), the scope, the causation (operation, job, schedule, workflow or replay), the basis (the authorization plan's policy evidence and dynamic facts, the request grant, or a named system reason), the issue time, a closed revalidation policy (`none`, or `revalidate-on-run` with `authorization-facts`, `authorizer` or `identity-active`) and the definition version with its rule (`exact`, the default, or `at-least`). `createDurableExecutionAuthority`, `deriveDurableExecutionAuthority`, `validateDurableExecutionAuthority`, `encodeDurableExecutionAuthority` (canonical JSON, 128 KiB limit, registered in the durable format registry) and `decodeDurableExecutionAuthority` are the one encoder and validator; unknown versions, unknown fields and oversized values are rejected. `MutationOperationContext.captureExecutionAuthority` captures it from the running operation's request and authorization plan; stores accept only authority issued by core, never a value copied from caller input, and check it against the record's exact scope and definition version.
  
  Jobs (`EnqueueJobArgs.authority`), workflow instances (`StartWorkflowInput.authority`) and schedules (`ScheduleClaim.authority`, written by the host with `encodeScheduleAuthority`; a schedule's occurrence jobs get an authority derived from it) persist it. The dispatchers build the run context (`JobExecutionContext.authority`, `WorkflowStepContext.authority`: identity, scope, the authority) only from the stored value, and fail closed before the handler runs, with a stable code, when it is missing (`AUTHORITY_MISSING`), invalid, for another scope (`AUTHORITY_SCOPE_MISMATCH`), for a definition version its rule does not allow (`AUTHORITY_DEFINITION_VERSION_MISMATCH`), or when a `revalidate-on-run` policy is denied or has no `authorityRevalidator` (`AUTHORITY_REVALIDATION_DENIED`, `AUTHORITY_REVALIDATOR_MISSING`; `createFactBackedAuthorityRevalidator` reuses the existing `AuthorizationFactRevalidator`). A job is dead-lettered; a workflow step fails with the code.
  
  Behaviour change on upgrade: rows written before this version, and jobs or workflows enqueued without authority, have none, and they are no longer run. They are not consumed either: unless `legacyAuthority` is set, the job and workflow `claimDue` skip rows with a null authority (`ClaimDueJobsArgs.requireAuthority`, a SQL filter on every database), so an existing queue and in-flight workflows wait, untouched, until you re-enqueue them from a trusted operation, backfill the column, or set the deprecated `legacyAuthority: { mode: "system-identity", identityId }` on `dispatchDueJobs` and `dispatchWorkflows` to claim and run only such rows as that named system principal in their own scope (logged per job; removed in 0.5.0). The dispatchers warn with the number of waiting rows (`JobStore.countWithoutAuthority`, `WorkflowStore.countWithoutAuthority`; both stores implement them, and a count query on the authority column shows the same). A row that reaches a worker without authority anyway still fails closed with `AUTHORITY_MISSING`; a corrupt authority column is `AUTHORITY_INVALID`. A job store whose column map lacks `authority` can no longer claim without the opt-in.
  
  New migrations add a nullable `authority` text column to `jobs`, `schedules` and `workflows`: PostgreSQL `0009_durable_execution_authority.sql`, MySQL `0010_durable_execution_authority.sql`, D1 `0009_durable_execution_authority.sql`. Existing rows keep `NULL`. The job and schedule stores take an optional `authority` column in their column map (enqueueing with authority on a table without it throws); the workflow stores write `authority` only when an instance has one. `PG_FRAMEWORK_MIGRATIONS`, `MYSQL_FRAMEWORK_MIGRATIONS` and `D1_FRAMEWORK_MIGRATIONS` list the new ids and the Drizzle workflow tables declare the column. A corrupt authority column is reported as invalid, never as missing, so the legacy opt-in cannot run it. Inbox replay accepts an optional `authority` (`InboxReplayRequest.authority`, causation `replay`, for the record's scope, provenance equal to `requestedBy`), validated and recorded in the replayed record's `replay.authority` (no schema change: the record is JSON).
- Guarantee evidence records the database engine and version it ran against, and the D1 suite identifies the Miniflare emulator. The conformance evidence producer reads its guarantee vocabulary from `@xonava/core/bootstrap`; its private copy and the parity test that held the two together are removed.
- Framework schema. New subpaths `@xonava/adapters/drizzle-pg/schema`, `@xonava/adapters/drizzle-mysql/schema` and `@xonava/adapters/drizzle-d1/schema` export the framework tables as Drizzle schema objects (`createPgFrameworkSchema`, `createMySqlFrameworkSchema`, `createD1FrameworkSchema`, with `schema` / `database` and `tables` options, plus the default `xonava*` tables) so drizzle-kit can manage them; integration tests check them against the shipped migrations on PostgreSQL, MySQL and D1. New reference migrations (PostgreSQL and D1 `0006_schema_version.sql`, MySQL `0007_schema_version.sql`) create `xonava_schema_version`, one row per applied reference migration, and are safe to re-run. `assertPgFrameworkSchemaVersion`, `assertMySqlFrameworkSchemaVersion` and `assertD1FrameworkSchemaVersion` throw a `ConfigurationError` naming the missing table or migrations; `create*FrameworkSchemaCheck` wraps them as a startup check. `@xonava/core/bootstrap` adds `FrameworkStartupCheck`, `runFrameworkStartupChecks` and `FrameworkRuntimeRegistry.readyAfterStartupChecks`, which runs such checks before READY. Whether a runtime must pass the schema version check before READY is set by the separate breaking change in this release (mandatory for every plan that declares a datasource). Existing tables, columns and migration files are unchanged.
- Idempotency retention. The PostgreSQL, MySQL and D1 idempotency stores implement the new `IdempotencyRetentionPort`: `prune({ retention: { completedTtlMs, abandonedTtlMs }, limit })` deletes up to `limit` completed reservations older than `completedTtlMs` and in-progress reservations idle for `abandonedTtlMs`, by the database clock. `abandonedTtlMs` must be at least `MAX_IDEMPOTENCY_LEASE_MS` (24 hours), so no live reservation is pruned; business-committed and poisoned reservations are never pruned; a reservation renewed, taken over or completed during a prune is kept. Nothing is deleted unless you call `prune`. An acquire whose conflicting reservation is abandoned or pruned before it can be read now retries as a fresh acquire instead of failing (it used to fail with an error on every database).
- Job reservation versus start, and terminal job history. `claimDue` now only reserves a job: it takes a lease and a claim token and counts no attempt. The new `JobStore.start` (`StartJobArgs`, `JobStartResult`), fenced on worker, token, a live lease and an unstarted reservation, counts the attempt once and stamps `startedAt`; the dispatcher calls it after the lease re-fence and before the handler runs, so a reservation that expires (a worker killed before it ran, or a job queued behind a slow one) spends nothing and the job is due again with its attempts unchanged, even on its last attempt. `StoredJob.reserved` marks a reservation (a running job without `startedAt`; `currentAttempt` counts started attempts only). Completing, retrying and failing now need a started attempt; `release` returns a started claim's attempt and spends nothing for a reservation. `JobStore.start` is optional: a custom store without it keeps counting at claim time and the dispatcher runs its jobs as before. No migration and no Drizzle schema change: a reservation is the running row with an empty started-at column, and a row left running by an earlier release (attempt counted at claim time, started-at set) is a started attempt, so in-flight jobs keep working through an upgrade. Terminal history: the PostgreSQL and D1 stores now write the execution-history row when `claimDue` dead-letters an exhausted expired lease (MySQL already did), atomically with the state change when `executionHistory` is `"required"`; best-effort `cancel` no longer leaves a history row when it loses a race. The stores expose `capabilities` (`JobStoreCapabilities`: `reserveStart`, `atomicTerminalHistory`, true exactly in required mode) so callers can tell whether terminal history is atomic. The testing package adds `runJobStoreReserveStartContractTests`, and the job-store differentials, race and crash suites exercise reserve/start on PostgreSQL, MySQL and D1.
- Job retention. New `JobRetentionPort`, `JobProgressRetentionPort`, `validateJobPrune`, `TERMINAL_JOB_STATUSES` and `MIN_JOB_RETENTION_MS` (one day) in `@xonava/core/execution`. The PostgreSQL, MySQL and D1 job stores implement `prune({ completedTtlMs, limit })`: it deletes terminal jobs whose `completedAt` is older than `completedTtlMs` by the database clock, with their execution history, and sweeps a bounded number of history rows whose job is gone. The PostgreSQL and MySQL progress stores implement `prune({ limit })` for progress rows whose job is missing or terminal; the PostgreSQL progress store takes a `statusColumn` option. Pending, retrying and running jobs are never deleted, and nothing is deleted unless you call `prune`. A pruned job no longer deduplicates its idempotency key.
- Mandatory mutation authority. New `createUnrestrictedMutationPlan({ identity, scope, writableFields })` in `@xonava/core/security` issues an unforgeable, frozen plan for deliberately unconstrained mutations: it enforces only the `writableFields` allow-list and the usual identity and scope match. New opt-in `requireMutationPlan` option on `createOperationContext` makes an allowed mutation without any authorization plan fail closed with `ForbiddenError`, in both the standard and atomic-batch pipelines. Default behaviour is unchanged.
- MySQL job store: `start` reads the started row back in the transaction of its UPDATE. Previously a release, cancel or expiry committing between the two statements made a start that had counted its attempt report `INVALID_STATE`.
- MySQL job store: `release`, `renewLease`, `cancel` and the job transitions now repeat their write when InnoDB picks it as a deadlock victim (up to five retries), and `claimDue` retries lock conflicts five times instead of three. A deadlocked transition or cancel used to be reported as `HISTORY_FAILED`; it is now re-run. Every retried write is guarded by the claim token or the row's state.
- MySQL job retention: overlapping `prune` calls no longer fail with an InnoDB deadlock from the orphan execution-history sweep or the job-progress `prune`. Both are single idempotent DELETE statements and are now repeated on a deadlock, up to five times, like the job batch delete already was.
- MySQL cache generations join the business transaction. `MySqlTagGenerationStore.joinTransaction(persistence)` returns the store bound to the transaction that `runInTransaction` hands its work: reads and advances run on that transaction's session, so a generation advance commits with the mutation it invalidates and leaves no trace when that transaction rolls back. The standalone store and its constructor are unchanged. The conformance suite now proves `cacheGeneration.atomic` on MySQL through the joined store, as it does on PostgreSQL, and through the invalidation obligation route.
- Operation contracts are now specified and tested. Nested atomicity: a nested operation never opens its own transaction or commits on its own, and any nested failure aborts the whole root transaction at every depth, even when the parent catches the error (`abort-parent`; savepoints remain future opt-in work). Operation ordering: the order idempotency reservation, transaction, pre-image authorization, mutation, post-image check, audit and outbox, commit, post-commit work, idempotency finalization is now a normative numbered list in `docs/spec/operation-ordering.md`, with the durable state after each boundary. Post-commit work runs before idempotency finalization. New core and adapter tests pin the exact sequence, and new `@xonava/testing` crash suites kill a process after the reservation, the uncommitted mutation, the commit and the finalization on PostgreSQL, MySQL and D1 and assert the recovered state. No runtime behaviour changes.
- Durable outbox provenance at construction. `@xonava/core/events` gains `NewDurableOutboxRecord` (requires `DurableAuthorityProvenanceV1`) and `NewInternalOutboxRecord` (`kind: "internal"`, no provenance, consumed only by framework-internal drains such as the transactional audit write, and never rebuilt into an event envelope). `createDurableOutboxRecord`, `createInternalOutboxRecord`, `assertOutboxRecordClassified` and `isInternalOutboxRecord` build and check them. `addOutboxRecord`, `addDurableEffect` and `normalizeOutboxRecord` now classify every record: one with neither valid provenance nor `kind: "internal"` throws `ConfigurationError` at registration instead of failing later at publication, and the Drizzle sinks refuse it too. `createEnvelopeFromOutboxRecord` also refuses internal records. `OutboxRecord` is now the union `DurableOutboxRecord | InternalOutboxRecord`. `NewOutboxRecord` is deprecated and removed in 0.5.0; it is now an alias for the classified union, so a record that omitted provenance must be marked `kind: "internal"` or given provenance. No schema change: internal rows store a null `provenance`.
- Outbox table retention. New `OutboxTableRetentionPort` and `validateOutboxTablePrune` in `@xonava/core/events`, and `createDrizzlePgOutboxTableRetention`, `createDrizzleMySqlOutboxTableRetention` and `createDrizzleD1OutboxTableRetention` for the transactional outbox table an outbox sink writes to. `prune({ olderThanMs, limit })` examines rows older than `olderThanMs` by the database clock, oldest first, and deletes a row only when the fenced outbox delivery store reports its message as `published`, so no undelivered event is lost; it returns `{ deleted, undelivered }`. The delivery key defaults to the row's `id` and `idempotencyScope`, and a `deliveryKey` option covers other tables.
- The built-in guarantee suites prove `predicate.pushdownEquivalence` for PostgreSQL, MySQL and D1: a shared differential scenario (`conformance/guarantees/predicatePushdown.ts`) loads a business table through the adapter's repository on the shipped-migration database and requires `findMany` (with and without a projection that omits the predicate fields), `findOneWhere` and `countUpTo` to return exactly the rows `evaluatePredicate` admits, for every applicable `predicate-semantics` vector, the seeded 1500-predicate generated corpus and adversarial predicates. What a dialect cannot store and what a compiler refuses are declared rules, checked in both directions. The evidence cites these tests as coverage for the guarantee; the end-to-end certificate test adds a set lacking it that `assertCertifiedOperations` refuses.
- `V1_REQUIRED_GUARANTEES` lists `predicate.pushdownEquivalence` for `postgresql`, `mysql` and `d1`, which now prove it. The certificate emitter refuses a set without a proven record for it, and `assertCertifiedOperations` (and so production startup) refuses an operation with data access on an adapter whose verified set lacks it. Supersedes the note in `predicate-pushdown-security` that production startup with data access fails until the adapters ship proofs.
- Licence change: Xonava is now proprietary (all rights reserved; use requires a written licence agreement). The packages are marked private with `"license": "UNLICENSED"` and are no longer published to npm. Versions published earlier under the MIT License remain MIT for those who obtained them.
- Raw provider access now opens only with a core-issued grant bound to one datasource. New `issueRawDataAccessGrant` (infrastructure code only) returns a frozen `RawDataAccessGrant`; `openRawDataAccess(grant, datasourceKey)` refuses plain objects, copies, JSON round-trips, prototype derivatives and grants for another datasource with `ForbiddenError`. No operation context exposes the issuing factory. `defineInfrastructureRawDataAccess` is deprecated until 0.5.0: its structural result no longer grants raw access.
- New `issueReplayGrant(plan, key)` and `assertReplayGrant` in `@xonava/core/events`. `InboxPort.replay()` now accepts `grant`, a frozen, core-registered `ReplayGrant` bound to one inbox key and an issued mutation `AuthorizedExecutionPlan`. It must be issued for the same execution scope as the inbox key (otherwise `ForbiddenError`). The PG, MySQL and D1 inbox stores verify it, and a plain, spread, JSON-copied, prototype-derived or cast object is refused. The `authorized: true` boolean is deprecated and is removed in 0.5.0. Until then it is accepted when no grant is given, and a request with neither fails closed.
- Validation schemas can be any [Standard Schema](https://standardschema.dev) v1, such as Valibot, ArkType or Effect Schema, besides Zod-style schemas. `defineEntity`, `createFrameworkWriteHandler` and `parseJsonBodySafely` accept them; `toValidationSchema` in `@xonava/core/domain` adapts them, and a failure throws the new `SchemaValidationError`, which every HTTP adapter answers like a Zod failure (400 `VALIDATION_ERROR` with issue details). Schemas with `parse` and `parseAsync`, including Zod, are used unchanged. Path parameter and query schemas must validate synchronously.
  
  New `@xonava/adapters/fetch` binds `CRUD()` handlers to plain Fetch runtimes (Bun, Deno, Cloudflare Workers) with `createFetchCrudRouter` and `createFetchHandler`, and new `@xonava/adapters/next` binds them to Next.js App Router route files with `createNextCrudRoutes` and `createNextRouteHandler`. Neither imports a framework. Both run the same shared and fuzz suites as the Express, Fastify and Hono bindings.
- ABAC catalog `date` fields can opt in to strict calendar dates with `strictDate: true`. A write to such a field must be a real `YYYY-MM-DD` string; any `Date` (even at UTC midnight, since drivers serialize a `Date` in the process's local time zone), number or other type is rejected with `ValidationError` before the write is authorized, which closes the gap where a server-written `Date` could slip past a date-equality deny. Default behaviour is unchanged.
- Whole-operation retry. A standard operation can declare `atomicity: { kind: "standard", mode: "required", retry: { maxAttempts, on, backoff } }` (types `TransactionRetryConfig`, `TransactionRetryBackoff` and `RetryableTransactionClassification` in `@xonava/core/operation`). When an attempt fails before its transaction commits with a persistence failure whose `classification` is listed in `on` (`deadlock`, `serialization_failure` or `lock_timeout`), or the provider reports `TransactionRolledBackError` at commit, the whole attempt, from transaction begin through commit and including reads, hooks, audit and outbox staging, is replayed with fresh in-memory state. A failure with an unknown commit outcome is never retried, nested operations never retry on their own (the root replays them), the wait between attempts honours the injected clock, the cancellation signal and the deadline, and each retry emits an `operation.transaction.retry` telemetry event with the attempt number. `maxAttempts` is 1 to 10; `on` rejects `unique_violation` and `unknown`; backoff defaults to 25 ms doubling up to 500 ms with equal jitter. The declaration is validated when the operation is defined, and a provider without interactive transactions refuses it with `ConfigurationError`. This removes the need for callers to retry MySQL first sequence allocation deadlocks themselves.
- Behaviour change: workflow signal identity is per instance. A signal receipt is now identified by its instance and its identifier, so delivering the same identifier to another instance, or in another tenant, stores a separate receipt instead of being silently dropped as a duplicate; delivering it twice to one instance is still deduplicated (`{ delivered: false, duplicate: true }`). Code that relied on one identifier being delivered only once across all instances must now pass `dedupe: "global"` to `deliverSignal` (new `WorkflowSignalDelivery` and `WorkflowSignalDedupe` types and `resolveWorkflowSignalDedupe` in `@xonava/core/workflow`): an identifier already stored for any instance is then a duplicate, enforced by a lookup in the same transaction (a transaction-scoped advisory lock on PostgreSQL, a named lock on MySQL, a conditional insert in D1's atomic batch). Any other `dedupe` value is a `WorkflowDefinitionError`. Consumption of a receipt now addresses the row by delivery order rather than by id.
  
  New migrations replace the primary key of `workflow_signals` with a unique `(instance_id, id)` key and add an index on `id`: PostgreSQL `0008_workflow_signal_scope.sql`, MySQL `0009_workflow_signal_scope.sql`, D1 `0008_workflow_signal_scope.sql`. Existing data needs no change (the old key made every pair unique); PostgreSQL's file is safe to re-run, MySQL's rebuilds the table in one `ALTER`, and D1's rebuilds the table by copy and keeps the old one as `framework_workflow_signals_before_0008` (a published migration never drops a table; drop it yourself once the copy is checked). The PostgreSQL store requires the new key (its insert targets `(instance_id, id)`); the MySQL and D1 stores run on the old key but keep dropping a reused identifier until the migration is applied. `PG_FRAMEWORK_MIGRATIONS`, `MYSQL_FRAMEWORK_MIGRATIONS` and `D1_FRAMEWORK_MIGRATIONS` list the new ids, so the startup schema check reports an un-migrated database, and the Drizzle schema exports match the new keys.

## [0.3.1] — 2026-11-01

### Patch changes

- `applyAuthorizationPlanToResult` keeps a list result's `rowCount` as the operation returned it instead of replacing it with the number of rows on the page. Field projection masks or omits fields but never drops rows, and `pageInfo` (including an offset page's `rowCount`) already passed through unchanged, so a requested total now reaches the caller consistently.

## [0.3.0] — 2026-10-31

### Upgrading from 0.1.0

0.2.0 and 0.2.1 were never published, so this is the first upgrade from 0.1.0. Read the 0.3.0, 0.2.1 and 0.2.0
entries below; in short:

1. **Database migrations** (in `migrations/<database>/` of `@xonava/adapters`): apply `0005_job_scope_key.sql` on
   every database, `0006_byte_exact_identifiers.sql` on MySQL, and `0004_lease_records.sql` if you use the new
   fenced-lease backends. Widen the MySQL `cache_generations.scope` column to `VARCHAR(256)` if you use the
   reference table.
2. **Breaking API and behaviour changes:** list totals are opt-in (0.3.0); older-format compatibility paths are removed
   (0.3.0; a system that only ran 0.1.0 has nothing to migrate); and from 0.2.0: `fieldAccess.query` grants count only
   from unconditional allow policies; job checkpoints containing U+0000 are refused; the unimplemented
   `Root`/`Application`/`Platform`/`SystemPersistenceProvider` types are removed; a missing `If-Match` answers 428 and
   a missing `Idempotency-Key` answers `REQUIRED_HEADER_MISSING`; PostgreSQL and D1 idempotency stores throw
   `ConflictError` on lost ownership, and versioned deletes report `OPTIMISTIC_CONCURRENCY_FAILED` or `NOT_FOUND`
   consistently on all databases.
3. **Security fixes you get by upgrading:** MySQL repositories refuse every all-rows predicate in bulk writes (0.2.0),
   and MySQL in `mysqlBinaryCollation` mode no longer returns rows an ABAC scope excludes (0.2.1).

### Minor changes

- List totals are now opt-in, and cursor pages no longer count. Upgrading from 0.1.0: `ListResult.rowCount` and `OffsetPageInfo.rowCount` are now optional (`number | undefined`), and `findMany` returns no `rowCount` unless you pass `pagination: { kind: "offset", page, pageSize, includeTotal: true }`; add `includeTotal: true` wherever you read `rowCount` and handle `undefined` in your types (the PostgreSQL, MySQL and D1 repositories run no `COUNT(*)` otherwise, so plain `findMany()` calls get cheaper). Cursor pages never carry a total (use `pageInfo.hasNextPage` and `pageInfo.hasPreviousPage`); before, `rowCount` on a cursor page was the number of rows past the cursor and shrank while paging. A requested total counts only the caller's filter plus tenant/authorization scope, never the cursor predicate. Custom repositories must follow the same rule (no `rowCount` unless `includeTotal` is true); `validateQueryPlan` accepts a boolean `includeTotal` on offset pagination. New optional `ReadRepository.countUpTo(filter, limit)` is a bounded `SELECT 1 ... LIMIT limit` count, implemented by the three Drizzle repositories and passed through tenant scope and authorization plans. The HTTP list handler now enforces `queryLimits.maxCount` with that bounded probe before the page query (repositories without `countUpTo` fall back to a one-row page with a total), counts only the caller's filter and read scope (a cursor position no longer changes it), still returns `rowCount` for offset pages and omits it for cursor pages, and audit `resultCount` falls back to the page row count when there is no total. `@xonava/testing`'s repository contract now asserts an absent total, `includeTotal` totals, cursor pages without a total and, when offered, `countUpTo`; custom repositories run through `runRepositoryContractTests` must meet them.
  
  Repositories wrapped by an authorization plan pass the underlying total through unchanged when the plan's re-check keeps every row on the page, and omit it (instead of reporting the page's row count) when the re-check drops a row.
- **Breaking:** the code that read or accepted data in older formats is removed. Upgrading from 0.1.0 (0.2.x was never published): 0.1.0 itself already writes every current format, so a system that only ever ran 0.1.0 has nothing to migrate. The paths below only matter for records, keys or cache counters written before 0.1.0 (earlier internal builds) that are still alive. Before upgrading, check each one that applies and let it expire or finish; after upgrading, such a record is treated as unknown rather than recognised.
  
  - HTTP idempotency (`createFrameworkWriteHandler`; the compatibility-only export `legacyFingerprintJson` is removed from `@xonava/adapters/http`, delete any import of it): an `Idempotency-Key` record stored with a version-2 fingerprint (JavaScript key order for integer-like object keys) is no longer matched. 0.1.0 writes version-3 fingerprints. A retry of such a key now answers 409 "Idempotency-Key was reused for a different mutation" instead of replaying (or resuming) the original request, and the handler no longer calls `acquire` a second time after a conflict. Before upgrading, let in-flight and recently completed keys from builds older than 0.1.0 finish or pass their retention window; clients should not retry them after the upgrade.
  - Outbox (`drizzle-shared/outbox`, used by the PostgreSQL, MySQL and D1 outbox sinks and persistence provider): an outbox row whose `event_fingerprint` starts with `v2:` is no longer accepted as the same event. Appending the same event again (same idempotency key) now throws `ConflictError` ("Outbox idempotency key was reused for a different event") instead of being a no-op. 0.1.0 writes `v3:`. Before upgrading, drain the outbox (publish and delete or archive the rows) until `SELECT count(*) FROM <outbox table> WHERE event_fingerprint LIKE 'v2:%'` returns 0, or make sure nothing re-appends those events.
  - Jobs (`jobFingerprintMatches`, `@xonava/core/execution`): only the current fingerprint (version 5) matches a stored job fingerprint; the version-3 and version-4 digests are no longer recognised. Enqueueing a job with an `idempotencyKey` that already exists with an older digest now throws `JobIdempotencyConflictError` instead of returning the existing job. This also drops the rule that treated an omitted `maxAttempts` and an explicit 3 as the same job for version-3/4 rows. 0.1.0 writes version 5. Before upgrading, let jobs from builds older than 0.1.0 that still carry an idempotency key finish or be deleted, and drain schedules that re-enqueue them.
  - KV cache tag generations (`KvCacheAdapter`): the adapter no longer reads, writes or adopts the previous counter location `__cache__:__generation__:<tag>`; the only counter is `__cachegen__:<tag>`, which 0.1.0 also writes, and `getTagGeneration` returns it (or "0" before the first invalidation) instead of a pair digest such as `h:...`. During a rolling deploy 0.1.0 instances still observe 0.3.0 invalidations, because they read both counters. A tag whose counter exists only at the old location reads as "0" again, which is safe only if no stale entry exists for it: if any instance older than 0.1.0 may have invalidated a tag, flush the KV cache (`CacheService.clear()`) or let those entries expire before upgrading. Old `__cache__:__generation__:<tag>` keys are left behind; `clear()` now removes them like any other cache key, and you may delete them. Raw cache keys that start with `__generation__:` (other than the quoted form `CacheService` builds) were rejected as reserved and are now accepted; `__tag__:` and `__revision__:` stay reserved.
  - `legacyJavaScriptOrderJsonString` (`@xonava/core/serialization`, marked `@internal`) is removed. Nothing in the framework uses it. If you imported it to recompute older fingerprints, use `JSON.stringify(canonicalizeValue(value))`, which is what it returned.
  - Tests and tooling: `@xonava/testing` no longer ships the N-1 upgrade suite (`integration/upgrade/`, the `test:upgrade:pg|mysql|d1` scripts) or the `xonava-core-prev` / `xonava-adapters-prev` dev dependencies, because there is no published 0.2.x to compare with. Remove any CI step that runs `test:upgrade:*`. The KV tag generation differential tests in `@xonava/testing` now model a single counter.

## [0.2.1] — 2026-10-30

### Patch changes

- Fix MySQL scope parity for negated equality. With `mysqlBinaryCollation: true`, MySQL could return rows an ABAC read scope should exclude, for scopes combining negations and case-differing equality (for example `NOT owner = 'U1' OR (owner = 'U1' AND NOT owner <> 'u1')`), because its equality propagation compared the literals case-insensitively under the connection collation; text literals now carry `utf8mb4_0900_bin` explicitly.
- Removes unused internal code from `@xonava/adapters` (two helpers in the HTTP write handler and a write-only map in the in-memory cache adapter). No behaviour change.

## [0.2.0] — 2026-10-30

### Minor changes

- `createAbacBundle` now returns `VerifiedAbacPolicyBundle` (no `assertVerifiedAbacBundle` needed), `InvalidPolicyConfigurationError` carries `missingFields`, and the new `assertAbacPoliciesMatchCatalog` pre-flight reports policy/catalog mismatches (unknown action, condition field, fieldAccess read/write/query field) before any request is served.
- Business-action writes: `createFrameworkWriteHandler` accepts a named business action (for example `approve`) with an optional `routeKey`, authorized by its own ABAC grant and never implied by `update`. `CRUD()` gains `update.protectedFields` to reserve fields for business actions, and `AbacAuthorizer.assertWrite` takes any action string.
- Add `readCommittedRecord()` to `@xonava/adapters/http`: re-reads a row a custom write handler just committed under the caller's read scope, field-read overrides and projection, and reports `record`, `outside-read-scope`, `revision-unavailable` or `deleted`. Built-in create and update (and their idempotent recovery) now use the same code path.
- Add `resolveEndpointRequestContext` and `admitModuleAction` to `@xonava/adapters/http` so hand-written endpoints build the trusted request context and run module admission exactly as CRUD handlers do. The five CRUD keys in `FrameworkRequestNormalization.routeBindings` are now optional; a CRUD handler whose enabled route has no binding fails at construction with a `ConfigurationError` naming the key.
- The package now ships the reference DDL for PostgreSQL, MySQL and D1 under `migrations/<database>/`, byte-identical to the migrations the test fixtures apply.
- **Breaking:** a `fieldAccess.query` grant now lifts a mask or omit query denial only when it comes from an unconditional allow policy; grants from conditional allow policies are ignored, because queries are not evaluated per row and the grant exposed masked values. Move such grants to an unconditional policy.
- **Breaking:** job checkpoints whose strings or keys contain U+0000 are now refused with a `ConfigurationError` on every database, because PostgreSQL `jsonb` cannot store them (checkpoints already stored on MySQL or D1 still read back); canonical-JSON refusals such as integers beyond the safe range are reported as `ConfigurationError` too. Fenced lease `acquire` and `renew` now reject their promise on invalid input instead of throwing synchronously.
- Job and schedule stores now round-trip the exact `platformKey` / `systemKey` of platform and system execution scopes instead of returning `default` / `framework`. A migration is needed: apply `0005_job_scope_key.sql` (adds a nullable `scope_key` column to `jobs` and `schedules`; MySQL also redefines the active-partition generated column), and map `scopeKey` in the PostgreSQL and D1 column maps. Jobs of different keys no longer share a partition head, and rows without a key still decode to the defaults.
- Add `PgAtomicLeaseBackend` / `createPgLeaseStore` and `D1AtomicLeaseBackend` / `createD1LeaseStore`, concrete fenced-lease backends with database-clock lease time and configurable table names (new `lease_records` table, fixture migration `0004_lease_records.sql`).
- **Breaking:** removes the unimplemented `RootPersistenceProvider`, `ApplicationPersistenceProvider`, `PlatformPersistenceProvider` and `SystemPersistenceProvider` types from `@xonava/core/persistence`. No adapter implemented or consumed them; `ScopedPersistenceProvider` and the tenant-scoped provider types are unchanged.
- **Breaking:** a missing `If-Match` on a versioned update or delete now answers 428 `PRECONDITION_REQUIRED` instead of 409, and a missing required `Idempotency-Key` answers `REQUIRED_HEADER_MISSING` with `details.header`. Adds `PublicBusinessError` for application-authored, caller-safe business error codes, messages and fields, plus `RequiredHeaderMissingError` and `PreconditionRequiredError`.
- Add `R2ObjectStore` (Cloudflare R2 binding) to `@xonava/adapters/storage`, make `InMemoryObjectStore` verify sha256 checksums and honour versions and custom metadata, and add the `@xonava/testing/contracts/object-store` contract suite. `ObjectMetadata` gains an optional `metadata` field.
- **Breaking:** the PostgreSQL and D1 idempotency stores now throw `ConflictError` (as MySQL and the commit fence already did) instead of a plain `Error` when `renew`, `complete`, `ackClaimedInvalidation` or `completeClaimedInvalidation` lose ownership. A versioned `delete`/`deleteWhere` on an existing row with a stale version is now `OPTIMISTIC_CONCURRENCY_FAILED` and on a missing row `NOT_FOUND` on all three databases (previously PostgreSQL and D1 `delete` answered `NOT_FOUND` for a stale version, and MySQL/PostgreSQL/D1 `deleteWhere` answered `OPTIMISTIC_CONCURRENCY_FAILED` for a missing row).

### Patch changes

- A request body sent to an operation that accepts none is refused with 415 `BODY_NOT_ACCEPTED` ("This operation does not accept a request body") instead of a misleading `UNSUPPORTED_MEDIA_TYPE`.
- Built-in CRUD create and update now read the response row through the operation's own transaction, so PostgreSQL and MySQL return the created or updated row instead of a bare CREATED_OUTSIDE_READ_SCOPE / UPDATED_OUTSIDE_READ_SCOPE acknowledgement.
- D1 `acknowledgeBatch` now applies the core acknowledgement transition, reports an unobserved record as a conflict, and re-evaluates the fence when the record changes concurrently (a lost race is a stale claim, a concurrent lease renewal no longer fails the acknowledgement); the MySQL atomic record backend retries deadlocked transitions up to 12 times instead of 3, so concurrent claimers no longer fail with a raw deadlock error.
- `projectCommittedResult` hooks now read through the writing transaction, so they see the row just written on PostgreSQL and MySQL.
- A valid session for another scope on a route with a fixed scope (for example a tenant user calling a platform route) is now refused with 403 `ForbiddenError` instead of a 500 configuration error, so callers can no longer trigger server errors on such routes.
- Validation errors thrown by schemas from another zod installation are answered with 400 VALIDATION_ERROR instead of 500.
- MySQL idempotency store: responses that are JSON `null` or a JSON string now replay correctly (they previously never replayed), and a concurrent first acquire that hits an InnoDB deadlock is retried instead of failing.
- Job progress stores: a write now returns the row it wrote rather than a concurrent writer's later one (MySQL and D1), the PostgreSQL and D1 stores reject a first progress write that names a sequence other than 0 with a conflict as MySQL already did, and the MySQL store reads `percent` without losing precision.
- Fenced leases keep their fencing token across `release`: the next grant after a release now continues the sequence instead of restarting at 1, so the token is strictly increasing for a resource whether the previous lease was released or expired. The MySQL lease backend now retries a transition that InnoDB aborts with a deadlock or lock-wait timeout, as the MySQL record backend already did, instead of surfacing the error to a caller racing for the same lease.
- CRUD list handlers accept an opt-in `cursorTtlMs`; their cursors then carry an integrity-protected expiry and an expired cursor is refused with the stale-cursor 400.
- A request with no trusted session (`resolveTrustedSession` returned `undefined`) on an authenticated route without an anonymous principal now answers 401 UNAUTHORIZED instead of 500.
- The MySQL repository now refuses every predicate that matches all rows in `deleteWhere`, `updateManyWhere`, `updateOneWhere` and `findOneWhere`, as the PostgreSQL and D1 repositories already did. It previously recognised only a literal `true` predicate, so `Predicate.alwaysTrue()` (an empty `and`), `Predicate.not(Predicate.alwaysFalse())` or an `or` containing an always-true branch ran as `WHERE (1 = 1)` and updated or deleted every row.
- MySQL sequence and temporal stores now compare scope ids byte-for-byte (utf8mb4_0900_bin plus a SHA-256 `scope_hash` key); apply `0006_byte_exact_identifiers.sql` before upgrading.
- Fix three defects found by HTTP fuzzing: Fastify idempotent update and delete requests with path parameters were refused with 400, the Fastify CRUD plugin answered oversized bodies and unparseable Content-Type values with Fastify's own error codes instead of `REQUEST_BODY_TOO_LARGE` and `UNSUPPORTED_MEDIA_TYPE`, and a request body too large to fingerprint for `Idempotency-Key` caused a 500 instead of a 400.
- MySQL cache tag generations: the reference `cache_generations.scope` column is now `VARCHAR(256)` (it was `VARCHAR(100)`), so tags of up to the 256-byte maximum no longer fail every advance with "Data too long". Existing tables get the new width from `0006_byte_exact_identifiers.sql`.
- The `vitest` peer dependency range is widened to `^4.1.7 || ^5.0.0`. The published contract suites now declare their sequential groups with `describe(name, { concurrent: false }, ...)`, which runs sequentially on both Vitest 4.1 and Vitest 5 (`describe.sequential` is no longer available in Vitest 5's types).

## [0.1.0] — 2026-10-16

First public release, experimental. Internal builds before it were numbered `2.0.0-rc.N`; that numbering
is retired, and the sections below describe the changes since those builds. From here on, each entry is
generated from changesets by `npm run release:version`.

### Added

- **Workflows.** Per-step retry policies that run as durable timers, with a backoff cap and attempt-based
  termination for steps that keep failing. A terminal `compensation_failed` status. The delivered signal
  is available to the resumed step as `context.signal` (deep-frozen). Signals that arrive before their
  `wait` are buffered and consumed at most once, oldest first. A bounded `concurrency` option for
  workflow claims.
- **Events.** Pure, validated outbox and inbox delivery state machines, exposed as
  `deliverOutboxMessage` and `consumeInboxMessage`. Event provenance is carried through delivery and is
  required to publish. A documented event catalogue, including an `operation.completed` event.
- **Operations and transactions.** `TransactionOptions.timeoutMs`, enforced by the database where the
  adapter reports the `transactionTimeouts` capability. `runOperationDetailed`, which reports post-commit
  outcomes to callers. An `onCommittedEffectFailure` hook. Nested operations invoked through the
  execution context join the parent transaction.
- **Resilience.** A shared `BackoffPolicy`, a circuit breaker, a bulkhead, and a `withResilience`
  executor. Retry backoff is jittered, abortable, and bounded by the deadline.
- **Errors.** `cause` chaining on framework errors. New `TIMEOUT`, `CANCELLED`, and `UNAVAILABLE` codes.
- **Sequences.** Reset boundaries in any IANA time zone (UTC by default), embedded period formats, and an
  injectable clock.
- **Cache and idempotency.** Integrity-protected cursor `expiresAt` with a rotating integrity helper. The
  `IdempotencyPort.abandon` method releases an uncommitted reservation on PostgreSQL, MySQL, and D1.
- **Jobs and schedules.** `UNKNOWN_JOB_DEFINITION` dead-lettering, bounded by
  `unknownDefinitionMaxDeferralMs`. Schedule `remainingOccurrences` bounds catch-up.
- **MySQL adapter.** Every store accepts `{ database?, tables? }`. Transaction timeouts through session
  limits and a `KILL QUERY` watchdog. A `constraintMap` option that maps duplicate-key indexes to
  `ConflictError`. An `executionHistory` option (`"required"` or `"best_effort"`).
- **Rate limiting.** More window units.
- **Telemetry.** A bounded, non-throwing structured logger. Redaction of `jwt`, `bearer`, `session`,
  `signature`, and `auth`/`otp` keys.
- **Kernel.** One `Clock` and `TimerClock` in `@xonava/core/kernel`. The other clock abstractions are defined in
  terms of them.

### Changed

- **Predicates.** Incomparable operands evaluate to UNKNOWN. There is no coercion across kinds, so `"100"`
  does not equal `100`. Instants must be strict RFC 3339. Three-valued logic follows SQL semantics.
- **Workflow results.** Malformed `sleep`, `wait`, and `next` results fail with `INVALID_STEP_RESULT`
  instead of parking the instance. A `wait` or `sleep` no longer consumes a step attempt. Workflow
  configuration errors are `ConfigurationError`, not 409.
- **Jobs.** A non-serializable job result fails the job permanently. Job error text is truncated to 16 KiB
  on every store write. A job whose setup fails before its handler is released without spending an
  attempt. A failed job cannot be cancelled: every terminal status is sticky, and `cancel` returns
  `INVALID_STATE`.
- **Leases.** Lease renewals never shorten a lease, on every database. Callers that relied on a renewal to
  pull an expiry earlier must release the claim instead.
- **Claims.** `claimDue` and `claimDueSchedules` claim nothing for a limit that is not a positive safe
  integer, or for a negative or non-finite lease. Schedule claims return oldest-due first. A schedule held
  by a live claim no longer uses up another worker's claim limit.
- **D1 partitions.** Job partition keys serialize jobs only within the same scope and tenant. After the
  upgrade, jobs from different tenants that share a partition key can run at the same time.
- **MySQL.** `claimDue` stamps `startedAt` with the `now` it is given. Lease liveness stays on the database
  clock.
- **Signals.** A signal delivered to a terminal or unknown instance is not stored and returns
  `{ delivered: false, duplicate: false }`.
- **Rate limiting and errors.** Store faults are `UnavailableError`, and fail-open applies to them.
  Misconfiguration is `ConfigurationError`. Cancellations and deadlines raise `CancelledError` and
  `TimeoutError`, not raw `DOMException` values. Search cancellations and deadlines use the same
  classes.
- **Authorization errors.** `UnauthorizedError` is returned for authority that is not yet or no longer
  valid. `ForbiddenError` is returned for authority that does not cover the request. Previously these were
  `ConfigurationError` (HTTP 500). `issuedAt` allows 30 seconds of clock skew by default.
- **Operations.** A child operation's post-commit work runs only after the parent commits. A failed or
  unfinished child fails the parent. Read operations may invoke only reads.
- **Drizzle adapters.** Any non-framework error that escapes a transaction is reported as
  `PersistenceError`, with driver detail removed.
- **Retry.** Transaction retry happens only on a definite rollback, including `TransactionRolledBackError`
  at COMMIT. Idempotency-keyed requests now retry.
- **Cron.** `*/n` day fields keep their step, and day-of-month and day-of-week use the Vixie rule.
- **Retry defaults.** `retry.maxAttempts` is capped at 100, with a 100 ms default backoff.

### Fixed

- **Authorization.** Fields hidden by a read allowlist are no longer filterable, sortable, or searchable.
  Field writes are checked against both the pre-image and the post-image. Conditional deny policies block
  global capability checks. Equal-priority read allowlists intersect, regardless of order. Restricted fields are not filterable or sortable.
  A missing user attribute no longer compiles to the literal `"undefined"`, and a `null` no longer compiles
  to `0`. Deny-omitted fields are not re-granted. Recursive projection covers nested arrays. Paged results
  allow only the envelope keys.
- **Query and HTTP.** CRUD list endpoints honour only declared sort and filter allowlists. A retried
  idempotent `DELETE` or `UPDATE` no longer returns 404. Create-time ABAC checks run again
  on the transformed record.
- **Workflows.** A stalled non-idempotent step fails with `TIMEOUT` instead of re-executing. Cancelling a
  compensating workflow no longer overwrites its failure. Compensation failures are terminal. Failure text
  is sanitized and bounded.
- **Jobs and schedules.** Stale workers' transitions are detected on PostgreSQL. Exhausted expired claims
  are dead-lettered on all engines. A repeated enqueue of an idempotent job no longer throws a raw driver
  error. `renewLease` no longer shortens a lease. Failing schedules back off from 5 s to 15 min instead of
  starving other schedules. Timers above 2³¹−1 ms are rejected instead of firing after 1 ms.
- **Circuit breaker and retry.** Results from older circuit-breaker generations are ignored. Client
  cancellations are not counted as failures. A retry never starts while a timed-out attempt still holds the
  bulkhead slot.
- **Persistence and events.** Tenant-scoped batches reject outbox records scoped to another tenant or to
  the platform. Outbox appends that reuse an id with a different payload conflict. Consumers retry
  optimistic-concurrency conflicts.
- **Cache.** `delete` and `set` fence in-flight lookups. Monotonic tag generations survive `clear()`. The
  in-memory cache and KV store hold bounded LRU and tag lists. KV TTLs under 60 s are accepted.
- **Serialization and IDs.** Canonical JSON handles lone surrogates and key order. Cursors are bound to the
  entity, search, and projection they were issued for. Sequence and temporal identities reject non-strings.
- **Telemetry and secrets.** `hash` masking uses HMAC-SHA256 with an environment masking key, and fails
  closed without one. `partial` masking reveals at most the last four characters.
- **Rate limiting.** Atomic limiters reject `fail-open` as contradictory configuration. In-memory buckets
  are held in a bounded store that fails closed at capacity.
- **Adapters.** The MySQL conditional update is atomic. Lost-lease checks use `rowCount` on PostgreSQL.
  Versioned writes in D1 atomic batches assert one affected row. PostgreSQL 57014 and 55P03 map to
  `TimeoutError`, and MySQL 3024 maps the same way. Repository reads no longer leak SQL.
- **Entities.** Scope columns are protected and injected from the trusted scope. Tenant and application
  entities refuse other request scopes. Explicit audit maps merge with classification redaction, and the
  stricter rule wins.

### Breaking

These changes require action when you upgrade. Read [docs/KNOWN-LIMITATIONS.md](docs/KNOWN-LIMITATIONS.md)
for the deployment steps.

- **Migrations are required.** Apply the workflow signal-buffering migration on PostgreSQL, MySQL, and D1.
  Apply the MySQL schedule `next_run_at` nullable migration. Apply the job partition-head index migration on
  all three databases. The repository ships no production DDL, so port the fixtures to your schema before
  you deploy.
- **Rolling deploy order.** Migrate, drain the old nodes, then deploy.
- **MySQL sessions must run in UTC.** TIMESTAMP comparisons depend on the session time zone.
- **Signal identifiers are globally unique.** A signal whose id was already used for another instance is
  dropped and returns `duplicate: true`.
- **Entity access.** Tenant entities refuse non-tenant request scopes. Platform tooling that needs
  cross-tenant access must use a platform-scoped entity or an explicit operation.
- **Sorting, filtering, and search.** Entities with no sortable, filterable, or searchable columns reject
  client sorting, filtering, and search.
- **Sequences.** Resetting a sequence without an explicit `periodFormat` fails validation. Local years above
  9999 are rejected.
- **Policy literals.** `datetime` literals must be RFC 3339 with an offset. `date` literals must be real
  `YYYY-MM-DD` dates. Stored policies with looser literals stop loading.
- **Global capabilities.** A global capability is denied when a higher-priority conditional allow could take
  over its tier. This matches the record path.
- **Canonical JSON.** Integer-like object keys are ordered per RFC 8785, not as JavaScript orders them.
  Fingerprints of such objects change once.
- **Idempotency fingerprints** cover the raw request (body, path, and query). A retry that differs only in
  fields the schema would strip is now a conflict. Job fingerprint version is 5.
- **Cache keys.** Default entity cache prefixes are now `entity:module:namespace:name`. List and detail cache
  scope keys changed, so the first read after upgrade is cold. Explicit cache tags may not start with
  `tenant:`. Registering two compiled entities with the same explicit cache prefix fails.
- **KV cache.** Raw keys under `__tag__:`, `__revision__:`, or `__generation__:` are rejected.
- **Schedules.** Lifecycle instants must be ISO dates or date-times with `Z` or an offset. An Invalid Date
  passed to the schedule calculator throws.
- **Rules and aggregates.** Rule effective instants reject expanded years. Aggregate, rule, and entity module
  keys must be strings.
- **Rate limits.** Numeric limits and windows must be safe integers.
- **Temporal stores.** A page larger than the requested limit is rejected.
- **Configuration errors.** Worker configuration errors (dispatcher, registry, retry policy, schedule lease,
  `maxQueueAllOccurrences`) raise `ConfigurationError`.
- **Deploy window.** Rate-limit windows restart once after the deploy. Old list cursors are refused once with
  HTTP 400. Job fingerprint version 5 is not matched by workers on version 4 during the rollout.
