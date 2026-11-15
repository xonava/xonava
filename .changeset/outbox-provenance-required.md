---
"@xonava/core": patch
"@xonava/adapters": patch
---

Durable outbox provenance at construction (0.4.3). `@xonava/core/events` gains `NewDurableOutboxRecord` (requires `DurableAuthorityProvenanceV1`) and `NewInternalOutboxRecord` (`kind: "internal"`, no provenance, consumed only by framework-internal drains such as the transactional audit write, and never rebuilt into an event envelope). `createDurableOutboxRecord`, `createInternalOutboxRecord`, `assertOutboxRecordClassified` and `isInternalOutboxRecord` build and check them. `addOutboxRecord`, `addDurableEffect` and `normalizeOutboxRecord` now classify every record: one with neither valid provenance nor `kind: "internal"` throws `ConfigurationError` at registration instead of failing later at publication, and the Drizzle sinks refuse it too. `createEnvelopeFromOutboxRecord` also refuses internal records. `OutboxRecord` is now the union `DurableOutboxRecord | InternalOutboxRecord`. `NewOutboxRecord` is deprecated and removed in 0.5.0; it is now an alias for the classified union, so a record that omitted provenance must be marked `kind: "internal"` or given provenance. No schema change: internal rows store a null `provenance`.
