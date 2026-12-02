---
"@xonava/core": patch
"@xonava/adapters": patch
---

Fix a 500 on PostgreSQL and MySQL when a `CRUD()` write on a tenant-scoped entity runs against the real Drizzle idempotency store.

The store (and the audit sink, outbox sink and MySQL tag generation store) found its Drizzle session by the exact provider object the adapter built. Inside the operation's transaction it receives the tenant-scoped, plan-constrained or deadline-guarded view of that provider, which the lookup did not know, so `markCommittedInTransaction` threw `No Drizzle session found for this persistence provider` and the request answered 500. Platform-scoped entities were not affected (their provider is the one the adapter built); no suite covered either path because the CRUD integration suites used an idempotency port that accepts every key.

- `@xonava/core/persistence` exports `persistenceRoot(provider)`, which returns an opaque, frozen root key shared by an adapter provider and every view the framework derives from it (tenant-scoped, plan-constrained, io-guarded), plus whether the argument is such a view. The key names no provider and exposes no session; the read-only view is deliberately not linked. Only core can register a view.
- The PostgreSQL, MySQL and D1 adapters keep one `root key -> session` map. The framework stores resolve through it, so they work with the operation's views. `getDrizzleSession` and `getDrizzleMySqlSession` stay exact: they still refuse a view, so user code holding the tenant-scoped provider cannot obtain the raw session and bypass the tenant scope.
- The CRUD OpenAPI and committed-read integration suites now run the real idempotency store on PostgreSQL and MySQL, and a new suite proves create, update and delete replay (same key, same response, one write).
