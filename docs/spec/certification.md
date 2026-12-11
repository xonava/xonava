# Certified capabilities

## Scope and requirements

An operation that relies on a guarantee (a transaction, an outbox, tenant predicates, an idempotency receipt, an atomic audit
record) MUST NOT start on a datasource whose adapter has no verified, proven certification of that guarantee. Providers MUST NOT be
trusted for their own claims: a provider's `execution` status is a declaration only (the `evidence` string and `requireProvenPersistenceCapability` were removed in 0.5.0), and proof is a verified certificate set.

## Certificate set

Proof is one JSON document per adapter build:

```json
{
  "schema": "framework.guarantee-certificate-set",
  "schemaVersion": 1,
  "adapter": { "packageName": "...", "packageVersion": "...", "adapterBuildId": "..." },
  "frameworkVersion": "...",
  "frameworkSourceRevision": "...",
  "certifications": [ /* GuaranteeCertificationV1, one per guarantee */ ]
}
```

Every certification's `adapter` MUST equal the set's adapter, and a proven certification's evidence MUST bind to the set's
`frameworkVersion` and `frameworkSourceRevision`, not to the application's source revision. A guarantee MUST appear at most once.
Only `proven` satisfies a requirement; `experimental`, `unsupported` and a missing guarantee never do.

## Trust root

The deployer pins `canonicalSha256Hex(set)` (RFC 8785 canonical JSON, SHA-256). `verifyCertificateSet(set, { pinnedSha256, expectedAdapter, frameworkVersion })`
recomputes it (no Node-only API, so it runs on Cloudflare Workers) and MUST NOT trust a digest stored inside the document. It
returns a deep-frozen set branded as verified; a copy, a JSON round trip or a cast is not one. Failures are `ConfigurationError`s that
name the adapter package and the failed check (for example `certificate digest mismatch`) and never document values.

## Requirement derivation

`assertCertifiedOperations({ plan, operations, certificateSets })` compiles the invariant manifest and derives the required
guarantees per operation (`GUARANTEE_DERIVATION_RULES`):

| Manifest fact | Required guarantee | Proven on |
| --- | --- | --- |
| atomicity `required` (a retry policy or an execution mode only validate with it) | `transaction.interactive` (either transaction guarantee when an `atomicBatch` fallback is declared) | operation datasource |
| atomicity `savepoints: true` | `transaction.savepoint` | operation datasource |
| atomicity `atomic-batch` | `transaction.atomicBatch` | operation datasource |
| audit with `auditGuarantee: "atomic"` | `audit.atomic` | operation datasource |
| audit with `auditGuarantee: "durable"` | `audit.durableEventual` | operation datasource |
| `outbox.required` | `outbox.atomic` | operation datasource |
| route idempotency applicable and `required` | `idempotency.atomicCommitReceipt` | operation datasource |
| tenant-scoped route (fixed tenant scope or a resolver allowing tenant targets), or an operation no route binds, and a `write` resource | `persistence.conditionalAuthorizedMutation` | the resource's datasource (`source`, else the operation's) |
| tenant-scoped route, an operation no route binds, or any route with an authorization policy key, and a `read` or `write` resource | `predicate.pushdownEquivalence` | the resource's datasource (`source`, else the operation's) |
| `write` resource of kind `entity` whose runtime entity descriptor has a `versionField` | `persistence.conditionalVersionedMutation` | the resource's datasource (`source`, else the operation's) |

An operation no route binds (called from a job, workflow or consumer) has no scope known at compile time, so any `write` resource on it requires `persistence.conditionalAuthorizedMutation` (fail closed); read-only unbound operations require nothing for it.

`predicate.pushdownEquivalence` states that the adapter's predicate compiler returns exactly the rows the in-memory evaluator accepts (NaN ordering, bigint, decimal and instant precision, collation, NULL and Kleene logic), proven against a real database. A mandatory tenant scope or authorization predicate is pushed down for every read and write, and `countUpTo` and cursor pages cannot be rechecked in memory, so any datasource-bound entry reached under a policy key or a tenant scope requires it (fail closed). Every built-in adapter proves it against its real database (the last row of the table below), and it is in `V1_REQUIRED_GUARANTEES` for `postgresql`, `mysql` and `d1`: the certificate emitter refuses a set without a proven record for it, and `assertCertifiedOperations` refuses an operation with data access on an adapter whose verified set lacks it. A custom adapter must prove it (or declare it `unsupported`, which refuses those operations) the same way. Where an adapter cannot answer a predicate exactly it does not approximate: its compiler refuses the operator and value kind with a `ConfigurationError` at compile time, and never filters in memory (see [predicates](persistence/predicates.md#per-dialect-behaviour-the-differential-proves)).

`assertCertifiedOperations` takes the runtime `entities` (the entity descriptors the repositories are built from). An `entity` write
resource is matched to a descriptor by `resource.key === descriptor.name`; a write resource that names no descriptor, or two
descriptors with one name, is a configuration error (fail closed). `audit.durableEventual` is required for durable audit so that a
durable-audit operation also cannot start on an uncertified adapter.

Each guarantee MUST be proven by a verified set of the adapter bound to the datasource named in the last column (the plan datasource's
`adapter`, and `adapterBuildId` when it declares one); every datasource an operation touches through a requirement must prove it. An operation with requirements and no `dataAccess` datasource, or one naming a
datasource outside the plan, is refused. The error lists `operationKey: missing proven <guarantee> on <adapter package>`.

## Production readiness

A plan compiled with `production: true` carries the readiness requirement `framework-certified-operations`. Only a passed
`createCertifiedOperationsStartupCheck(...)` passed to `readyAfterStartupChecks` satisfies it; it cannot be claimed through
`satisfiedReadiness` or declared by a definition. The runtime stays SEALED until the check passes.

Traceability: `packages/core/src/bootstrap/certifiedCapabilities.ts`, `@xonava/core/bootstrap`.

## Compile-time requirements

`compileFramework({ certificateSets })` takes verified sets (brand-checked; each set's framework version MUST equal `frameworkVersion`)
and they satisfy `definition.requiredGuarantees`: a definition with a `datasourceKey` needs a proven certification from the set of that
datasource's adapter (and build, when the datasource names one); a definition without a datasource is satisfied when any set proves
the guarantee. The options `certifications` and `evidenceArtifactDigests` were removed in 0.5.0: they bound evidence to the
application source revision, which a shipped certificate cannot match.

## Built-in certificates

The built-in adapters ship their certificate sets in the package, one per adapter build:

| Adapter | Datasource `adapter` (package name) | Certificate set | Build id and package name |
| --- | --- | --- | --- |
| PostgreSQL | `@xonava/adapters/drizzle-pg` | `@xonava/adapters/pg-certificate` | `@xonava/adapters/drizzle-pg-build` |
| MySQL | `@xonava/adapters/drizzle-mysql` | `@xonava/adapters/mysql-certificate` | `@xonava/adapters/drizzle-mysql-build` |
| D1 | `@xonava/adapters/drizzle-d1` | `@xonava/adapters/d1-certificate` | `@xonava/adapters/drizzle-d1-build` |

The certificate's `adapter.packageName` is the string a datasource names as `adapter`, and its `adapterBuildId` is the id
the datasource pins as `adapterBuildId`. The `*-build` module exports `ADAPTER_PACKAGE_NAME`, `ADAPTER_PACKAGE_VERSION` and
`ADAPTER_BUILD_ID` for the installed build.

**Build id.** `adapterBuildId` is a SHA-256 over the adapter's files in `dist/`: the relative-import closure of its entry
modules (`drizzle-<dialect>/index` and `drizzle-<dialect>/schema/index`), each module's `.js` and `.d.ts`, plus every file
under the adapter's shipped `migrations/<dialect>/`. The digest is over sorted POSIX paths and bytes, prefixed with the
domain string and the package name. The generated `buildId.js` and the certificate files are excluded. It is computed by
`scripts/certification/adapterBuild.mjs` after the build and is deterministic across machines that build the same sources.
It does not cover `@xonava/core`: the set's `frameworkVersion` and `frameworkSourceRevision` bind that.

**Pin.** The release check prints one pin per set and writes it to `.release-check/<run ID>/certificate-digests.json`
(`sets.<adapter>.pinnedSha256`, and the build id and certificate path beside it). The pin is `canonicalSha256Hex(set)`, the
value `verifyCertificateSet` recomputes. Copy it from the release notes or that file into your deployment configuration.

**Emission.** `scripts/certification/emitCertificateSets.mjs` (run by `scripts/verification/runReleaseCheck.mjs` after the
release summary) builds each set from the release summary and each adapter's proven guarantee evidence. It re-hashes the
evidence against the summary, requires a proven record for every guarantee `V1_REQUIRED_GUARANTEES` names for the engine,
requires the evidence to state its environment, and refuses the whole run on any gap, stale build or dirty checkout. Each set
is checked with `verifyCertificateSet` before it is written. Evidence paths in a certification are relative to the run
directory (`artifacts/framework-conformance/<run ID>/`).

**Observed, not declared.** A certification states four kinds of fact, and only one is declared by hand.

| Fact | Where it comes from |
| --- | --- |
| Engine and version (`evidence.environment`) | The suite asks the database (`SHOW server_version`, `VERSION()`, the Miniflare version for D1). |
| Migration `state`, `schemaVersion` and `migrationIds` | The suite applies the shipped migration files to a fresh database, then reads the ids from the framework's own bookkeeping table (`xonava_schema_version`) and runs the adapter's own schema check (`assert<Dialect>FrameworkSchemaVersion`) against it. The ids go into the evidence as `migration`. The emitter takes the certification's `migration` from the evidence and refuses to emit when the observed ids are not exactly the files under `migrations/<dialect>/` of the build being certified (missing, extra or reordered). |
| Adapter build | The suite runs the built adapter in `dist/` (`vitest.conformance.config.ts` resolves the adapter entry points there), and records the package name and build id that `dist/<adapter>/buildId.js` reports as `adapterBuild`. The emitter refuses evidence whose build is not the one it recomputes from `dist/`. |
| `topology` and `failureBehavior` | **Declared** in `scripts/certification/adapterProfiles.mjs`, reviewed with the adapter. No test observes them; the certificate says so by stating them as one primary, single instance, fail closed. |

**What the evidence exercises.** The conformance suites (`packages/testing/conformance/guarantees/`) write only through the
adapter's public API (`@xonava/adapters/drizzle-<dialect>`, built) against a database migrated with the shipped migrations.
The raw SQL they contain is read-only observation over an independent connection, plus one statement that stands in for
another writer touching a row behind the adapter. Each guarantee cites only the tests that exercise it. Every scenario is
adversarial: a stale version, a write outside the authorized tenant or predicate, a failure after every participant has
written, a duplicate reservation race.

| Guarantee | Adapter API the suite calls | Adversarial case that must hold |
| --- | --- | --- |
| `transaction.interactive` (PostgreSQL, MySQL) | `createDrizzle[MySql]PersistenceProvider(...).runInTransaction`, with the repository, audit sink, outbox sink, idempotency store and generation mechanism joined to it | Every participant (record, audit, outbox, receipt, cache generation) is rolled back when a later participant fails with a real unique violation and when the work throws after all of them wrote; no uncommitted write is visible from another connection until commit. |
| `transaction.savepoint` (PostgreSQL, MySQL) | `createDrizzle[MySql]PersistenceProvider(...).runInTransaction` scoped provider, `runInSavepoint` | A failed savepoint drops only its own writes while the transaction keeps its earlier and later ones, a released savepoint joins the transaction and rolls back with it, nested levels roll back independently, and the root provider offers no savepoint. |
| `transaction.atomicBatch` (D1) | `createDrizzlePersistenceProvider(...).executeAtomicBatch` with command, audit, outbox, idempotency and cache-generation items | The batch leaves nothing behind whether the failing item is first (stale version) or last (unique violation). |
| `persistence.conditionalVersionedMutation` | `provider.repository(entity).update` and `.delete` with `optimisticConcurrency.expectedVersion`; in a batch, an update command with `expectedVersion` | A stale `expectedVersion` is refused with `OPTIMISTIC_CONCURRENCY_FAILED` (or, in a D1 batch, the conflict the row-count assertion raises) and nothing is written; of eight concurrent writers holding one version exactly one wins and the version rises by one; a stale update also aborts its audit, outbox and receipt. |
| `persistence.conditionalAuthorizedMutation` | `createTenantScopedPersistenceProvider(provider, tenantId).repository(entity)` (`update`, `updateOneWhere` with an authorization predicate); in a batch, the tenant-scoped command encoder | A write aimed at another tenant's row is refused and writes nothing (nor its audit, outbox or receipt); another tenant's identical row is untouched; an authorization fact changed after the authorizing read, without touching the version, refuses the write because the predicate is in the write statement. |
| `idempotency.atomicCommitReceipt` | `create*IdempotencyStore`: `acquire`, `markCommittedInTransaction(item, provider)` (D1: `createCommitBatchItem` as a batch item), `complete` | Eight concurrent acquires of one key reserve it once; two units racing on one reservation commit one receipt and the loser's mutation, audit and outbox roll back; a second commit against a committed receipt is refused without applying its mutation; the same key replays the completed result and a different fingerprint conflicts. |
| `audit.atomic` | `createDrizzle[MySql]AuditSinkFactory(table).create(provider).write` (D1: audit batch item) | The audit row commits with the business write and is absent when the business write loses or a later participant fails. |
| `outbox.atomic` | `createDrizzle[MySql]OutboxSinkFactory(table, map).create(provider).append` (D1: outbox batch item) | The event commits with the business write and is absent otherwise; one event per idempotency key (a replay is a no-op); the same key for a different event is refused and rolls back its audit row. |
| `predicate.pushdownEquivalence` | `provider.repository(entity)` over a business table on the migrated database: `insert` loads the dataset (text with Unicode, case and trailing spaces, nullable text, integer, bigint where the dialect has one, decimal, double with NaN and the infinities where storable, boolean, millisecond DATETIME/TIMESTAMP instants) and reads each row back; then `findMany` (without a projection, and with one that omits the predicate fields, paged), `findOneWhere` and `countUpTo` | For every applicable `predicate-semantics` vector (on each column kind that can hold its record value), the seeded generated corpus of 1500 predicates and hand-written adversarial predicates (NaN ordering, a decimal wider than a double holds exactly (refused), integer and bigint bounds including fractions and values past the type's range, decimals against doubles, sub-millisecond and offset instants, the limits of each temporal type, LIKE metacharacters, NUL), each call returns exactly the ids the core oracle `evaluatePredicate` admits over the stored rows. A predicate the compiler refuses must raise a `ConfigurationError` the dialect declares (never an empty or full result), and what a dialect cannot store (NaN on MySQL, integers past 2^53 through D1) is a declared rule that must hold in both directions, so a silently mis-stored value fails the suite. |
| `cacheGeneration.atomic` | PostgreSQL: `createDbTagGenerationStore` on the transaction's session, and the receipt's invalidation obligation settled by `claimPendingInvalidations` / `ackClaimedInvalidation`. MySQL: `MySqlTagGenerationStore.joinTransaction` on the transaction's session (the same two routes as PostgreSQL). D1: the cache-generation batch item. | The generation advances once per committed mutation and never for a rolled-back one; concurrent mutations invalidating one tag lose no advance; the obligation commits with the mutation and exactly one of two finalizers advances the generation. |

Only the business tables are created by the suites: they belong to the application. The audit, outbox, idempotency and
tag-generation tables (and on D1 the assertion table with its ownership-fence trigger) are the shipped ones on every database,
created by the shipped migrations and mapped with the adapter's own `@xonava/adapters/drizzle-<pg|mysql|d1>/schema`
definitions; the suites create none of them by hand. The suites also run the temporal history and sequence stores of each adapter on those same shipped tables and record three
`checks` (not guarantee ids): `temporal.atomicAppend` (racing creates commit exactly one revision; appends the lifecycle or the
clock refuse leave no revision and do not move the head), `temporal.monotonicRevision` (concurrent appends are numbered without
gaps or repeats) `sequence.atomicGapless` (concurrent allocations are unique and gapless per scope, name and period) and `batch.semanticAtomic` (a semantic atomic batch of every command kind commits as one unit, a conditional write that matches no row rolls every participant back wherever it sits, a lost idempotency reservation fails the unit, and a tenant-scoped provider cannot write another tenant's data). The
release check requires all four in every adapter's evidence. The suites no longer emit the delivery, job, schedule and workflow
`checks` or MySQL's `lease.fenced`, which only exercised hand-written SQL; those stores have their own differential suites against
the same engines, but they are not certification evidence.

**Limits of the built-in proof.** The evidence exercises the adapter's public API on one engine instance. It is not evidence
of production topology (see [known limitations](../KNOWN-LIMITATIONS.md#certification-scope)), of the tables a deployment
defines itself diverging from the documented shapes, or, for D1, of a deployed database: D1 runs on the local Miniflare emulator.

Startup example (PostgreSQL; the pin comes from the release's `certificate-digests.json`):

```ts
import { assertCertifiedOperations, createCertifiedOperationsStartupCheck, verifyCertificateSet } from "@xonava/core/bootstrap"
import { ADAPTER_BUILD_ID, ADAPTER_PACKAGE_NAME } from "@xonava/adapters/drizzle-pg-build"
import pgCertificate from "@xonava/adapters/pg-certificate" with { type: "json" }

const pg = verifyCertificateSet(pgCertificate, {
  pinnedSha256: env.PG_CERTIFICATE_SHA256,
  expectedAdapter: { packageName: ADAPTER_PACKAGE_NAME, adapterBuildId: ADAPTER_BUILD_ID },
  frameworkVersion: FRAMEWORK_VERSION,
})
```

The datasource binds the same identity: `registry.register({ kind: "datasource", key: "primary", adapter: ADAPTER_PACKAGE_NAME, adapterBuildId: ADAPTER_BUILD_ID, capabilities: [...] })`.
