---
"@xonava/core": patch
"@xonava/adapters": patch
"@xonava/testing": patch
---

The operations CLI changes data on D1. Job retry and cancel, workflow retry and outbox retry and prune run as one atomic D1 batch with their audit record, each a compare-and-set pinned to the row as it was read: a row that changed meanwhile aborts the batch (no audit record, no change) and the action is planned again, so a lost race reports "not applied" as on PostgreSQL and MySQL. Cancelling a leased job with `--force` fences the worker out. Opt-in: give the D1 stores to `atomicBatchAdminPorts` (`@xonava/core/admin`) with `createD1JobAdminBatch`, `createD1WorkflowAdminBatch` and `createD1OutboxAdminBatch` (`@xonava/adapters/drizzle-d1`), and list `D1_ADMIN_WRITABLE_FIELDS` as writable in your authorization plan. A D1 prune changes at most 49 rows per run. `workflows.cancel` and the three cross-table prunes stay refused on D1. Also fixes the MySQL and PostgreSQL operation bindings: a multi-row `jobs.prune` failed on MySQL (array binding) and the outbox backend prune failed on PostgreSQL (timestamps returned as strings).
