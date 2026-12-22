# Examples

Two small, runnable applications that use the packages exactly as an installed application does: through their public exports only. In your own project you install the packages from npmjs.org with `npm install @xonava/core @xonava/adapters`; here they link to the workspace so the examples test the code in this checkout.

| Example | Stack | What it shows |
| --- | --- | --- |
| [`hono-postgres`](hono-postgres) | Hono on Node, PostgreSQL | A tenant-scoped `tasks` entity, a trusted session, an ownership policy, CRUD routes, one custom operation, the framework migrations and tests against a real database |
| [`hono-mysql`](hono-mysql) | Hono on Node, MySQL | The same application on MySQL 8: the table, the persistence wiring and a migration runner that runs one statement per line |
| [`cloudflare-d1`](cloudflare-d1) | Hono on Cloudflare Workers, D1 | The same application on D1, bundled as a Worker and tested on Miniflare's local D1 |

[Getting started](../docs/guides/getting-started.md) walks through `hono-postgres` step by step; every code block in it is copied from the example, and `npm run verify:examples` fails when one drifts.

## Rules the examples follow

- They import `@xonava/*` only through subpaths listed in the package's `exports`. `npm run verify:examples` rejects a path into `dist` or `src`, a relative import that leaves the example, an undeclared dependency and a string that points into `packages/`.
- They are private npm workspaces (`@xonava-examples/*`): they link `packages/*` like any installed dependency, are listed in the changeset `ignore` and are never published.
- Their scripts end in `:example` (`build:example`, `typecheck:example`, `lint:example`, `test:example`), so `npm run build`, `npm test` and the other workspace-wide commands do not touch them.
- `src/authorization.ts`, `src/session.ts` and `src/completeTask.ts` are identical in all three examples; only the code that touches the database or the runtime differs.

## Running them from this repository

```sh
npm ci
npm run build                 # the examples consume the built packages
npm run typecheck:examples
npm run lint:examples
npm run test:examples         # needs DATABASE_URL, see below
```

The `hono-postgres` tests need a PostgreSQL database they may reset, named by `DATABASE_URL`; they fail rather than skip without it. They create and drop the schema `example_hono_postgres`.

The `hono-mysql` tests need a MySQL 8 server, named by `DATABASE_URL` (its database name is replaced), and they create and drop the database `example_hono_mysql`. CI runs them with `npm run test:examples:mysql`, because `hono-postgres` reads a PostgreSQL URL from the same variable.

```sh
DATABASE_URL=postgres://user:password@localhost:5432/examples_test npm run test:examples
```

The `cloudflare-d1` tests need no service: Miniflare runs the Worker and a local D1 database in the test process.

Each example's own README says how to start it.
