# hono-postgres

A multi-tenant task list on Hono and PostgreSQL. Members create tasks and see, change, complete and delete only their own. Walked through in [getting started](../../docs/guides/getting-started.md).

| File | Purpose |
| --- | --- |
| `src/task.ts` | The Drizzle table and the entity |
| `src/authorization.ts` | The ABAC catalog, the ownership policy and the adapter dependencies |
| `src/session.ts` | The trusted session: who the caller is, in which tenant |
| `src/completeTask.ts` | The `complete` mutation: its route, its permission and its work |
| `src/app.ts` | Persistence and routes as a Hono app |
| `src/migrate.ts`, `migrations/` | The framework's migrator (`@xonava/adapters/migrate`) for the domains the application uses, then the application's own migrations |
| `src/server.ts` | Starts the app on Node, with demo bearer tokens |
| `test/tasks.test.ts` | Tests against a real database, with `@xonava/testing` for the policy |

## Run it

From the repository root, after `npm ci` and `npm run build`:

```sh
cd examples/hono-postgres
export DATABASE_URL=postgres://postgres:postgres@localhost:5432/tasks
npm run migrate
npm start
```

`alice-token` and `bob-token` are two members of tenant `acme`, `carol-token` belongs to `globex`:

```sh
ALICE=alice-token BOB=bob-token
curl -s -X POST localhost:3000/tasks \
  -H "authorization: Bearer $ALICE" -H 'content-type: application/json' -H 'idempotency-key: first-task' \
  -d '{"ownerId":"alice","title":"Write the guide"}'
curl -s localhost:3000/tasks -H "authorization: Bearer $BOB"
```

## Test it

```sh
export DATABASE_URL=postgres://postgres:postgres@localhost:5432/tasks_test
npm run test:example
```

The suite drops and recreates the schema `example_hono_postgres`, so point it at a throwaway database.
