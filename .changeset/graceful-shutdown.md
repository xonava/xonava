---
"@xonava/core": minor
"@xonava/adapters": minor
"@xonava/testing": minor
---

Graceful shutdown (opt-in). `createShutdownCoordinator` (`@xonava/core/execution`) runs one staged, time-limited shutdown: not ready, stop taking work, drain, release what is left, flush, close, report. `@xonava/adapters/node` registers a `node:http` server and installs signal handlers for an application that asks. The job, workflow and schedule dispatchers and the delivery runners take a `releaseSignal`: claims are then released at once when unstarted, or at the shutdown deadline once the work has stopped, without spending an attempt. Work that ignores its signal keeps its claim until the lease lapses and is named in the report; `releaseUnsettled` releases it anyway. `OutboxStore.release` and `InboxPort.release` are new optional methods, implemented by the shipped stores. Without `releaseSignal` nothing changes. `createIdempotencyFinalizerService(...).stop()` now returns a promise that resolves when a drain under way has finished. No migration. See the [guide](../docs/guides/graceful-shutdown.md).
