---
"@xonava/core": minor
"@xonava/adapters": minor
---

Remove the deprecated APIs that 0.4.x kept for one minor version.

- `NewOutboxRecord` (`@xonava/core/events`) is removed: use `ClassifiedNewOutboxRecord`, or `NewDurableOutboxRecord` (provenance required) or `NewInternalOutboxRecord` (`kind: "internal"`).
- `defineInfrastructureRawDataAccess` (`@xonava/core/operation`) is removed: use `issueRawDataAccessGrant` and `openRawDataAccess`.
- `assertMySqlUtcSession` (`@xonava/adapters/drizzle-mysql`) is removed: no replacement is needed, because the framework no longer depends on the MySQL session time zone; only your own SQL that compares `TIMESTAMP` columns with session-zone literals still needs a UTC session.
- `jobFences` and `xonavaJobFences` (`@xonava/adapters/drizzle-d1/schema`) are removed: use `jobProgress` and `xonavaJobProgress` (`job_progress`); the fixture table `framework_j1_jobs` is no longer declared by the schema.
