---
"@xonava/core": minor
---

New `compileInvariantManifest` in `@xonava/core/operation` compiles a versioned, deep-frozen, machine-readable manifest of the guarantees each route and unbound operation relies on: authorization policy and port, tenant scope, transaction atomicity and retry, optimistic concurrency, idempotency, audit, declared effects and required capabilities. It reads the validated operation definitions and the compiled framework plan, so it describes what enforcement uses. `serializeInvariantManifest` gives byte-identical canonical JSON for snapshots and diffs, and `assertInvariantManifest` opt-in checks an actual manifest against a stored one, failing with a detail-free error that lists the differing entries and fields. Compilation fails closed when a route, operation or runner has no counterpart.
