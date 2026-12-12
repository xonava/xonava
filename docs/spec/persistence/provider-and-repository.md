# Provider and repository

## Scope and data model

A provider exposes repository construction and execution facilities plus an immutable capability declaration. A repository binds one compiled entity, datasource, trusted scope, and provider. Entity identity, version, scope columns, readable/writable fields, predicates, ordering, and limits derive from the compiled plan.

## Read requirements

Single lookup MUST return one authorized scoped row or explicit absence. It MUST NOT distinguish nonexistent from existing-but-forbidden rows to an unauthorized caller. List/query MUST enforce budget, projection, deterministic ordering, and bounds. Returned fields MUST obey field visibility after row authorization.

## Mutation requirements

Create MUST enforce scope-derived fields and reject caller attempts to override trusted scope. Update/delete MUST condition on identity, mandatory scope, authorization predicates, lifecycle rules, and expected version where versioned. A zero-row conditional result maps to absence or conflict only according to a non-leaking, authorized decision process. Successful versioned mutation advances version exactly once.

## Capabilities and lifecycle

A provider that applies durable codecs on write and read declares `capabilities.durableCodecs`; an entity with codec fields on a provider that does not MUST be refused with a `ConfigurationError` before any I/O, never persisted unencoded. See [durable codecs in persistence](../serialization-and-formats.md#durable-codecs-in-persistence).

Construction MUST validate required provider features before handling traffic. Optional operations MUST be absent or return capability failure; they MUST NOT silently use weaker behavior. Resources acquired for transactions/streams MUST be released on success, error, cancellation, and timeout.

## Deadlines and cancellation

Every repository method takes an optional trailing `io` (`{ signal, deadline }`) and `TransactionOptions.io` carries the same for `runInTransaction`. An expired deadline or aborted signal MUST fail the call before the I/O starts; core guarantees that for every call made through an operation, whatever the adapter does with `io`. An adapter MAY forward `io.signal`; one that cannot cancel in flight checks the deadline before the I/O only. See [operations](../operations.md#deadlines-and-cancellation-on-every-port-normative).

## Conformance

Test creation, authorized/forbidden reads, projection, scope injection, conditional mutation, stale versions, lifecycle transitions, affected-row normalization, and resource cleanup against a real provider.
