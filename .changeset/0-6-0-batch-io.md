---
"@xonava/core": minor
"@xonava/adapters": minor
---

The atomic-batch execution methods take `io`. `executeAtomicBatch(plan, io?)` and `executeSemanticAtomicBatch(items, io?)` accept the same optional trailing `IoContext` as every other I/O port, and the core guard covers both, so an expired deadline or an aborted signal refuses the batch before the adapter is called and nothing is written.

- **Pipeline.** The atomic-batch pipeline passes its run's `signal` and `deadline` to both calls. A deadline that passes while the batch is being prepared is a `TimeoutError` before the batch is sent.
- **Tenant-scoped wrappers.** `createTenantScopedPersistenceProvider` forwards `io` to both methods, and only when it is given.
- **Adapters.** PostgreSQL and MySQL pass `io` into `TransactionOptions.io` of the transaction that runs the semantic batch, so the statement timeout and the MySQL `KILL QUERY` watchdog apply to it. D1 checks `io` before its batch; its binding takes no signal, so the batch runs to completion once submitted.
- **Ports.** `IO_PORT_SPECS.atomicBatch` declares the two slots (`@xonava/core/operation`).
- **Behaviour change.** A test double that asserts the exact arguments of either method sees a trailing `io` once the pipeline runs.
