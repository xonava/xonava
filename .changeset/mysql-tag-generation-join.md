---
"@xonava/adapters": patch
---

MySQL cache generations join the business transaction. `MySqlTagGenerationStore.joinTransaction(persistence)` returns the store bound to the transaction that `runInTransaction` hands its work: reads and advances run on that transaction's session, so a generation advance commits with the mutation it invalidates and leaves no trace when that transaction rolls back. The standalone store and its constructor are unchanged. The conformance suite now proves `cacheGeneration.atomic` on MySQL through the joined store, as it does on PostgreSQL, and through the invalidation obligation route.
