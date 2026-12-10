---
"@xonava/core": patch
"@xonava/adapters": patch
"@xonava/testing": patch
---

Operator prune is one transaction per batch. `jobs.prune`, `jobs.prune-progress`, `workflows.prune-signals`, `outbox.prune` and `outbox.prune-table` now run each batch as its own operation: one transaction, the batch's deletes, and one `admin.<action>` audit record (its input carries `maxBatches: 1`), so a failure stops at a batch boundary, never mid-batch. A failed first batch throws and deleted nothing; a failure after committed batches is reported as the prune's result (`stoppedBy: "error"`, `aborted` or `time`, with the rows deleted so far). `--max-batches` still bounds the run. Previously all batches shared one transaction and one audit record. The MySQL job store no longer issues `SAVEPOINT` as query text when it dead-letters an expired final-attempt lease (the operator transaction shim refuses it): the history row is written first by one `INSERT ... SELECT` and then the job is updated. `@xonava/adapters` also simplifies `buildCrudIncludeConfig` in the CRUD include path (no behaviour change). Tests: a real-process SIGINT test of the `xonava` bin, application-scoped includes and the cross-scope 403 on PostgreSQL, MySQL and D1, and a mutation score of 96% for the include reader.
