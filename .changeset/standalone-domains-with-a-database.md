---
"@xonava/core": minor
"@xonava/adapters": minor
---

The domains that need a database also run on their own: audit, idempotency, outbox, jobs, schedules, workflow, number sequences, history, files, notifications, webhooks, service accounts and approvals. New guide with one complete program for each: "Use one domain with a database". CI runs every program of the standalone guides against the packed packages in an empty directory.

New `createCallerContext({ scope, principal })` in `@xonava/core/domain` makes the request context a domain expects from plain values. It grants nothing: the domain still asks your `authorize`, and an API-key principal must be the one `authenticate()` returned. `notifications.notify` also takes such a context and then writes at once (types with only the inbox; an API key needs the scope `operation:xonava.notifications.notify`). `environment` of `createMachineIdentity` and `runtimeCapabilities` of `createOperationContext` are optional; the default offers no platform capability.

Changed type: `D1AtomicDatabase.batch` is no longer generic, `batch<T>(statements): Promise<T[]>` -> `batch(statements): Promise<D1Result[]>`, so a libSQL database fits without a cast. Fixed: an error of the D1 job store named `createD1Session`, which does not exist; it now names `createDrizzleSession`.
