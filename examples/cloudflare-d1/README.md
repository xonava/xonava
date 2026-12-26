# cloudflare-d1

The [`hono-postgres`](../hono-postgres) application on a Cloudflare Worker and D1. `src/authorization.ts`, `src/session.ts` and `src/completeTask.ts` are the same files; `src/task.ts`, `src/app.ts` and `src/migrate.ts` use the D1 adapter.

| File | Purpose |
| --- | --- |
| `src/worker.ts` | The Worker entry point, with demo bearer tokens |
| `src/app.ts` | D1 persistence and routes as a Hono app |
| `src/migrate.ts`, `migrations/` | The framework's D1 migrator (`@xonava/adapters/migrate`) for the domains the application uses, then the application's own migrations, one statement at a time |
| `src/dev.ts` | Runs the bundled Worker on Miniflare with a local D1 database in `.state/` |
| `scripts/bundle.mjs` | Bundles the Worker (`dist/worker.js`) and the local runner |
| `wrangler.toml` | The deployment configuration |
| `test/tasks.test.ts` | Runs the bundled Worker on Miniflare and calls it with `dispatchFetch` |

D1 has no interactive transactions, so writes commit as one atomic batch. The provider is given the framework's `idempotency_receipts` and `idempotency_assertions` tables for it (see `src/app.ts`).

## Run it

From the repository root, after `npm ci` and `npm run build`:

```sh
cd examples/cloudflare-d1
npm run dev
```

This bundles the Worker, starts it on Miniflare at `http://localhost:8787` and applies the migrations to the local database. The requests of the [`hono-postgres` README](../hono-postgres/README.md#run-it) work against it with the port changed. To deploy, create a D1 database, put its id in `wrangler.toml`, apply the same migration statements to it with `wrangler d1 execute` and run `wrangler deploy`.

## Test it

```sh
npm run test:example
```

No service is needed: the test bundles the Worker, runs it on Miniflare with a fresh local D1 database and calls it.
