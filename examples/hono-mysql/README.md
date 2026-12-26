# hono-mysql

A multi-tenant task list on Hono and MySQL. Members create tasks and see, change, complete and delete only their own. It is the same application as [`hono-postgres`](../hono-postgres): only the table, the persistence wiring and the migration runner differ, and `authorization.ts`, `session.ts` and `completeTask.ts` are identical in both.

| File | Purpose |
| --- | --- |
| `src/task.ts` | The Drizzle table and the entity |
| `src/authorization.ts` | The ABAC catalog, the ownership policy and the adapter dependencies |
| `src/session.ts` | The trusted session: who the caller is, in which tenant |
| `src/completeTask.ts` | The `complete` mutation: its route, its permission and its work |
| `src/app.ts` | Persistence and routes as a Hono app |
| `src/migrate.ts`, `migrations/` | The framework's migrator (`@xonava/adapters/migrate`) for the domains the application uses, then the application's own migrations, one statement per line |
| `src/server.ts` | Starts the app on Node, with demo bearer tokens |
| `test/tasks.test.ts` | Tests against a real database, with `@xonava/testing` for the policy |

## Run it

From the repository root, after `npm ci` and `npm run build`:

```sh
cd examples/hono-mysql
export DATABASE_URL=mysql://user:password@127.0.0.1:3306/tasks
npm run migrate
npm start
```

`DATABASE_URL` names a server the application may use; the tests use the database `example_hono_mysql` on that server, which they drop and recreate.

## Test it

```sh
export DATABASE_URL=mysql://user:password@127.0.0.1:3306/tasks_test
npm run test:example
```
