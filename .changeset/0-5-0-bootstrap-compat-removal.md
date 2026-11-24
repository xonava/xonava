---
"@xonava/core": minor
"@xonava/adapters": minor
---

Remove the bootstrap and persistence compatibility paths that 0.4.x deprecated.

- `CapabilityClaim.evidence` and `requireProvenPersistenceCapability` (`@xonava/core/persistence`) are removed, and the shipped PostgreSQL, MySQL and D1 providers no longer declare evidence strings. A provider's `execution` status is its declaration only; to prove a guarantee, verify a certificate set with `verifyCertificateSet` and gate on `assertCertifiedOperations` (`@xonava/core/bootstrap`), or compare `status === "proven"` yourself when you only need the declaration.
- The bare `FRAMEWORK_SCHEMA_VERSION_CHECK_KEY` no longer satisfies the per-datasource readiness requirement of a plan with one datasource. The constant stays exported as the prefix of the per-datasource keys. Create the adapter check or schema guard with `datasourceKey` (`createPgFrameworkSchemaCheck(pool, { datasourceKey })`, key `frameworkSchemaCheckKey(datasourceKey)`).
- The PostgreSQL and D1 schedule stores require `quarantinedAt` and `quarantineReason` in the schedule column map (a type error, and a `ConfigurationError` at construction), and a row with an unreadable scope is always quarantined instead of failing the claim. Map both columns (the Drizzle schema exports already do) and apply migration `0011` first.
- `compileFramework` no longer accepts `certifications` or `evidenceArtifactDigests`. Pass `certificateSets` built with `verifyCertificateSet`; their evidence binds to the framework revision, not your application `sourceRevision`.
