# Query

## Scope and data model

A query plan declares filters, ordering, projection, pagination, budget, consistency, and optional search. Inputs MUST be validated against allowed fields/operators and complexity limits. Providers MUST NOT accept raw provider expressions as trusted query semantics.

Filters are typed predicate trees with bounded depth/nodes/operators. Sort entries identify allowed fields and direction. Projection is a requested field set intersected with authorized visibility. Budget bounds result count and semantic complexity; exceeding an output-row budget MUST fail explicitly and MUST NOT silently truncate an otherwise complete result. Search is OPTIONAL and MUST declare provider behavior/ranking guarantees. Search results MUST be validated for result count, consistency, identifiers, finite scores, totals, and authorized returned fields before reaching application code.

## Ordering and pagination

Ordering used for pagination MUST be deterministic and include a stable tie-breaker. A cursor MUST be bound to the relevant plan/scope and integrity protected where required; invalid, tampered, or mismatched cursors MUST be rejected. Projection MUST not disclose unauthorized fields. Offset pagination MAY be supported only when declared; cursor/keyset semantics remain distinct.

Forward/backward traversal MUST define comparison direction while returning results in the requested stable order. Cursor expiry, key rotation, version, and binding checks occur before position use. See [cursor](query/cursor.md).

Cursor (keyset) pagination sort keys MUST order values exactly as predicates compare them ([predicates](persistence/predicates.md#comparison)): text by Unicode code point, never by a column's locale, case-insensitive, or PAD SPACE collation; temporal values in their native order, which their predicates also use; engine-native enums by label code point, like predicates. Keyset cursor boundaries are predicates, so any other order makes pages skip or repeat rows. Explicit NULL placement belongs to the order: traversing backward reverses it together with the direction (`asc` NULLS FIRST read backward is `desc` NULLS LAST). Offset pages only need a deterministic order and MAY sort natively, so indexes stay usable. A cursor text sort under the code-point collation cannot use an index built under a different collation; schemas that need index-backed cursor text sorts declare a binary code-point collation on those columns (PostgreSQL `"C"`; MySQL `utf8mb4_0900_bin`, verified and enabled with the adapter's binary-collation option; SQLite's default `BINARY`).

Row counts. The total number of matching rows (`ListResult.rowCount`, `OffsetPageInfo.rowCount`) is opt-in and offset-only: a request sets `includeTotal: true` on offset pagination. Without it the repository MUST NOT run a COUNT query and `rowCount` is absent. A total counts the rows matching the caller's filter and the repository's tenant/authorization scope only, never a cursor position. Cursor pages never carry a total; they report `pageInfo.hasNextPage` and `pageInfo.hasPreviousPage`. A repository MAY offer `countUpTo(filter, limit)`, a bounded count that reads at most `limit` rows (`SELECT 1 ... LIMIT limit`) under the same scope as `findMany`; the HTTP list handler uses it to enforce `queryLimits.maxCount` before it runs the page query. The HTTP list response keeps `rowCount` for offset pages and omits it for cursor pages.

## Read consistency classes

A read declares the guarantee it needs. Core proves it before the read runs and refuses otherwise: a read never degrades to a weaker class, and an unprovable class is never served "best effort".

| Class | Declaration | What a source must prove | Served by |
|---|---|---|---|
| `strong` | `"strong"` | The latest committed data of the primary. | A primary that lists `strong`. |
| `session` | `"session"` | As `strong`: the framework carries no session token, so only a primary proves it. | A primary that lists `session`. |
| `transaction` | `"transaction"` | Read-your-writes: the read runs inside the current operation transaction. | The source that holds the transaction, and only inside one. |
| `bounded-stale` | `{ class: "bounded-stale", maxLagMs, fallbackToPrimary? }` | The source trails the primary by at most `maxLagMs`. | A replica whose lag port reports it within the bound, else the primary only if `fallbackToPrimary` is `true`. |
| `eventual` | `"eventual"` | Nothing about freshness. | A replica that lists `eventual`, else a primary that lists it. |

**Declarations.** The bare string `"bounded-stale"` is not a declaration: a bound is required. `maxLagMs` is a non-negative safe integer of at most seven days. The object admits exactly `class`, `maxLagMs` and `fallbackToPrimary`; an unknown key, a non-boolean fallback, an array, a class instance and an inherited bound are all refused, with the same error as an unknown class. `normalizeReadConsistency` validates a declaration that arrived through a cast or JSON, and `validateQueryPlan` applies it to `QueryPlan.consistency`. Declaring a class is additive: the default is the previous behavior (a repository proves `strong` only), and an existing read model definition loads unchanged. A read model that sets `read` has it proven against its declared sources at definition time.

**Capabilities.** A datasource lists exactly the classes it proves (`DatasourceCapabilities.readConsistency`); no class implies another, and a source is never assumed to prove one it does not list. Its `topology` is `primary` or `replica` (default: `primary` when writable). A replica MUST NOT list `strong`, `session` or `transaction`, and MUST NOT be writable. A replica that lists `bounded-stale` MUST provide a lag port. A primary lists `transaction` only with local transactions. Violations are configuration errors raised when the source is registered.

**Lag.** A replica reports its lag through `SourceLagPort.readLag(io?)`, a reading of `{ kind: "lag", lagMs, observedAtMs }` or `{ kind: "unknown" }`. A primary needs no port: its lag is zero by definition. Core adds the age of the reading to its lag (`lagMs + now - observedAtMs`), so a stale measurement cannot prove a tight bound; the bound holds at equality. A reading that is not a finite non-negative number, is stamped in the future, is missing, or whose port throws, is `unknown`, and unknown lag proves nothing. A cancellation or expired deadline of the read is not unknown lag: it propagates as itself. The port takes `io` like every other port and fails before the I/O when it is aborted or expired.

**Selection.** `selectReadSource` chooses the source from the configured candidates: replicas first, in declared order, for `eventual` and `bounded-stale`; primaries for `strong` and `session`. For `bounded-stale`, when no replica proves the bound the read is refused (`lag-exceeded`, or `lag-unknown` when no replica reported), unless the declaration says `fallbackToPrimary: true`, in which case a primary that lists `bounded-stale` serves it and the selection says `fellBackToPrimary`. A deployment with no replica at all is served by its primary and that is not a fallback.

**Transactions.** `transaction` outside an operation transaction is refused (`no-transaction`). Inside one, every declared class is promoted to `transaction`: only the source that holds the transaction can show the operation its own writes, so a weaker class never reads a replica there, whether or not the transaction has written yet. Candidates are restricted to the transaction's source, which MUST be a primary that lists `transaction`; otherwise the read is refused (`transaction-source-unavailable`). A repository bound to a transaction serves every class from the transaction's connection; a replica repository refuses every class inside a transaction. An adapter without interactive transactions (D1) never proves `transaction`.

**Refusal.** Every refusal is `ReadConsistencyUnprovableError`, a `ConfigurationError` (code `CONFIGURATION_ERROR`) carrying `requested` and a `reason`: `no-transaction`, `transaction-source-unavailable`, `source-not-proven`, `no-source`, `lag-unknown`, `lag-exceeded`. Its message begins `read consistency <class> is not proven for the selected datasource topology`.

**Unforgeable selection.** A selection is a frozen record registered with core when `selectReadSource` returns it. A router resolves a provider from a selection only after checking that registration: an object literal, a spread copy, a JSON round trip, a structured clone, a prototype-derived object and a cast are all refused. A replica selection carries `expiresAtMs` (the instant its bound may stop holding) and is refused after it. The router's plain `resolve` refuses `transaction` and `bounded-stale`: they have no proof without a transaction or a lag reading, so they resolve only through `resolveRead`.

**Repositories.** A repository proves what its provider's `readSource` says (`primaryReadSource()`, `replicaReadSource(lag)`, or the default, which proves `strong` only) and refuses the rest before it touches the database. `fallbackToPrimary` has no effect on a repository: it is bound to one source. The HTTP list route keeps its three query values (`strong`, `session`, `eventual`); `bounded-stale` and `transaction` are declared by code that calls the repository, not by an HTTP caller.

Traceability: `packages/core/src/query/readConsistency.ts`, `packages/core/src/persistence/readSource.ts`, `packages/adapters/src/server/persistenceRouter.ts`, the `drizzle-pg`, `drizzle-mysql` and `drizzle-d1` read-source modules, and `packages/testing/src/contracts/read-consistency.ts`.

## Errors and conformance

Unknown/forbidden fields, operators, sort/projection entries, over-budget plans, invalid consistency, and malformed cursors are validation or authorization failures as appropriate. Unsupported search/consistency is capability failure, and an unprovable read consistency class is a `ReadConsistencyUnprovableError` ([read consistency classes](#read-consistency-classes)). Conformance covers normalization, budgets, hostile predicates, field disclosure, stable ties, page gaps/duplicates, both directions, tampering, expiry, and provider equivalence.

Traceability: `packages/core/src/query`; shared/provider pagination and cursor tests.
