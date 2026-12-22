---
"@xonava/core": minor
"@xonava/adapters": minor
---

CLI tooling (0.10, workstream 4): `explain`, richer `doctor`, three more prunes and the OpenAPI breaking-change check. Everything is opt-in; existing commands, exit codes and output are unchanged.

- `xonava explain` plans the statements a project declares (`project.queries`, with `project.inspector` from `createPgInspector`, `createMySqlInspector` or `createD1Inspector`) and flags full scans with the `CREATE INDEX` that would fix each one. It only reads: one plain `SELECT` or `WITH ... SELECT` is accepted, the plan is asked for without running it (never `EXPLAIN ANALYZE`), PostgreSQL and MySQL plan inside a read-only transaction, and the report holds no parameter value, row or driver message. A scan of a table under `--min-rows` (1000) rows is reported as not meaningful. Exit 9 means a full scan of a large table. The scale suite and `explain` now read plans through one shared owner (`readPgPlan`, `readMySqlPlan`, `readSqlitePlan`, `fullScansOf`).
- `xonava doctor` also reports missing framework indexes, missing indexes for declared cursor sorts and search fields (`project.cursorEntities`, `project.searches`), and risky database settings, each with a Fix. Without `project.inspector` those checks report `skip`.
- `xonava workflows prune-instances`, `temporal prune` and `sequence prune <name> --keep-periods <n>` run through the same authorization, per-batch audit record and `--yes` as the other prunes, New config groups `temporal` and `sequence`, and `workflows.instanceRetention`. They are refused on D1 (no atomic-batch planner), before any row is touched.
- `xonava openapi diff <base> <next>` compares two OpenAPI JSON documents with `diffOpenApiDocuments` and exits 9 on a breaking change, so a CI job can gate on it. New exit code 9 (findings).
- Every prune command, old and new, accepts `--dry-run` and reports how many rows the real run would delete (capped at 10,000), counted by the store's own selection through the new optional `countPrunable` port methods (and on D1 the job and outbox batch planners). Nothing is deleted or audited. The outbox table prune refuses a dry run.
- `doctor` looks each index up in the schema of its table (`project.frameworkSchema` for the framework's), so tables outside the search path are not reported as unindexed.
