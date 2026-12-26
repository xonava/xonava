# Known limitations

> **Experimental.** Xonava is in its `0.x` series. Public APIs, persistence schemas,
> and wire formats may change in any minor release before `1.0.0`. Read this page before adopting the release or planning an upgrade. Behaviour changes
> are listed in the [changelog](../CHANGELOG.md).

This page lists what the framework does not do and where its database adapters differ on purpose.
The steps a deployment must run before it adopts a release are in the [upgrading guide](guides/upgrading.md).

## Certification scope

Release evidence comes from local multi-backend runs against PostgreSQL, MySQL, and D1 (Miniflare
SQLite). It does not certify:

- production topology;
- custom adapters;
- external advisories that were not assessed offline.

### Built-in certificate sets

The built-in PostgreSQL, MySQL and D1 certificate sets are emitted from the release check's proven evidence
([built-in certificates](spec/certification.md#built-in-certificates)). Read them with these limits:

- **What the evidence exercises.** The conformance suites call the adapter's public API (built, from `dist/`) against a
  database migrated with the shipped migrations; the table in [certification](spec/certification.md#built-in-certificates)
  lists, per guarantee, the API and the adversarial case. The audit, outbox, idempotency and tag generation tables (and, on D1, the
  assertion table with its ownership-fence trigger) come from the shipped migrations on every database; only the business
  tables are created by the suite. A deployment whose own tables diverge from the shipped shapes is outside the evidence.
- **Delivery, job, schedule and workflow checks, and MySQL's `lease.fenced`, are not certified.** The old suites listed
  them without exercising the adapter. They have store-level differential suites, not certification evidence. The temporal
  checks `temporal.atomicAppend` and `temporal.monotonicRevision` and the sequence check `sequence.atomicGapless` are
  certified on PostgreSQL, MySQL and D1 (see [certification](spec/certification.md)).
- **Topology is single-instance.** Each set states one primary (PostgreSQL, MySQL) or one D1 database; replicas, read
  replicas, multi-region D1 and sharding are not covered. Changing topology is outside the certificate.
- **D1 evidence is from the local Miniflare emulator**, not a deployed D1 database.
- **libSQL is not certified.** `@xonava/adapters/libsql` runs the D1 stores, and the D1 suites run on it, but there is no libSQL
  certificate set, and the D1 set does not cover it.
- **Only the release check emits sets.** `npm run test:certificate:<pg|mysql|d1>` proves the emit-and-verify path for one
  adapter from one local run; it is not a release and produces no release summary.
- **The build id covers the adapter and its migrations, not `@xonava/core`.** The set's `frameworkVersion` and
  `frameworkSourceRevision` bind the framework build.
- **Suite versions are fixed at 1**, so a certification does not yet record a change of suite logic beyond the source
  digest of the suite file.

A green unit or interface suite is not evidence of provider behaviour. See the
[release checks guide](guides/release-checks.md).

## Deployment requirements

The schema migrations, the schema version check, the MySQL session time zone and the upgrade notes for each version are in the
[upgrading guide](guides/upgrading.md). Apply its migrations before you run this release, and read the notes for every version
you upgrade through.

## Accepted differences between databases

These differences are intentional. The differential suites accept exactly these behaviours.

- **D1 bound parameters.** D1 allows 100 in one statement. An `in` list of more than 10 values binds one; a repository statement that
  would still need more (very many short lists or conditions) is refused with a validation error, where PostgreSQL and MySQL run it.
- **D1 claim read-back.** D1 reads a claimed job back in a separate statement after the claim `UPDATE`.
  A `cancel` that lands between the two can leave the claim result without a job it reserved (no
  attempt was counted for it). The job ends `cancelled` either way. `start` has no such gap: it reads the
  started job back in the same `UPDATE ... RETURNING`.
- **Transactions on D1.** D1 has no interactive transactions. Commit-outcome classification is proven
  on PostgreSQL and MySQL only.
- **libSQL** (`@xonava/adapters/libsql`, 0.14; [guide](guides/libsql.md)) runs the D1 stores, with D1's limits, and differs in this:
  - Proven on a local database file only. The path to a libSQL server is unit tested with a scripted client; no server was run.
  - An embedded replica (`syncUrl`) is refused. With a remote client every read runs in a write transaction, so that it reaches the
    primary, unless you declare `singleNode: true`, which nothing can check.
  - An integer above 2^53 is refused on read, where D1 rounds it. On a server, a write with `RETURNING` of such a value has
    committed when the refusal is raised.
  - Text with U+0000 is refused on write, because a local client returns text only up to that character. Such text written by
    another program comes back cut short. NaN and the infinities are refused, where D1 stores NULL.
  - A local client blocks the process while a statement runs or waits for a lock.
  - A local client that has run an `EXPLAIN` is refused for writes afterwards.
  - The adapter does not see a lock failure on a client the application also uses directly, and it opens that client's connections
    again after one of its own. Give it a client of its own.
- **MySQL transaction timeouts.** Timeouts use a session `max_execution_time` and
  `innodb_lock_wait_timeout`, plus a `KILL QUERY` watchdog at the deadline. The watchdog needs the same
  MySQL user or `CONNECTION_ADMIN`, and a pooled client. A single-connection client gets session limits
  only, with `transactionTimeouts: false`. `COMMIT` itself is not bounded by the timeout.
- **Execution history.** `executionHistory` accepts `"required"` or `"best_effort"`. MySQL defaults to
  `"required"`. Set the option explicitly when comparing deployments.
- **PostgreSQL text.** PostgreSQL `text` cannot hold U+0000. The job store replaces each U+0000 in
  failure text with U+FFFD instead of failing the write. The D1 job store does the same, for libSQL. MySQL keeps the character.
- **PostgreSQL cursors.** String-mode cursor values of `infinity` and `-infinity` compare as text.
- **Column types in authorization.** `datetime` policy literals are compared as canonical UTC instants.
  A `datetime` column must hydrate as a `Date`, or as that exact canonical string. A column that stores
  datetimes as text in another format compares as text, so a date-time equality policy does not match
  it. `date` literals stay `YYYY-MM-DD` and match both string and `Date` hydration.

## Operations and transactions

- **The invariant manifest excludes imperative effects.** `compileInvariantManifest` reports only the effects a definition
  declares (`outbox.required`, `afterCommit` hooks, declared guarantees). Durable effects, outbox records, jobs and events
  staged inside `execute()` are not in it, and optimistic concurrency is recorded as enforced per write call, not per
  operation. See [invariant manifest](typescript/operations.md#invariant-manifest).
- **MySQL sequence first allocation can deadlock without a `provision` connection.** A store built as
  `new DrizzleMySqlSequenceStore(transactionConnection)` inserts the counter row of a new key inside the caller's
  transaction, so concurrent first allocations of one `sequences` key can deadlock (InnoDB error 1213) when the
  inserting transaction rolls back; the database aborts one caller, which sees a `RetryablePersistenceError` with
  `classification: "deadlock"`. Build the store as
  `new DrizzleMySqlSequenceStore(transactionConnection, { provision: pool })`, where `pool` is a pool or an autocommit
  connection that is not part of the transaction: the missing row is then created outside the transaction as an
  unallocated row (value 18446744073709551615, exported as `MYSQL_SEQUENCE_UNALLOCATED`, not a counter) and the
  transaction only updates a committed row, so this deadlock cannot occur; the race suite shows none. Committed numbers
  stay gapless and unique and a rolled-back allocation restores the counter, but the unallocated row of a key whose
  first allocation rolled back remains, so code that reads `sequences` directly must ignore that value. Other
  deadlocks (two transactions allocating different keys in opposite orders) are unchanged: declare
  `atomicity: { kind: "standard", mode: "required", retry: { maxAttempts: 5, on: ["deadlock"] } }` so the framework
  replays the whole attempt (see [whole-operation retry](spec/operations.md#whole-operation-retry-normative)).
- **Effect typing is strict by default since 0.7.0.** `strictEffectTyping` is on unless you set `strictEffectTyping: false`, so
  the untyped `addBestEffortEffect` is refused with `UntypedEffectError`; only effects issued by `retrySafeEffect` and
  `commitOnlyEffect` register ([spec](spec/operations.md#effect-typing-retry-safe-and-commit-only-normative); see
  [Upgrading to 0.7.0](guides/upgrading.md#upgrading-to-070-strict-effect-typing)). Core types the effects it issues, not the side effects of user code: an external call made directly inside
  `execute` is not an effect and runs once per attempt under whole-operation retry, so issue it as a `commit-only` effect
  (or make it idempotent and issue it as `retry-safe`). A `retry-safe` effect is trusted to be idempotent: core runs it once
  per attempt and cannot check that.
- **Savepoints are opt-in and PostgreSQL and MySQL only.** Without `savepoints: true` an operation is one unit: a failed
  nested operation aborts the whole root transaction even when the parent catches the error (the `abort-parent`
  invariant in [operations](spec/operations.md#nested-atomicity-abort-parent-normative)). With it, `operation.savepoint`
  drops one step's work ([spec](spec/operations.md#savepoints-normative)). D1 and any atomic-batch operation are
  refused before any I/O. Limits: two savepoints on one transaction at the same time are refused, not serialized;
  retry-safe effects registered in a step are held until the outermost step succeeds, so they run later than outside a
  step; effects that act outside the database (a call made directly in user code) are not undone by a rollback; on MySQL
  a rollback to a savepoint does not undo changes to non-transactional tables or DDL, and a deadlock destroys the whole
  transaction, so a failed rollback is fatal and the operation is retried (when it declares `retry`) rather than
  continued; savepoints use one level of `maxNestingDepth`.
- **Driver errors.** Drizzle adapters report any non-framework error that escapes a transaction as
  a framework error with driver detail removed (`PersistenceError` when the failure is not recognised).
  Persistence errors carry a stable `classification` (`deadlock`, `serialization_failure`, `lock_timeout`,
  `unique_violation`, `unknown`), derived from engine codes along the cause chain; it never carries
  driver text, and anything unrecognised is `unknown`. Recognised failures keep their existing error
  type (a deadlock is a `RetryablePersistenceError`, a unique violation a `ConflictError`, a PostgreSQL
  lock timeout a `TimeoutError`), so read `classification` on those as well. Business code should throw
  framework errors (for example `BusinessRuleError`) so its own failures reach the caller.
- **Telemetry redaction is broad by design.** A key containing `token` is redacted unless it is a token count: split
  into words (camelCase, `_`, `-`, `.`, spaces), every word containing `token` is exactly `token` or `tokens`, one
  word is a count word (`max`, `min`, `count`, `total`, `used`, `usage`, `limit`, `remaining`, `budget`, `num`,
  `input`, `output`, `prompt`, `completion`, `cached`, `reasoning`...) and no word says the key holds the token
  itself (`value`, `hash`, `id`, `key`, `secret`, `raw`...). `maxTokens`, `tokenCount`, `tokensUsed` and
  `gen_ai.usage.input_tokens` keep their numbers; a non-number under such a key is still redacted. Run-together
  lowercase keys (`maxtokens`), `tokenizer` and every other fragment (`secret`, `session`, `auth`...) stay redacted.
- **Deadlines.** Database-enforced deadlines are available only where the adapter reports the
  `transactionTimeouts` capability.

### Calls that never answer (0.13)

- **An idempotency store, a rate limit that is not fail-open, or a database read or commit step that never answers can hold a
  request or a dispatcher tick open.** Only best-effort work has a limit of its own (five seconds). Set timeouts on the clients
  of your drivers.
- **The hooks and best-effort effects of an application are awaited until they settle,** also after the commit.
- **A direct call on the cache service (`set`, `delete`, `has`, `clear`, an invalidation) waits for its backend without a limit,**
  so an invalidation after a commit can hold a response open. Cached lookups do not. Set a timeout on the client of the cache.
- **Handing work back at shutdown (`release`, `releaseSchedule`) is awaited without a limit** by the dispatcher; the deadline of
  the shutdown coordinator ends it, and the claim lapses with its lease.

### Deadlines and in-flight cancellation

Every I/O port accepts an `io` (`signal`, `deadline`) and an expired deadline or aborted signal fails before the
I/O starts, for every call core makes (the guard does not depend on the adapter). What happens to a call that is
already running differs by driver, and no adapter promises full in-flight cancellation in 0.6:

| Adapter | Before the I/O | Deadline in flight | `io.signal` in flight |
|---|---|---|---|
| PostgreSQL (`pg`, Drizzle) | Yes, including `runInTransaction` | Yes, inside a transaction: `SET LOCAL statement_timeout` from `timeoutMs` or the remaining `io.deadline` | No. node-postgres cannot cancel a running statement through Drizzle; an abort is honoured at the transaction's next repository call |
| MySQL (`mysql2`, Drizzle) | Yes, including `runInTransaction` | Yes, inside a transaction on a pooled client: session `max_execution_time` and lock wait limits plus the `KILL QUERY` watchdog (`io.deadline` joins `timeoutMs`). A single-connection client checks `io` before the transaction only | Yes, inside a transaction on a pooled client: the same `KILL QUERY` fires when `io.signal` aborts, the transaction rolls back and the caller sees the cancellation. Outside a transaction, no |
| D1 | Yes | No. The D1 binding takes no signal or timeout, and a submitted batch runs to completion | No |
| KV cache adapter, R2 object store | Yes | No. The Workers bindings take no signal | No |
| In-memory cache, rate-limit store and object store | Yes | Not applicable: the work is synchronous | Not applicable |

A deadline is therefore checked before the I/O and not during it wherever the table says No. In every case a
transaction that has outlived its deadline or signal is never committed by core, and a multi-call operation stops at
its next call. `COMMIT` is not interrupted. `CacheService` does not take an `io` yet (its single-flight resolvers are
shared between callers); the `CacheAdapter` port does. `SecretProvider`, `HealthPort` and `ObjectStore` keep their own
existing `signal` and numeric `deadline` options. The atomic-batch execution methods take `io` like every other port: PostgreSQL and MySQL run them in a transaction and inherit its deadline handling, and D1 checks before its batch.

### Tracing and metrics

- **A schedule's trace starts at its occurrence.** The job continues `xonava.schedule.run`, which is not linked to the request that created the schedule. Rows written before 0.12, and a custom store that drops `traceContext`, start new traces.
- **Some handlers trace the request only.** Webhook, governance, machine identity and bulk handlers run operations through services with their own environment; those operations are not children of the request span.
- **Atomic-batch operations** (D1 and the batch fallback) have an operation span and the operation span's context on their durable outbox records, but no transaction, authorize or per-record append span.
- **The transactional outbox table is yours.** Persist `record.traceContext` through your `mapRecord` (a nullable text or JSON column) and restore it when you rebuild the record; without it the relay's envelope starts a new trace. The delivery record stores need no change.
- **Handlers are not run inside the span.** The bridge does not make a framework span the active OpenTelemetry context, so spans created by a handler's own instrumentation (for example a database client) are siblings, not children, unless you pass the context yourself.
- **No span links.** A consumer span is a child of the producer's append span; fan-out and batching links are not modelled.
- **Metrics gaps.** No database time yet. Job wait time is recorded for first attempts only. Queue depth stops at the limit of the call, and its age is that of the counted items. Inbox consumption and schedule runs record no metric.

### OpenFeature

- **Scalar flags only.** Xonava facts are boolean, string or finite number. An OpenFeature object flag cannot be bridged in either direction (`resolveObjectEvaluation` is `TYPE_MISMATCH`; `createOpenFeatureFlagProvider` declares only the three scalar types).
- **Flags are declared up front.** OpenFeature needs the value type and a default per evaluation, and a Xonava provider is asked by key alone, so `createOpenFeatureFlagProvider` serves only the flags listed in `flags`. There is no discovery of a vendor's flags.
- **The vendor call is not cancelled.** A deadline (default 2000 ms) fails the evaluation with `TimeoutError`, but the OpenFeature client call keeps running to completion in the background. `FeatureFlagContext` carries no `AbortSignal` or deadline of its own.
- **No caching or change events.** Every evaluation calls the vendor; the bridge does not cache, subscribe to OpenFeature provider events or invalidate facts. `ttlMs` only stamps `expiresAt` so a caller that caches knows when to re-evaluate. OpenFeature's `track()` API is not bridged.
- **Only core's context mapping reaches the vendor.** Evaluation context is the flat mapping in `docs/spec/feature-flags.md`; OpenFeature client, transaction and invocation contexts are merged by the SDK before the provider sees them, and the Xonava-side provider refuses any value that is not a scalar (a `Date` or object in the API context makes the evaluation `INVALID_CONTEXT`).
- **The flat context is trusted server input.** `createXonavaOpenFeatureProvider` rebuilds the scope from `xonava.scope.id`; an OpenFeature caller that can set that key chooses the scope. Build the context from the operation (`featureFlagContextFromOperation`), never from request input. Feature facts are not authorization.
- **Telemetry.** The hook and the bridge both emit `feature_flag.evaluated`; registering the hook on a client that is already bridged with the same telemetry port reports each evaluation twice. Logging goes through the telemetry port only.
- **Tested against `@openfeature/server-sdk` 1.23.** The peer range is `^1.23.0`; the web SDK is not supported.

## Authorization

- **Memberships (access through related rows).** An entity with `memberships` cannot declare a read cache. Each returned
  row costs a bounded lookup per membership whether or not a policy asks it; past 10,000 link rows per page the members
  are left unknown (fail closed). The database, not the in-memory recheck, decides a membership in a list or
  `findOneWhere` result, because a link may change between the two queries. Read models and row-level security
  generation refuse such a policy. A repository built by hand without the registry refuses it. On create a membership is
  UNKNOWN: an allow that depends on it permits no insert and a deny that depends on it refuses every insert.
  Application-scoped entities cannot declare memberships. D1 walks the rows the other conditions select and probes the link
  table for each.
- **Strict mutation authority and atomic-batch.** Strict mutation authority is the default from 0.5.0
  (`requireMutationPlan: false` on `createOperationContext` is the opt-out). Opaque atomic-batch commands
  cannot be constrained by a mutation plan, so from 0.6.0 an opaque atomic-batch mutation is always refused
  under strict mode with a `ConfigurationError` that names `commands: "semantic"`; `unconstrainedCommands`
  was removed, and a definition that still declares it is refused. With `requireMutationPlan: false` an
  opaque batch still runs, and any plan is still rejected for it.
- **Public reads are list and detail only, and strictly opt-in.** An entity can serve an anonymous list or detail
  through `publicRead` (see [public reads](spec/public-reads.md)). What remains refused: create, update and delete on
  a public route; a public route for a system-scoped entity or one whose policy needs a capability key, a role, a
  user attribute or a validity window; a public route without `resolveClientIp`, a rate limit for the route or with
  a `fail-open` rate limit; `fullText` search and the `transformQuery`/`projectResult` hooks on a public read; fixed
  scope resolution (a public route resolves its scope from its compiled resolver only); an include whose target
  entity does not itself declare a public read. Public list and detail accept a read-consistency class only when the
  entity declares `readConsistency` for the route.
- **Semantic atomic batches.** `commands: "semantic"` (0.6) is translated by the PostgreSQL, MySQL and D1
  adapters, and the built-in CRUD handlers' atomic-batch fallback (D1) uses it with the unrestricted plan, so
  D1 CRUD now enforces writable fields like every other provider. An update's `values` cannot set the primary
  key or the version column, `undefined` values are refused, a CRUD update with no values is refused with 400 (a semantic update with no values is invalid, even on a
  versioned entity), and command `values` and conditions are copied once when the batch is prepared (a
  `Date` or byte array inside them is copied, not frozen). D1 caveats: every update or delete adds a guard
  statement, so a batch holds about half as many of them as `maxBatchItems` (100) suggests and is refused
  by the limit check before it runs; the guard row (`__mutation__` in the assertion table) of a committed
  update or delete is kept until you schedule `assertionRetentionPrune` (0.6.1; see [upgrading to 0.6.1](guides/upgrading.md#upgrading-to-061-d1-guard-row-retention)); update and delete need
  `mutationAssertionTable` (inserts do not); D1's JSON transport carries neither integers beyond 2^53 nor
  byte arrays. MySQL counts a matched row, so an update that changes nothing is still a match. PostgreSQL
  and MySQL offer the capability outside a transaction only, and their audit, outbox, idempotency and
  cache-generation commands need the matching table or store in the provider arguments.
- **Read allowlists in the lowest tier.** A lowest-tier allow with a read map narrows the readable
  fields even when a higher tier decides the row, because read maps are allowlists.
- **Soft deletes.** If an ABAC policy condition references a soft-delete field, plan-constrained soft
  deletes are refused, because the update would leave the policy's scope.
- **Date fields on write.** ABAC `date` fields are strict by default from 0.5.0: only a real `YYYY-MM-DD`
  string is accepted, and every `Date` (even at UTC midnight: a driver serializes a `Date` in the process's
  local time zone, so storage could write a different day than the one authorized), number or other type is
  rejected with a `ValidationError` before the write is authorized. JSON request bodies cannot produce `Date`
  values, so this affects only server-side hooks that wrote `Date`s; write those `date` values as
  `YYYY-MM-DD` strings. A field can opt out with `strictDate: false` in its ABAC catalog entry
  (`{ key: "dueOn", type: "date", operators: [...], strictDate: false }`), which accepts a `Date` as an
  instant. A `Date` that is not UTC midnight is then evaluated as that instant, and if the database casts it
  to a calendar date, a date-equality deny can be bypassed. Opt out only where that gap is acceptable.
- **Trusted scopes.** Trusted ABAC and structural scopes are exempt from the caller's query budget by
  identity brand. A cloned scope loses the brand and is charged to the caller, which fails closed.
- **Push-down recheck fails loudly.** A plan-constrained `findMany` and `findOneWhere` re-evaluate every
  returned row with the core evaluator. A row the database returned that fails the recheck throws a
  detail-free `PersistenceError` (database and oracle disagree) rather than being dropped, and an adapter that
  does not return the widened predicate fields throws a `ConfigurationError`. `countUpTo` cannot be rechecked
  and relies on the `predicate.pushdownEquivalence` guarantee, which every built-in adapter proves against its
  database (a custom adapter must prove it, or production startup of an operation with data access refuses it).
  A number compared with a PostgreSQL `numeric` or MySQL `DECIMAL` column of more than 15 digits of
  precision (or an unconstrained PostgreSQL `numeric`) is refused with a `ConfigurationError`; see
  [predicates](spec/persistence/predicates.md#per-dialect-behaviour-the-differential-proves).
- **Predicate oracle precision.** Instants are compared at millisecond precision: an RFC 3339 literal with a
  non-zero sub-millisecond digit is UNKNOWN in the evaluator and a validation error in policies. A bigint
  compares exactly only with bigints and safe-magnitude numbers; larger numbers, infinities and NaN are UNKNOWN.
  A database that orders `NaN` or compares in microseconds is caught by the recheck, not accepted.
- **RFC 3339 parsing.** The parser rejects lowercase `t` and `z` and the leap second `:60`. An unknown
  operator evaluates to `FALSE`; validated inputs never reach it.

## Deprecations

None at present.

## Entities, queries, and idempotency

- **Durable codec fields** are encoded on every write and decoded on every read by the persistence mapping (see
  [spec/serialization-and-formats.md](spec/serialization-and-formats.md#durable-codecs-in-persistence)). What remains
  outside that:
  - Raw datasource access (`InfrastructureRawDataAccessCapability`, SQL you write) sees and writes the stored
    (encoded) form; no codec runs there.
  - A codec's `preserves` declaration is an attestation by the codec's author. It is checked for shape and
    consistency, never by running the codec, so a codec that declares `order: true` and does not preserve order
    produces wrong results rather than an error.
  - A predicate literal, a cursor value, a semantic atomic-batch command value, an ABAC policy literal and an
    audit or outbox image carry the encoded form, not the domain value. Repositories take and return the domain form.
  - A relation `localKey`, a primary key, tenant, version, soft-delete and entity-scope field cannot be a codec field.
  - List search defaults to a prefix match since 0.9; `searchStrategy: { kind: "contains" }` restores substring and reads the whole table. A prefix match is served by an index only if you create it (`*PrefixSearchIndexSql`; PostgreSQL needs `text_pattern_ops` unless the column uses the `C` collation; MySQL and D1 compare under the column's collation, and D1 only for BINARY text). Full-text search reads only the best `maxResults` (default 100) matches, so it does not page through every match and reports no exact total; a search term is refused below `minSearchChars` (2) and across more than `maxSearchableColumns` (3) columns. A full-text index covers one fixed field set: a caller denied search on one of its fields is refused, not searched on fewer. MySQL full-text uses the server's minimum token size and stop words; PostgreSQL uses the `simple` configuration unless you choose one; D1 needs FTS5 and its virtual table, which is not part of an export.
  - `searchableColumns` never accepts a codec field; `contains`, `startsWith`, `endsWith`, `isEmpty`, `isNotEmpty`,
    `isTrue`, `isFalse`, `includesAny` and `includesAll` are refused on one. `eq`, `neq` and `in` need
    `preserves.equality`; `gt`, `gte`, `lt`, `lte` and `between`, and sorts and cursor pagination, need `preserves.order`.
  - A provider that does not declare `capabilities.durableCodecs` is refused (`ConfigurationError`) for an entity
    with codec fields. The three Drizzle providers declare it.
  - A codec field in OpenAPI needs the codec's `encodedSchema`; without it document generation fails. The
    `scalar: custom` descriptor path stays unsupported.
- **Route contracts describe what you declare, not what the handler does.** A custom operation or hand-written endpoint
  (`defineRouteContract`) is documented and typed from its declaration; nothing infers it from handler code. The
  behaviour check (`operations` in `assertOpenApiMatchesHandlers`) holds a handler to the contract only through the
  requests you supply, and reports declared statuses it did not provoke. Contract schemas are a small subset: scalar
  path parameters; scalar or scalar-array query parameters (repeated name only, no comma or bracket forms); one request and
  one success body (JSON, `text()`, `binary()` or `empty()`; no multipart or form bodies, no server-sent events); `oneOf`
  only with a string discriminator, not nullable; no `anyOf` or `allOf`; no per-status success bodies or error bodies other
  than the standard envelope; no cookies. A `text()` or `binary()` response is one of its declared media types, chosen by the
  handler. The behaviour check builds an oversized request only for a `maxBytes` of at most 4 MiB. The client reads a
  `binary()` response as a stream and fails it past `maxBytes` while you read it. The client does not re-validate success bodies. A contract's 403 documents the
  framework's `FORBIDDEN` and `CAPABILITY_REQUIRED` for every authenticated route, and an application error with a
  custom code is a 400 (`PublicBusinessError`) unless the handler answers another status itself. Examples are checked
  against the schema at generation, not against a running handler.
- **List totals are bounded by default.** Since 0.9 an offset list reports a bounded total: `rowCount` is at most
  `pagination.totalCap` (default 10 000) and `rowCountCapped` is `true` when more rows matched, so a count above the cap is a
  lower bound, not the figure. `total: "exact"` restores the full count (a `COUNT(*)`, which grows with the table);
  `total: "none"` runs no count and reports `pageInfo.hasNextPage`. An offset page deeper than `pagination.maxOffset`
  (default 10 000 rows) is refused, so deeper reads need cursor pagination. At the repository, offset pagination returns
  `rowCount` only when the plan sets `includeTotal: true`; cursor pages never carry a total. A list that needs a bounded
  count needs a repository with `countUpTo(filter, limit)` (all three shipped adapters have it) and is refused without it.
  `queryLimits.maxCount` shares that one count, and it still probes under `total: "none"` because it bounds the result. A
  plan-constrained repository passes the real total through and omits it when its re-check drops a row.
- **List cursors** do not expire unless the entity's cursor `pagination` sets the opt-in `cursorTtlMs` (or the list handler is built with it).
- **Idempotency scopes have one encoding.** Since 0.5.0 every idempotency scope (HTTP writes, tenant-scoped port checks,
  atomic-batch commits, the job stores) starts with the execution scope id, `fscope:v1:...`; the `tenant:N:` form is no
  longer recognised and rows in it are migrated once (see [Upgrading to 0.5.0: idempotency scopes](guides/upgrading.md#upgrading-to-050-idempotency-scopes)).
  A tenant HTTP write scope holds the tenant's scope id twice, so it can be much longer than the old `tenant:` form. On MySQL
  the scope columns are `VARCHAR(512)`; a scope longer than 512 characters fails the write
  with a data-too-long error and is never truncated. A scope id is `10 + 4/3 x (31 + bytes of the tenant id)` characters, so a
  UUID tenant is 100 and the HTTP write scope is `2 x 100 + module + action + 2 x (actor kind + 36) + about 30`, about 330
  characters with a UUID actor and subject; that fits. Roughly 512 characters is reached with a 36-character tenant id and
  module, action and actor/subject ids totalling more than about 250 characters, or with tenant ids of more than about 100
  four-byte characters. PostgreSQL and D1 columns are unbounded `text`.
- **Job idempotency lookups by requester address the default keys.** `JobStore.getByIdempotencyKey` looks in the requester's own
  scope id. A tenant requester finds its tenant's jobs; a platform or system requester carries no scope key, so it finds jobs
  under the framework default key (`default` / `framework`) only. Enqueueing is unaffected: the unique
  `(idempotency_scope, idempotency_key)` index still returns the existing job for a repeated enqueue under any key.
- **Read consistency classes** ([spec](spec/query.md#read-consistency-classes)). `transaction` is declared in code only: over HTTP it
  is refused with 400, because a single list or detail read runs outside an operation transaction. `bounded-stale` is requested
  over HTTP only on a route that allows it, and a read that declares a class is never served from the response cache. A repository proves `strong` only until its
  provider is given a `readSource`; opting in with `primaryReadSource()` also proves `session`, `eventual` and `bounded-stale`
  (lag zero), and a transaction-scoped repository serves every class from the transaction. D1 has one source and no
  interactive transaction: `d1ReadSource()` proves everything but `transaction`, which is always refused. `session` is
  proven only by a primary (there is no session token). The lag ports are measurements, not guarantees: PostgreSQL reports
  time since the last replayed transaction, so an idle replica reads as lagging (never as caught up when it is not);
  MySQL reports `Seconds_Behind_Source` at one-second granularity and reports unknown for a server that is not replicating
  or whose replication threads are stopped. A promoted read inside a transaction whose source is not among the read
  model's sources is refused, not read from a replica. Replica routing is not part of the certificate sets (see
  [Certification scope](#certification-scope)).
- **Workflow, temporal and sequence retention (0.9).** `workflowInstanceRetentionPrune`, `temporalRetentionPrune` and
  `sequenceRetentionPrune` run as runner prunes and, since 0.10, as `xonava workflows prune-instances`, `temporal prune` and
  `sequence prune` (with `--dry-run`). The audit, idempotency and inbox prunes still have no admin or CLI action. On D1 the three
  CLI prunes are refused: a D1 batch can guard only the row it read, and these depend on a parent, a snapshot or a three-column key.
  A dry run (every prune) reports a capped count (10,000 or more) from the store's own selection; it is a snapshot, a tree of finished workflow instances is counted level by level, the outbox table prune and a custom store without `countPrunable` refuse it, and D1 counts only `jobs prune` and `outbox prune`.
  Only finished workflow instances older than the window (at least 24 hours) are deleted, with their signals, once their children are gone.
  Temporal pruning keeps heads and one snapshot per resource; an as-of read before that snapshot returns "no history", not an error.
  A pruned sequence period restarts at 1 if it is allocated again, so keep at least two periods and never prune a `never` reset.
  The job prune sweeps `job_executions` orphans only after a batch that deleted jobs, so a leftover orphan waits for the next deleting batch.
- **Quotas (0.15).** Windows are fixed, so a subject can use one limit at the end of a window and another at the start of the
  next. A refused quota is a rate limit error and shares its public code `RATE_LIMIT_EXCEEDED`. A deleted receipt is forgotten: its
  idempotency key counts again, so keep receipts longer than any retry. `quotaRetentionPrune` runs in a retention runner; there is
  no admin action and no `xonava quota` command. Quotas are not part of the certificate sets.
- **Migration domains.** The migrator adds domains and never removes one: taking a name off the list leaves its tables. It takes over a
  database only at exactly the schema 0.14 left (or the first 0.15 builds). The old test tables of a 0.14 database stay until
  you drop them ([list](guides/upgrading.md#old-tables-you-can-drop)).
- **Outbox table retention.** Outbox table rows are deleted only once the delivery store reports
  their event published, so keep that retention shorter than the delivery-record retention.

- **Includes** (see [relations](spec/relations.md)): the root and each include lookup are separate reads, so they
  share no snapshot; a concurrent write can show a parent without a child that just appeared. Under a declared read consistency they do read from the same source as the root (a replica or the primary), but still not from one snapshot. Include lookups are not
  counted by the target's own rate limits, only by the include budget. Included rows bypass the read cache. Targets
  with `projectResult` hooks cannot be included. Index the target's `targetKey` (with the tenant column first for a
  tenant-scoped entity); the framework does not create indexes. A request with `include` to a route that has no
  allowlist is 400, where earlier versions ignored the parameter. The typed client infers included relations only from
  a definition whose relation types TypeScript can infer or that carries them as explicit type arguments; a definition
  declared with explicit row type arguments alone needs the override type argument on the read (see
  [typed relations](spec/relations.md#typed-relations)).

### Authorization and the operation pipeline (0.9)

- **One bundle per module per request.** The CRUD handlers share the first `resolveAbacBundle` answer for a request context and module, so a host that returned different bundles within one request now sees one call, and the write transaction no longer asks the host (a second pool connection) when the pre-transaction check already did. The response read back after a commit asks again, because the write may have changed policies. A failed resolution is not remembered. The sharing is by the identity of the request context; a host that wants a bundle fresh for every use must resolve it outside `resolveAbacBundle`.
- **`createAbacBundleCache` keeps the policy fetch exact.** It asks the provider on every call and keys on the content it returned, so a changed policy is seen at once; it does not skip the fetch. The key is a SHA-256 over the canonical JSON of the policies, context, catalog, mode and time, so its cost grows with their size (once per call, instead of the normalisation, compilation, three clones and the digest). Input that is not canonical JSON is built uncached. The cache is per process and bounded (`maxEntries`, default 64).
- **Per-bundle derived data is cached on the verified bundle only.** The action scope, its simplified form, the policies of an action and the ordered field-read policies are computed once per verified (deep-frozen) bundle. A bundle that is not verified, and a policy list that is not a verified bundle's, is never cached.
- **Frozen predicates take the fast paths.** `in` lists become sets and the depth check is measured once only for frozen predicate nodes and frozen lists (a verified bundle's are). A predicate or list that is not frozen is evaluated as before.
- **Definitions are validated once.** `createOperation` and `defineReadModel` register what they validated; handing the frozen result back is not validated again, while a copy or a spread is. An object a definition holds that the framework does not own (a class instance, for example) is shared, not frozen, and its later changes are not re-checked on a run.
- **A full rule trace is still linear in the rules.** It lists every rule. With `trace: "none"` rules are picked by one required equality each (`field = literal` at the top of an `and`), so rules without one, and rules whose fact is a structured value, a date or a bigint, are still all evaluated. The index is built on the first such evaluation of a rule set.
- **`createAccessControl` does not know tenants.** A policy names no tenant, so pass the policies of one tenant, or a function that loads them by the subject's `tenantId`. A subject's decisions are a snapshot; make one per request. See [permissions on their own](guides/permissions-on-their-own.md).
- **Compiled predicates cover verified bundles only, and pay off with reuse.** Policies, action scopes and rules are compiled after 8 evaluations, so a bundle built for one request and one row is interpreted. Without `createAbacBundleCache` (or your own reuse of the bundle) each request's bundle starts over. A hand-built, spread or JSON round-tripped bundle is always interpreted and scanned.
- **The policy index needs a leading equality.** Record decisions, write decisions and field visibility skip policies of a large bundle (16 or more for the action) only by the first `field = value` their condition reaches. A bundle whose conditions start otherwise is evaluated policy by policy. The query scope and its row recheck contain every policy, compiled but not indexed. Skipping reads record fields as data: a record whose getter changes another field while it is read is not supported.
- **Left as it was.** The plan-constrained repository still proves every stored row's durable round trip for the recheck (skipping it would change a refusal), and masking still computes the HMAC per masked value. The 10 000-node caps on plans and definitions are unchanged.

### Round trips and transactions (0.9)

- **Create and update answer from the written row; proven identical to a re-read.** `integration/shared/writeResponseParity.ts` runs on PostgreSQL, MySQL and D1: masked and omitted fields, field-read overrides, database defaults, a generated column, a clock timestamp, the version, a tenant scope and an excluding scope give byte-identical responses either way; a row the scopes do not admit is always read back. Create and update responses carry no `include` relations, so that case does not arise.
- **`OutboxSink.appendMany` stages a whole operation's records at once.** The pipeline uses it when the sink has it (the shipped PostgreSQL, MySQL and D1 sinks do) and appends record by record otherwise. A batch is one multi-row insert plus at most one read for the rows the insert skipped (a replay, or a repeat inside the batch), with the fingerprint check `append` applies to each. D1 splits a batch under its 100-parameter statement limit. A record that fails validation now fails before any record of its batch is written; inside the operation's transaction the outcome is the same, because a failure rolls the transaction back. Audit entries that use the durable guarantee travel in the same batch as outbox records; a plain audit sink still writes one entry.
- **`deleteWhere` takes an opt-in `maxRows`.** A positive integer deletes at most that many matching rows per call and `deletedCount` says whether to call again; absent, every match is deleted as before. PostgreSQL no longer ships the deleted rows back, only their keys.
- **Outbox table prune resumes where it stopped.** Each call examines the oldest `limit` rows after the last one the previous call examined (the position is kept in memory per prune instance), so a backlog of undelivered rows at the head no longer hides the deliverable rows behind it. A call that reaches the end starts the next sweep at the oldest row, and a process restart starts there too; a row that is published behind the position is found on the next sweep. A page of old rows is checked with one delivery read (`OutboxStore.getMany`, optional; the shipped stores have it) instead of one read per row. On PostgreSQL the position is the exact `created_at` text, because a JavaScript `Date` would drop its microseconds.
- **Atomic delivery-record transitions take fewer statements.** PostgreSQL: lock the row and read the clock in one statement, insert the placeholder only for a key never seen before (6 statements became 4). MySQL: lock first, insert the placeholder only when the lock finds no row (4 became 3). D1 already ran its transition as one batch. Required-history job transitions on PostgreSQL clear the claim token in the one update (5 statements became 4). D1 `insert` returns the stored row with `INSERT ... RETURNING` (2 statements became 1). MySQL has no `RETURNING`, so its insert still reads the row back.
- **`lagProbeTtlMs` shares a replica lag probe (opt-in).** `createPgReplicationLagPort(db, clock, { lagProbeTtlMs })` and the MySQL equivalent reuse one lag reading for that many milliseconds and share one probe between reads that overlap. The default is 0, a probe per read. A reused reading keeps its observation time and the read adds the time since then, so the lag a bounded-stale read proves never drops below the real lag; the cost is that a replica which caught up shows its old lag until the window ends.
- **`includeLimits.concurrency` reads sibling relations together (opt-in).** Default 1, ceiling 8. The rows and the budgets are the same for any value; on a failure the relations already started finish and the first in plan order reports its error. It does not help inside a single transaction connection.
- **Cursor pages compute their binding digests together,** and the route digest once per handler. The cursors are byte-identical to before.
- **Cursor pages compare a row value where the database uses the index for it.** On PostgreSQL and D1 a cursor page whose sort columns share one direction, with no explicit NULL placement and no NULL cursor value, filters on `(a, b, id) > (?, ?, ?)` (`<` for descending or a previous page), each side the exact expression the single-column comparison and the sort use; the rows are the same as the OR-of-AND form's. Anything else (mixed directions, NULL placement, a bound the single-column compiler answers specially such as a fraction against an integer column, a NaN-capable float column, an unknown field) keeps the OR-of-AND form. MySQL 8 plans the row form as an index scan with a filter, not a range, so MySQL keeps the OR form.
- **A create or update response comes from the row the write returned when the scopes provably admit it.** The structural and read scopes are evaluated on that row with the core evaluator (the normative semantics); a `TRUE` skips the second read in the writing transaction, anything else (a scope that does not admit it, an evaluator error, another id) reads back exactly as before, so a row outside the caller's read scope still answers the acknowledgement. An update reads its row before the write only when an ABAC before-image or a version comparison needs it; otherwise the single-row UPDATE answers "not found" itself. A single-row update whose filter pins the primary key skips the candidate lookup on PostgreSQL and D1 (a primary key is unique, so the lookup could only repeat the UPDATE's filter). MySQL keeps its candidate lookup and read-back.
- **A plain workflow commit is one statement.** On PostgreSQL and MySQL a step that starts no child, waits for no signal and does not end the instance (so closes no receipt and cancels no descendant) is one UPDATE carrying the owner, token, revision and a live lease (D1 already ran it as one). Signal delivery to a live instance relies on the insert's unique key for the duplicate (a terminal instance and global dedupe still look first), and PostgreSQL consumes the receipt and wakes the instance in one statement. The PostgreSQL schedule claim reads its winners from the claim UPDATE's `RETURNING` (a zero-length lease still wins nothing).
- **`includeLimits.keysPerQuery` and `includeLimits.pageSize`** (default and ceiling 100, the repository's limits) set the keys per `in` lookup and the related rows per page; lower values send more, smaller statements, each counted in `maxQueries`.
- **Not done in 0.9.** (1) Request bodies are still parsed before authentication, because the CSRF and body-check order is specified and tested (TM8) and moving it changes which error a refused caller sees; it needs a decision on that order. (2) MySQL create, update and claims keep their read-backs and per-row statements (no `RETURNING`), and the D1 and MySQL schedule claims keep their statement counts. (3) Canonical JSON still takes its passes.

### Settings (0.15)

- **What `defaults` covers.** The runtime's `defaults` hold cache, rate limit, pagination, query limits and includes. Every other setting has one place. `defaults` never turn a cache on.
- **Page size.** A page holds at most 100 rows. The setting can only lower it.
- **What the check proves.** `verify` reads every number from the source and refuses one without a class. It compares a range with the code where the code names the default, the smallest and the largest value together. A range that is checked by hand-written conditions is copied into `docs/governance/settings.json`; one test then calls the code that checks it, for every range in that file: smallest, largest, one outside each, a fraction and a value that is no number. Two things are not tried there: that every place which uses a setting goes through that check, and the numbers in the rows marked with a text instead of a range, such as `1 to claimLimit`.
- **The CLI does not print settings.** `describeSettings()` does, because the CLI does not load the entities of an application.

### Settings (0.9)

- **One reference table.** Every setting, its default, its range and where it is set is in [settings](reference/settings.md), written from the source code. A setting that is not set changes nothing, and a bad value fails when the entity, operation, store or adapter is built, with a `Fix:` message.
- **New settings:** `includeLimits.keysPerQuery` and `pageSize` (lower only: the ceiling is the repository's own limit), `audit.valueLimits` (`maxNodes`, `maxDepth`) on an entity or operation, read-model `maxIndexedRows` (lower only), `deadLetterSweepLimit` on the three job stores, `deliveryCheckConcurrency` on outbox table retention, `sweepBatch` on `InMemoryCacheAdapter` and `InMemoryRateLimitStore`, and `maxTagMembers` on `KvCacheAdapter`.
- **Fixed on purpose.** Canonical JSON limits (part of the format version), cache key, tag and part limits (backing stores cap keys themselves), the authorization snapshot and definition node caps (a fail-closed guard), and the predicate evaluation depth. The table lists each with its reason.
- **Audit truncation is silent.** A value past `audit.valueLimits` becomes `"[truncated]"`, as it always did past the old fixed limits; raising the limits makes the record larger, so size the audit table for it.

### Choosing what is cached (0.13)

- **A size limit still pays the lookup.** `cache.maxEntryBytes` is checked after the data was read, so a route whose answers are always larger costs less with `list: false` or `detail: false`.
- **Deleting a key that was never filled does not stop a fill already running on another instance.** `CacheService.delete(key)`
  retires the key's nonce, and a first fill has none yet, so that instance can still store the value it read before the delete,
  until it expires. Invalidate a tag instead: that is always seen. Generated writes use tags and are not affected.
- **A key nonce that stays unreadable keeps its key uncached.** Nothing is stored while it cannot be read. Deleting the key, or the nonce's own expiry, ends it.
- **The invalidation state is still required.** With permission rules, a read fails when the tag generations cannot be read. A rate limit counted in the same backend keeps its own failure rule.

### Cache writes (0.12)

- **`KvCacheAdapter` alone still writes a tag list per tag and fill.** Its generations are eventual and an advance can be refused (KV allows one write per key and second), so the lists stay as the second path. `SharedGenerationCacheAdapter` and the in-memory adapter write none.
- **Without lists, `adapter.deleteTag` and `getTagKeys` do not see entries written by `getOrSet`.** Use `CacheService.invalidateTag`. In a best-effort service over those adapters it now throws when the generation cannot be advanced. Invalidated in-memory entries stay until their TTL or eviction.
- **A KV tag list and value read from before a `deleteTag` can leave a retagged key out of the list,** as in 0.11, until the edge sees the delete. KV tag lists still have no TTL.
- **A key nonce lives ten value lifetimes.** A value written shortly before its nonce expires is missed early and filled again.
- **Rolling upgrade from 0.11 (one KV namespace).** Entries, deletes and tag invalidations work in both directions. Three edges: while a 0.11 best-effort service cannot advance a shared generation, its `deleteTag` does not reach entries 0.12 stored without a list; a 0.11 `addToTag` of a value that 0.12 wrote is not covered (both calls of one fill come from one process); and a 0.11 value without a TTL that 0.12 overwrites leaves its `__revision__:` key behind until `clear()`.

### Cache (0.9)

- **Single-flight is per process.** One `CacheService` per adapter and mode serves every CRUD read and invalidation, so concurrent misses of one key in one process run one resolver. Different processes still each resolve a miss; it is an optimization, never a correctness mechanism.
- **Invalidation is per entity and per row only where it is provable.** Narrow invalidation applies only when the framework can prove that a cached read depends on nothing but the entity's own rows: no `include` allowlist, no `projectResult` or other function in `crud.list` / `crud.detail`, no full-text search strategy, and an ABAC bundle (if any) whose every policy condition is well formed and names only columns of the entity. Anything else, including a case it cannot tell, keeps the tenant-wide `scope` tag exactly as before. An explicit `cache.invalidation` always wins. Then a create retires the entity's cached lists and an update or delete retires the lists and that row's cached detail; reads of other entities and rows survive. An explicit `"entity"` is the author's assertion, not checked. A row id longer than 128 bytes, or not a string or number, has no tag of its own and retires every read of the entity.
- **The second generation read after a hit stays on by default.** `CacheConfig.recheckOnHit: false` skips it; a hit is then as fresh as the request's start, which is what every caller who saw an invalidation complete can observe.
- **Batched generation reads are optional on an adapter.** An adapter without `getTagGenerations` is read one tag per call. KV payload adapters and the in-memory adapter keep that path.
- **The in-memory adapter's byte bound counts encoded UTF-16 units, not process memory.** `maxBytes` and `maxEntryBytes` bound cached pages only; rate-limit buckets and nonces are bounded by entry count in their own namespaces.
- **KV still writes a revision beside each value.** Skipping it for keys that are never tag-deleted is not done.

### Projection pushdown on ABAC lists (default since 0.10)

- A list under an ABAC bundle that names `fields` reads only the columns it needs. `list: { abacProjection: "full" }` restores the 0.9 read of every column. A list without `fields` reads every column either way.
- It applies to the offset and cursor list routes under an ABAC bundle. A route without a bundle already pushed `fields` down.
- A `crud.list.projectResult` hook forces a full read unless the entity declares `list.projectResultReads`. A hook that reads a column it did not declare sees it missing (the rows carry the requested fields, the declared columns and the columns the read needs), so declare every column the hook reads. After upgrading from 0.9, a hook that already declared `projectResultReads` is now narrowed by default; a hook that did not keeps the full read.
- A condition on a name that is not a declared column cannot be proved to read only the columns it names, so that entity reads full rows.
- The tenant field is always read (the tenant-scoped persistence verifies every row) and stripped from the response when it was not requested.
- The cached page of a narrowed read is keyed by its read set, so every ABAC list page that names `fields` misses once after the upgrade; with `"full"` the keys are the 0.9 keys.
- D1 bills by rows read, not columns, so pushdown does not change its bill; it still narrows decoding and transfer.
- The parity suite (every scenario, field set, sort and page, byte for byte against the full read) runs on PostgreSQL, MySQL and D1 with the default.

### Request path costs that remain (0.10)

- **Hash masking costs one HMAC per masked value, only where an operation supplies a `maskingKey`.** The CRUD routes never do (a `mask` field policy there is a fixed replacement), so the cost is not on the HTTP path and was not reduced: it is about 20 microseconds per value (four SHA-256 blocks in portable JavaScript), and a faster HMAC needs a key-pad API that is not part of 0.10.
- **The durable round-trip recheck still runs for every row of a plan-constrained read, for every codec field.** It is a no-op for an entity without codec fields. For one with codec fields it costs about 14 microseconds per value (encode, decode and three canonical-JSON passes). Skipping it for fields the predicate does not read would change which refusal a malformed stored row produces, so it stays; saving the second `encode` call was measured and gave no gain.
- **A request through a database is dominated by the database.** The framework's own time is roughly 0.3 to 0.6 ms of a 9 to 10 ms list, so a saving in it is real but is not visible in `bench:compare` against a real PostgreSQL; use `npm run bench:cpu` for it ([the request path in 0.10](performance/0.10-request-path.md)).

## Webhooks

- **Workers cannot resolve or pin a destination.** The `fetch` transport refuses IP literals and local names, but a public
  name that resolves to an internal address is not detected. The Node transport has no such gap.
- **At least once.** A crash between sending and recording repeats the request with the same `webhook-id`.
- A replay or test send whose enqueue is lost after the commit stays `pending` until [replayed](spec/webhooks.md#management).
- On D1, `endpoints.delete` removes the delivery rows after its batch.
- Events published while an endpoint is paused are recorded as `skipped` and are not sent on resume; replay them.
- No event ordering: retries let a later event arrive first.

## Notifications (0.14)

- **Recipients are yours to check.** The framework writes them into the operation's scope but cannot know who belongs to it.
- **`read-all` can mark one the person has not seen.** An id carries the time `notify` ran, not the commit. One written by a
  transaction that commits after the list was read, with an earlier time, is within `upTo` and is marked read. It stays in the list.
- **Order within one millisecond is arbitrary**, and clocks of two servers may differ.
- **External channels deliver at least once**, and one already being sent when it is archived or erased cannot be recalled.
- On D1, and in every atomic batch, a repeated `notify` appends delivery events that find no notification and send nothing.
- `dedupeKey` holds only while the first notification is kept: after it is pruned or erased, the same key notifies again.
- A recipient id of more than about 50 characters in a non-Latin script can exceed the topic limit; that person gets no live signal.
- No digests, quiet hours or snoozing, and no delivery status per channel in the inbox; the relay's records hold it.

## Jobs and schedules

- Worker-thread jobs (`threadedJob`) need Node.js; Cloudflare Workers have no equivalent. A thread is not a security sandbox ([limits](guides/scaling.md#cpu-heavy-jobs)).

- **Tenant fairness (0.10, opt-in).** [Fair claims](spec/execution.md#tenant-fairness-normative-opt-in) share slots between tenants and do not compare `priority` or `run_at` across them. The ring position is kept in memory per store instance: a dispatcher restarted more often than it completes a turn of the ring can keep missing the tenants at its end. A claim that cannot fill its slots, an idle poll included, walks every tenant that has open jobs (about six D1 rows read per such tenant); use `idleBackoffMultiplier` where that matters. Jobs in retry backoff are read and passed over until they are due, so a tenant with very many of them costs each fair claim that reaches it. A plain (not fair) claim still reads scheduled jobs that sort before the due ones. A fair claim costs several statements per tenant served (at most four rounds), and on D1 each counts as a subrequest; keep `claimLimit` small where that matters. With `maxRunningPerTenant`, a claim on PostgreSQL or MySQL can skip a tenant another dispatcher is serving. Workflow claims have no fairness setting.
- **Reservation versus start.** A claim only reserves a job; the attempt counts when the dispatcher calls `start`
  (see [reservation and start](spec/execution.md#reservation-and-start-normative)). A claimed job that waits behind a slow
  earlier job in the same batch, or whose worker dies before `start`, loses its lease without spending an attempt, and
  is claimable again with its attempts unchanged. The lease of a reservation is still bounded: the dispatcher renews it
  right before `start`, so a job that waits longer than one lease duration is reported as `lease_lost` and re-claimed
  rather than run late. Every `JobStore` implements `start`: the dispatcher refuses a store without it, and a claimed job that is not a reservation (`reserved: true`) is never run: it is reported as a `store_contract_violation` error and its lease is left to lapse.
- **Terminal job history.** Every terminal transition writes one execution-history row, including the dead-lettering of
  an exhausted expired lease inside `claimDue`. The row is atomic with the state change only for a store configured
  with `executionHistory: "required"` (the MySQL default; `store.capabilities.atomicTerminalHistory` is `true`). With
  `"best_effort"` (the PostgreSQL and D1 default) the row is written after the change and a failure to write it is
  reported as `historyError`, not rolled back; check `capabilities.atomicTerminalHistory` before relying on it. A claim
  dead-letters at most 100 exhausted leases per call, one at a time; the rest wait for the next claim.
- **Job checkpoints and U+0000.** A job checkpoint whose strings or keys contain U+0000 is refused with a
  `ConfigurationError` on every database, because PostgreSQL `jsonb` cannot store it. Unlike failure text, a
  checkpoint is not replaced, so the resumed state is never silently altered. Checkpoints that MySQL or D1 stored
  with U+0000 still read back, so their jobs resume; only new writes are refused.
- **Unknown job definitions** are held for at most `unknownDefinitionMaxDeferralMs` (24 hours by default)
  from their first deferral, then dead-lettered.
- **Rows written before 0.4.3 have no execution authority, and are never run until you backfill them or re-enqueue them.** Jobs, workflow
  instances and schedules carry a `DurableExecutionAuthority` (see
  [durable execution authority](spec/execution.md#durable-execution-authority-normative)). Rows that predate the `authority`
  column have `NULL`. The dispatchers never claim them: the job and workflow `claimDue` filter on a non-null authority, so your
  existing queue and in-flight workflows stay pending, untouched, rather than being dead-lettered or failed. There is no opt-in
  (the 0.4 `legacyAuthority` option was removed in 0.5.0). The dispatcher logs a warning when it finds waiting rows: on a worker's first tick and then every `authorityGapCheckIntervalMs` (default 5 minutes, `0` for every tick). The
  probe is bounded and stops at 1000 rows, so read the logged number as "at least" when it reaches 1000. To see them yourself:
  `SELECT count(*) FROM jobs WHERE authority IS NULL AND status IN ('pending','retrying')` (and the same on the workflows table
  for non-terminal statuses), or call `countWithoutAuthority()` on the stores. **Before upgrading to 0.5.0, drain them** by
  backfilling the column from a trusted source (the text `encodeDurableExecutionAuthority` produces, issued for the row's own
  scope and version) or by re-enqueuing the work from a trusted operation. A job store whose column map has no `authority`
  column cannot claim at all (a `ConfigurationError` names the migration). A row that somehow reaches a worker without authority
  fails closed with `AUTHORITY_MISSING` (dead-lettered or failed, and reported in the dispatch result), and a corrupt authority
  column is `AUTHORITY_INVALID` (terminal), not missing.
- **Idempotent re-enqueue keeps the first authority.** An enqueue that returns an existing job for the same idempotency key
  returns that job with its original authority; the authority is not part of the job fingerprint.
- **A schedule is created, never edited.** `createScheduleFromOperation` creates a schedule from a trusted operation and
  `disableScheduleFromOperation` stops one; there is no enable and no update, because the stored authority belongs to the
  principal that created the schedule (see [schedule creation](spec/execution.md#schedule-creation-normative)).
  Replace a schedule by disabling it and creating a new id. Schedules written by hand (the host writing the `authority`
  column with `encodeScheduleAuthority`) keep working; a schedule without authority materializes jobs without authority,
  which fail closed. A schedule store implements `ScheduleWriteStore` only in the PostgreSQL, MySQL and D1 adapters; the
  first occurrence is found with the default `Intl` time zone adapter, whatever `tzAdapter` the dispatcher uses afterwards.
- **Replay authority is recorded, not enforced at run time.** `InboxReplayRequest.authority` (causation `replay`, for the
  record's scope, provenance equal to `requestedBy`) is validated and stored on the replayed record. The inbox consumer is
  your handler, so the framework does not derive its run context from it; read it from the record.

- **Shutdown release is at-least-once (0.10, opt-in).** [A released claim](spec/execution.md#shutdown-normative-opt-in)
  runs again from the start. A handler that ignores its signal keeps its claim until the lease lapses, which spends an
  attempt, and is run beside itself only with `releaseUnsettled`, or if the old process outlives the lease. It can then
  repeat an external effect that is not behind `fencedEffects` or an idempotency key; a non-idempotent workflow step
  interrupted this way is run again, as after a crash. A claim the database is slow to release within
  `releaseTimeoutMs`, or an inbox claim whose transaction a hanging handler holds open, waits for its lease. The
  idempotency finalizer's own claims lapse with their leases. Child-process tests cover jobs and HTTP on PostgreSQL and
  MySQL; workflow, schedule and delivery release are tested in process (delivery stores also against the three
  databases). Cloudflare Workers has no shutdown signal.

## Workflows

- **Buffered signals** are kept pending and consumed, at most once and oldest first, by the next `wait`
  for that name. Consumption is atomic with that `wait`'s commit.
- **Definition pinning is always on (0.8.0).** A claimed instance runs on the version stored with it and is never
  upcast by the dispatcher; the `pinning` option was removed and is refused. See
  [Upgrading to 0.8.0: workflow definition pinning](guides/upgrading.md#upgrading-to-080-workflow-definition-pinning).
- **A held instance is held, not failed.** An instance whose pinned version no worker registers is
  handed back without consuming an attempt, once per lease, and reported as `workflow.dispatch.version_deferred`
  each time. It stays that way until a worker registers the version or an operator runs
  `workflows migrate`; alert on the telemetry event, because nothing else changes.
- **A migration moves forward only, and only between runs.** `compensating` and terminal instances are refused (a
  compensating instance finishes on the version whose steps it compensates), a downgrade is refused, and an instance a
  worker holds (a live lease) is refused and has to be retried. An instance whose authority is `"exact"` for another
  version cannot be migrated: the authority is never widened or replaced; start a new instance or issue the workflow
  with `definitionVersionRule: "at-least"`.
- **A migration needs an upcaster for every version step**, including an identity upcaster when only the code changed,
  and the target must define the instance's current step and a `compensate` handler for each step on its stack.
- **Atomic-batch ports (D1) check the lease when the migration is planned**; a worker that claims the instance after
  that moves the revision, which the batch pins, so the migration is planned again and not applied.

### Workflow signal identifiers are per instance

A signal is identified by its instance and its identifier. Delivering the same identifier to another instance, or in
another tenant, stores a separate receipt, and delivering it twice to one instance returns `duplicate: true` and
stores nothing (the `workflows` domain). Before 0.4.3 an identifier was unique across all
instances and tenants, so reusing one on another instance silently dropped the signal; reusing identifiers across
instances therefore starts delivering after the upgrade. Pass `dedupe: "global"` to `deliverSignal` to keep the old
rule for one delivery: an identifier already stored for any instance is a duplicate. The option is checked per
delivery, so it only sees receipts that exist: a default delivery of the same identifier to another instance stays
accepted. The global check is a lookup in the same transaction (an advisory lock on PostgreSQL, a named lock on MySQL,
and a conditional insert in D1's atomic batch) and costs one extra index probe on `workflow_signals.id`.

## Cache and rate limiting

- **KV generation pairs.** Generation pairs that concurrent invalidations have diverged stay diverged,
  fenced and bounded, until the next advance.
- **Rate-limit memory.** The in-memory rate-limit store is bounded. At capacity it fails closed rather
  than evicting buckets.

- **Tagged entries go cold after an upgrade.** Tagged cache entries are stored under a per-key nonce, which
  changed the stored key format. Entries written before the upgrade are not read (no reader for the old
  format, by design: a cache), so tagged values are recomputed once, and instances on different versions
  do not share tagged entries during a rolling deployment.

## Tooling

- **npm 10 crash on the Vitest peer.** npm 10.9 can crash with `Cannot read properties of null (reading 'edgesOut')` while it resolves the `vitest` 4 peer of `@xonava/testing`. `--legacy-peer-deps` avoids the crash, but it also skips the peer, so install `vitest` explicitly.

## Machine identity (0.11)

- Key scopes are enforced where the framework authorizes: operations, framework CRUD and custom handlers, planned includes. Code that reads a repository directly, or runs without a request context, is the host's to check.
- Replayed inbox events do not re-check the key that caused them; jobs and workflows do.
- Work queued by a key stops when the key expires, including at the end of a rotation overlap.
- There is no verification cache; every authentication reads the key and its account. Rate limiting failed attempts is the host's.
- Changing the pepper invalidates every key; there is no pepper versioning.

## HTTP adapters

- **Early refusal and the body (0.10).** Write handlers read the body after authentication, admission, CSRF, permission and rate limit. A step that reads a clone of the body without declaring `readsRequestBody` / `csrfReadsRequestBody` reads it before the caller is admitted, and this cannot be detected; it is bounded by the route's limit. The one way around that bound is `new Request(request)` (or passing the request to `fetch`) inside such a step when no `Content-Length` is declared: the platform copies the original body, past any replacement on the object. Under Hono, Next.js and Fetch runtimes, what the runtime buffers before the handler is its own.
- **Overload protection (0.10, opt-in) is per process.** A stream silent for `streamIdleTimeoutMs` is cancelled, so quiet event streams need a heartbeat or an unwrapped route. It counts requests to the handlers you pass it to, not jobs, consumers or hand-written routes you do not wrap. The database signal is a probe you supply (D1 has no pool to ask), and it counts waiting callers, not waiting time. A refusal is not audited.

- **`reportError` is request-scoped to an adapter.** The reporter is read from the adapter that received the request. A CRUD or write handler called directly (not through the Hono, Fetch, Next.js, Express or Fastify adapter) answers its own errors without reporting them. Errors that a reporter itself throws or rejects with are dropped, not logged.

## Idempotency policy

- **A derived operation cannot read the existing record to build its input.** The derived key is computed before the reservation, so a write handler configured with `resolveExistingRecord` is refused with a `ConfigurationError` when `idempotency` is `derived`; declare `required` for updates and deletes that need the current row.
- **A transport-optional key no longer exists.** A mutation is `required`, `derived` or `forbidden`. A client that sent the key only sometimes must now always send it (`required`), or never (`derived`, `forbidden`; a supplied header is refused with 400).

## Operations CLI

The `xonava` CLI and `@xonava/core/admin` ([reference](reference/cli.md), [spec](spec/admin.md)) have these limits:

- **`xonava explain` and `doctor` read a plan, not a workload (0.10).** `explain` plans only the statements the project declares, with the
  parameter values it gives, so a plan can differ from the one a different value gets; it flags a table only when a bounded count finds at
  least `--min-rows` rows (default 1000), so on a small or freshly created copy it reports `not meaningful`. The index it suggests comes from
  the statement's equality, range and order columns alone: it reads no statistics, does not weigh the write cost of the index, and gives no
  suggestion for an `OR` filter or a leading-wildcard match (the full-text generators serve those). `doctor` compares index names, not
  definitions: an index with the right name and the wrong columns passes. A PostgreSQL table outside the search path with no
  `frameworkSchema` or schema in its declaration, and copies in several schemas, counts an index only when every copy has it. `openapi diff` reads JSON only and compares two documents the
  caller supplies; it does not fetch the released document.
- **On D1 four actions are still refused.** D1 has no interactive transactions, so the job retry and cancel, workflow retry and outbox retry and prune actions run as one atomic D1 batch with their audit record (`atomicBatchAdminPorts`, `createD1JobAdminBatch`, `createD1WorkflowAdminBatch`, `createD1OutboxAdminBatch`). `workflows.cancel` (it also closes a variable set of pending signal receipts, and a concurrent signal insert does not touch the instance row, so a race cannot be guarded) and the three prunes whose prunability depends on another table's row (`jobs.prune-progress`, `workflows.prune-signals`, `outbox.prune-table`) are refused with a configuration error (exit 6) before anything is touched. A D1 prune is one bounded batch of at most 49 rows (100 statements, two per delete plus the audit record); run it again for more. The application's authorization plan must list `D1_ADMIN_WRITABLE_FIELDS` as writable.
- **A prune is one batch per transaction**, each with its own audit record (at most `--limit` rows, at most `--max-batches` batches); a failure or Ctrl-C stops it at a batch boundary and the batches already done stay deleted and audited. On D1 a prune is one atomic batch of at most 49 rows (`--max-batches` has no effect); run it again while `moreRemaining` is true.
- **Denied actions are not audited**, consistent with the core pipeline: it authorizes before the transaction and audits only operations that ran.
- **Job retry** applies to `failed` and `dead_letter` jobs only, and resets the attempt count. A job that is `running`, `pending` or `retrying` is never touched.
- **Workflow retry** reopens compensation of a `compensation_failed` instance only. A `failed` workflow (its steps exhausted) cannot be restarted; start a new instance.
- **Outbox retry** requeues a `dead_lettered` delivery only. There is no outbox cancel: a pending delivery is published or dead-lettered by the delivery runner.
- **Listing order** is by id (jobs newest first, workflow instances and outbox deliveries ascending), not by creation time of the work; a row inserted behind the cursor while paging is not shown in that listing.
- **Cancelling a job with a live lease** requires `--force` and fences the worker out; work the worker already did is not undone.
- The CLI is not a daemon and keeps no state: scripts must read the exit code (and `--json`) of each command.
- **`xonava init` and `generate entity` (0.10) write files and wire nothing.** `init` makes a Hono project only; `generate entity` supports the `string`, `integer` and `boolean` field types, creates a new table and never edits an existing file, so the route, the module registration and the policy are added by hand (the command prints them). The projects are tested by `npm run test:starter`, which needs a PostgreSQL or MySQL 8 server for those two databases; `npm test` does not run it.

## Child workflows (0.8.0, opt-in)

- **Results reach the parent on the next dispatcher tick**, not in the child's own commit (delivery through the parent's signal wait keeps lock order parent before child). Latency is one tick plus the claim of the parent. Delivery scans the children that still carry the delivery mark (index `settle_pending_at`), oldest first and at most 50 per tick, so a very large number of ended-but-undelivered children is worked off over several ticks and the scan costs about the number of live and undelivered children.
- **Each result is delivered once per receipt.** A crash between the delivery and clearing the mark repeats the delivery; that is a duplicate receipt and wakes the parent once. The duplicate check is by receipt, so if the receipt itself was pruned (signal retention, at least 24 hours after it settled) before the mark was cleared, a repeat would store a fresh receipt for a parent that has already moved on; the receipt is then pending for a wait on that child's signal name, which nothing waits on again.
- **No foreign key from `parent_id` to `workflows(id)`.** The framework never deletes an instance, and an operator who deletes rows by hand can orphan children: a child whose parent row is gone is run and settled like any other and its result delivery stores nothing.
- **Limits.** `maxDepth` bounds the chain, `maxChildrenPerParent` the direct children of one parent and `maxTreeSize` (default 256, ceiling 10000) all descendants of one root, each counting ended children too, so a tree never exceeds `maxTreeSize`; choose it for the worst case you accept. A commit that starts children takes the root's row lock before the parent's, so heavy fan-out under one root serializes on that root. Cancelling a tree is capped at 64 levels per commit on PostgreSQL and MySQL, which the maximum depth stays far below.
- **A parent cannot complete with a child that has not ended** (`CHILD_LIVE_AT_COMPLETION`): the step fails and its failing commit cancels the live children. Wait for every child you start before returning `complete`.
- **Child and parent definitions are resolved by type and version when the parent's step runs**; a child definition that is not registered in that process fails the parent's step (the child is not inserted). Definition pinning, when enabled, applies to a child exactly as to any other instance.

## Refusal messages (0.8.1, complete in 0.8.3)

- **Every refusal names what, why and the fix.** `scripts/verification/refusalMessageBaseline.json` (the list of messages written before the rule) is empty since 0.8.3: the check allows no exception, and a new refusal without a `Fix:` clause (or a one-sentence requirement) fails `npm run verify`. A same-file helper that throws its parameter, such as `fail(message)`, is checked at its call sites.
- **The `Fix:` text is advice for the developer, not a public field.** It is part of the internal message and `remedy`, which transports never expose; the public message and code of an error do not change.
- **A message that forwards another error's text is not checked.** When a refusal passes an inner error's message through (a nested parse or validation error), the `Fix:` clause belongs on the inner message.

## Served API docs and the breaking-change check (0.8.1, opt-in)

- **The docs page is a static reference, not an explorer.** It shows operations, parameters, request and response schemas as JSON and has no "try it" console, because it loads no script. Serve `openapi.json` to a renderer you host yourself for that. Schemas are shown as written (`$ref`s are not expanded).
- **Authentication is yours.** `access.authenticate` is called with the `Request` and must return exactly `true`; the framework does not resolve a session for the docs routes, and a docs route you mount `public` is readable by anyone who can reach the server. There is no default access.
- **The served document is a snapshot** taken when the handlers are created; regenerate and rebuild them to serve a changed document.
- **The comparison reads what an OpenAPI 3.1 document states, not what handlers do.** It resolves local `$ref`s only, compares `oneOf`/`anyOf` alternatives by their text, treats a changed `allOf` and any changed keyword it does not understand (`const`, `not`, `if`, ...) as breaking, and ignores descriptions, examples, vendor extensions and components no operation reaches. A response enum value added is classified breaking, because a client with an exhaustive switch fails on it.
- **The baseline check holds the framework's generated contract for a fixture application**, not your application's. Use `diffOpenApiDocuments` against a baseline of your own document for that.

## Tamper-evident audit (0.10)

- **Opt-in, symmetric.** Sealing needs a sealer and the chainer needs a schedule. Seals and checkpoints are HMACs: whoever can verify can forge, and an attacker holding the key can rewrite the chain. Only an anchor published earlier to storage the attacker cannot edit bounds that.
- **Tail truncation is detected only against an anchor.** Without one, `audit verify` says `anchored: false`.
- **Unprotected window.** With deferred linking (the default) a sealed record that is not yet linked can be deleted or have its seal stripped without detection. Link at an interval you accept, or declare `audit.link: "transaction"`.
- **Linking in the transaction serialises a chain.** Writers of one tenant wait for each other from the link to the commit ([numbers](guides/activate-the-audit-chain.md#link-with-the-write)). Run the chainer with `heads` and upgrade every process before turning it on. On D1 a lost race sends the batch again, 20 attempts, then a `ConflictError`; a D1 provider has no other whole-operation retry. The newest linked records can still be deleted unnoticed without an anchor.
- **Activation is the trust point.** Records present when `audit activate` runs are adopted as they are; a forged record inserted earlier is not detected. After activation an unsealed record is a finding (even backdated), and the activation record's removal is exposed only by an anchor published after it. An old instance writing without a sealer after activation causes `unsealed-record` findings: activate once every writer has the sealer.
- **Outbox sealing is opt-in and partial.** Sealed rows ([spec](spec/audit-chain.md#outbox-rows)) are verified by `deliverOutboxMessage` with `seals`; an application with its own publish loop must verify itself. Deleting an unpublished row or delivery record, and restoring an identical old row after its delivery record is gone, are not detected. The producer identity, trace context, aggregate and idempotency key are not covered. Rows altered before activation are adopted as they are, and until activation (or `required: true`) an unsealed message is published. R2 for the other tables remains residual.
- **Erasure.** Erase audit records only through [data governance](guides/data-governance.md) or with the `sealAuditErasure` receipt; an UPDATE of your own breaks the chain. Details in [spec/audit-chain.md](spec/audit-chain.md).

## Approvals (0.11)

- `approval: "required"` and the apply grant cover writes made through operations. SQL an administrator runs, and a provider
  the application holds outside an operation, are not covered. The list of protected entities is per process and keyed by
  `namespace:name`.
- While a proposal is applied, only the held operation itself may write protected entities: an operation it invokes may not.
- Encrypted fields in a held input are recognised by name from the entities listed in `approval.writes`, and secrets by
  credential-like key names. An input that hides either under another name is stored in clear unless the service has
  `fieldEncryption`.
- `get` returns the held input to whoever `authorize` lets read, without field masking.
- On PostgreSQL the apply is serializable: a concurrent direct change to the target that the business write does not touch
  may be ordered after the apply instead of refusing it. On MySQL such a change waits for the apply.
- Applying over HTTP does not invalidate CRUD cache tags of the written entity; a cached route needs its own invalidation.
- Proposals need a tenant request.
- When a counted approver loses the right, the proposal cannot be applied and must be proposed again.
- Over HTTP, the held operation's `authorize` sees at propose time an enforcer built from the `approvals` module policies.

## Bulk import and export (0.11)

- Rows are written one at a time, each in its own transaction or atomic batch; there is no multi-row checkpoint transaction.
  A stopped or cancelled import keeps the rows already written.
- Exactly-once across a retry relies on the row's idempotency receipt. Do not prune receipts younger than the longest import.
  If the requester's policy or roles change between an interrupted row and its retry, the job stops with
  `BULK_ROW_STATE_UNKNOWN` instead of guessing.
- An import of a CSV file cannot set a field to null or to an empty string.
- An export is not a snapshot across pages.
- A finished export is a snapshot. A download checks that the caller may still export and list, not each row or field again, so
  rights narrowed after the export do not change the file. Shorten `lifetimeMs` or cancel the job.
- Legal holds and erasure do not reach bulk files. The `bulk.cleanup.<module>` job bounds how long they live, and only while it
  is registered and dispatched. A cleanup job that exhausts its attempts leaves its files; watch dead-lettered jobs, or set a
  bucket lifecycle rule as a backstop.
- Parsing runs in the job process, not in the worker-thread pool.
## Data governance (0.11)

- These are mechanisms, not legal compliance. Erasure does not reach: backups (except `destroy-key` values once the key is
  destroyed), logs and traces, external systems, delivered webhooks and messages, export files already downloaded, or tables
  you manage that declare no `governance`.
- Framework payloads are found by the resource they name or by holding a row id or the subject id as a JSON string. A payload
  that holds only a name or an email, or sealed (encrypted) data, is not found; sealed approval inputs are the exception,
  opened with the `fieldEncryption` you pass to the scrubber (without it, only an open one makes the erasure fail, and closed
  ones are kept). Workflow variables, inbox and delivery
  records, tag generations, files in the object store and caches beyond your `invalidate` hook are not scrubbed.
- Erasure is a sweep, not a ban. It does not stop later or concurrent writes: an import that is running or started
  afterwards, an API call or a new proposal can create rows of the subject again, including rows the running erasure has
  already passed. Stop the sources of the subject's data first, and run a new request if rows came back.
- Bulk jobs are not erased by subject. An export's job keeps its query string, which may filter by the subject, and its
  checkpoint keeps the list cursor, which holds the sort values and id of a row; `job_progress` is not scrubbed. They go with
  the job and progress prunes. An import's error report holds row numbers, codes and column names only.
- A webhook delivery being sent while it is erased still arrives. Endpoint URLs and descriptions, and service account
  names and attributes, are not scrubbed. On D1 a hold placed during an endpoint deletion can leave the deliveries in place
  after the endpoint is gone.
- A subject is named by a column of the row; a subject reached through a relation is not supported.
- Rows that only a soft delete removed are seen and hard-deleted. A row changed only by history (already deleted by the
  application) is not found.
- Any active hold of a tenant pauses every framework-table prune of that tenant (audit, outbox, idempotency, jobs, workflows,
  temporal history, sequences, approvals, webhook endpoints and deliveries, API keys); rows with no tenant (inbox, delivery and atomic records) are kept while any tenant
  has a hold.
- D1 has no interactive transaction: a hold placed while an erasure step is anonymizing or scrubbing does not wait for that
  step. Deletes are guarded in the statement on all three databases.
- `withSubjectKeys` offers only `findById`, `findMany`, `insert` and `update` for an entity with `destroy-key` fields.
- Legal holds are not checked for objects in the object store other than export files.
- **The record of an erasure keeps the subject id.** `governance_requests` and the destroyed row of `governance_subject_keys`
  name the subject (type and id): they are how the erasure is proven and how a second key is refused. Do not use an id that is
  itself personal data (an email address, a national number) as a subject id.

## Encrypted secrets file (0.12)

- **Memory is not wiped.** Master keys stay in process memory, and a text value is a JavaScript string that cannot be overwritten. Anyone who can read the process or has a master key reads every value.
- **No passphrase.** Master keys are 32 random bytes; there is no key derivation from a password.
- **Windows file modes are not checked**, and the directory of the files is not checked on any system: protect it yourself.
- **Rollback is not detected.** Replacing the file with an older complete copy is accepted. Names, versions, dates and key ids are readable without a key.
- **Single host.** The writer lock assumes a local file system. A lock left by another host, or whose process id is in use again, must be deleted by hand.
- **Durability** is tested by killing the writer at each step, not by cutting power; it relies on the file system honouring `fsync` and atomic rename.

## Secrets providers (0.10)

- **Not tested against real Vault or AWS.** Both providers are tested against local fake servers written from the public
  API documentation, and the request signing against AWS's published test vectors. No Vault server, AWS account or real
  credential was used. Read one secret of each kind in your own environment before you rely on them.
- **Read-only.** The contract resolves secrets; it cannot create, list or delete them. A per-tenant key is created by
  your provisioning step before the tenant's first write.
- **No retries.** A failed read is reported; wrap the provider with a [resilience](spec/resilience.md) policy to retry.
- **Vault:** KV version 2 only; you supply the token (no AppRole or Kubernetes login, no renewal).
- **AWS:** `GetSecretValue` only. You supply credentials or a function that returns them; instance, container and
  web-identity roles need the AWS SDK's credential chain passed in that function.
- **Memory:** `dispose` overwrites binary values. Text cannot be overwritten in JavaScript, and copies made by the
  platform (request bodies, decoded responses) are left to the garbage collector.
- **Rotation is noticed after the cache expires** (`ttlMs`, 5 minutes by default) unless you call `refresh` or
  `invalidate` in each process.

## Field encryption (0.10)

- **A database dump, not a server.** The application server and the secret store see plaintext and keys. A writer of the
  database cannot forge or move a value, but can restore an older one of the same record field, delete rows, set a value
  to NULL or copy a blind index so that a lookup matches the wrong row.
- **What stays visible:** the length of each value, which values are NULL, and for a blind-indexed field which rows of a
  tenant hold equal values.
- **Equality only.** No sorting, ranges, prefix or text search, cursor or relation on an encrypted field. Blind-index
  equality is exact, where a plain MySQL column may compare without case.
- **Numeric primary keys** are refused: the id is bound into each value before the insert.
- **Renaming** an encrypted entity, namespace or field makes stored values unreadable; copy them through the old name.
- **The re-encryption job covers entity tables.** Sealed idempotent responses and temporal states keep their key id:
  keep old key versions until those expire. The job is run by your code; there is no CLI command or scheduler for it.
- **A unique constraint** is checked at registration only where the Drizzle table declares it. One created in SQL alone on
  an encrypted column holds nothing.
- **History** is sealed only through `createEncryptedTemporalHistoryStore`, which does not bind a state to its revision
  number: a database writer can exchange two states of one resource.
- **Your own copies** (job payloads, events, custom audit records, workflow state, logs) are not encrypted for you.
- **D1:** prepared-statement batches refuse encrypted fields; use `executeSemanticAtomicBatch`.
- **MySQL:** the adapter's string comparisons convert the column, so give blind-index and id columns indexes and check the
  plan with `xonava explain`. An equality lookup through the provider may walk an index instead of seeking in it.
- **Cost:** about 150 µs of CPU per encrypted value on Node; not measured on deployed Workers. The Workers test runs
  the crypto in local `workerd`.
- Keys are destroyed only by a [data governance](guides/data-governance.md) erasure with subject keys configured; nothing else destroys them for you.

## PostgreSQL row-level security (0.10, opt-in)

- **PostgreSQL only.** MySQL and D1 refuse the option. Tested on PostgreSQL 16; other versions, connection poolers such as
  PgBouncer and hosted services were not.
- **A second line, not the authority.** It does not stop code in the application, or injected SQL inside a transaction that
  already has a context. Field permissions, owner bypass and public reads are not expressed.
- **A new or edited policy refuses the table until the SQL is applied again.**
- **One definition per database.**
- **Copies are not protected:** temporal history, audit, outbox, idempotency and job tables. Temporal reads use the history
  tables, so row security does not guard them, and they were not tested with it on.
- **Cost:** each call outside a transaction is a transaction of five round trips. Full-text and `LIKE` indexes are not used
  under row security, because their operators are not leakproof ([guide](guides/row-level-security.md#cost)).
- **Differential coverage** is seeded and random over one table shape; joins and included relations are covered by the include
  suite with allow-all policies, not by a differential with restrictive ones.

## Query monitoring (0.12)

- **Only what goes through a wrapped driver** is seen: not another pool, not a database job or trigger, and not the statements D1 runs
  through a binding you did not wrap.
- **Attribution needs the scope hook.** Without `runWithin`, and for the framework's own job claims, workflow and outbox runners,
  statements are `unattributed`. Events, workflows and schedules are not scoped by the framework.
- **Masking is strict, so some shapes lose names:** SQLite and D1 double-quoted columns outside name positions, MySQL double-quoted
  names, and any statement with a backslash before a quote (`unparsable`). Table and column names are recorded.
- **A D1 batch** has no time of its own per statement: D1's reported duration is used when it gives one, otherwise the whole batch's.
  Every statement of a failed batch counts as an error.
- **Index advice is a hint.** Plans are made without values (MySQL with a probe value), only for single-table filter and order columns
  the statement names, and need production-sized data. Statements with the PostgreSQL `?` operator, or cut at 2,000 characters, are not
  exported.
- **Not measured on deployed Workers**, and not tested behind PgBouncer or with `pg-native`, `pg-cursor` or `pg-query-stream` (their
  handlers are observed, proven only with `pg.Query` and fakes).

## Business calendar (0.13)

- The framework ships no holidays and no country rules; the application supplies them ([guide](guides/business-calendar.md)).
- Time zone rules come from the runtime's `Intl` data. A runtime with old data computes a recently changed zone with the old
  rules, and two runtimes can disagree about a future date.
- A range or search covers at most ten years, and a local time has minute precision.
- A zone is assumed to change its clock at most once in 24 hours, which holds for every zone in the time zone database.
- A loader runs on every call and its result is not cached. A change to the loaded data between two loads of one long search
  is seen by the later part only.
- The schedule exclusion provider reads the calendar in one time zone, set on the provider. Schedules in several zones that
  need their own local date need one provider each.

## Live updates (0.14)

- **Signals can be lost and repeated.** There is no replay. A client reads everything again after a `gap` and after connecting.
- **A lost permission stays in use until the next check** (at most two times `recheckMs`), unless the application calls
  `revokeLiveConnections`. The recheck sees only what `resolveContext` and `authorize` see: a session trusted until it expires is not
  noticed as ended.
- **Whoever may subscribe learns when something changed.** Equal answers hide whether a topic or record exists, but the time an
  `authorize` function takes is not hidden.
- **Limits are per process**, the one per caller included. Anonymous callers cannot connect.
- **A check that ignores its `signal` goes on running** after its time limit. Its connection is closed; its work is not stopped.
- **The PostgreSQL bus** sends every message to every process. It is not for high rates: PostgreSQL has one notification queue for the
  whole server, and commits that notify wait for each other. It does not work through a transaction pooler. Every role that can connect
  to the database can notify on the channel, and so can end connections.
- **On Cloudflare** the bytes that wait for a slow client are not known, so `maxOutboundBytes` is not enforced. The rate limit of a client
  starts again after hibernation. One object serves one scope, with a soft limit of 1,000 requests per second. The adapter is proven in
  the local runtime (workerd through Miniflare), hibernation included, and not on deployed Workers. In that runtime the client saw a
  close that comes from a revocation or an alarm about ten seconds late, also without this adapter. Nothing is sent on the connection
  in that time. Whether a deployed Worker behaves the same is not known.
- There is no adapter for MySQL as a bus, and none for a message broker.

**Live entities**

- **Only the writes in the [guide](guides/live-updates.md#which-writes-signal) signal.** Raw SQL, other systems, migrations and restores
  do not, and a job or workflow only with `liveChangeEffect`.
- **A subscriber of a list learns that something in the entity changed in their scope**, also in rows they cannot read.
- **A signal reaches the scope of the writer only.** Readers of the same rows in another scope, for example of an entity shared by all
  tenants, are not told.
- **A list that includes another entity does not signal when that entity changes.** The client names it with `also`.
- **A change of more than 100 records signals only the list.** Who watches one record is not told.
- **Signals a crash can lose.** A process that stops between the commit and the signal: a retry with the same idempotency key signals
  again, and without a retry the background completion of receipts invalidates the cache and does not signal. A bulk import that stops
  inside a batch loses the signal of the rows of that batch.
- **A read replica that is behind** can answer the read after a signal with the old row.
- **The record check reads the record** for every record subscription at every recheck. It has no rate limit and writes no read audit.
- **The client cannot tell a refused connection from a network failure** in a browser, and goes on trying at its longest wait. Call
  `close()` when the user signs out.
- Calling `service.apply` of an approval directly does not signal. The HTTP handler with `liveEntities` does.

**Custom endpoints**

- **A declared read has no public form.** `createReadHandler` refuses anonymous callers, and a public contract is refused at
  startup. Use an entity with `publicRead`, or a route of your own.
- **A flag closes routes, not records.** An include, a custom read, a live topic and a bulk route of the same entity stay open unless
  they declare their own flag.
- **A failed request keeps its quota unit.** A mutation that fails after it was counted is not given back; a retry with the same key
  costs nothing more. Without a key every try counts. Bulk routes do not count the quota or the rate limit of their entity.
- **Quota records must live as long as idempotency receipts.** If they are pruned earlier, an old retry is counted again.
- **`createApplication` takes one entity for each `moduleKey`,** as the API document does.
- **A mutation answers with JSON or nothing,** and cannot send response headers of its own.
- **A declared read answers with JSON.** Text, binary and streamed answers need a route of your own.
- **A write to an entity that `cache.reads` does not name leaves the cached answer in place** until its `ttlMs`. The framework cannot see
  what `load` reads. The same holds for `changes`, raw SQL and other systems.
- **Cached answers are kept per caller** unless the declaration sets `shareAcrossCallers`. The framework cannot check that a shared
  `load` ignores who asks.
- **`returns` applies the field rules of one entity.** Values of a second entity in the same answer are limited by the output contract
  only.
- **The records of a returned entity must be whole rows.** A narrower projection is refused, because the rules could not be decided.
