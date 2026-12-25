# shop

A multi-tenant task list on Hono and PostgreSQL on Node, made by `xonava init`. Members create tasks and see, change, complete and delete only their own. The code is copied from the `hono-postgres` example of the xonava repository, with its documentation comments removed.

| File | Purpose |
| --- | --- |
| `src/task.ts` | The table and the entity |
| `src/authorization.ts` | The ABAC catalog, the ownership policy and the adapter dependencies |
| `src/session.ts` | The trusted session: who the caller is, in which tenant |
| `src/completeTask.ts` | The `complete` mutation: its route, its permission and its work |
| `src/app.ts` | Persistence and routes as a Hono app |
| `migrations/` | This application's SQL migrations, applied after the framework's own (`npm run migrate`) |
| `test/tasks.test.ts` | Tests against a real database (or local D1), with `@xonava/testing` for the policy |
| `.env.example` | The settings the application reads, with placeholders only |

## Run it

1. Copy `.env.example` to `.env` and edit `DATABASE_URL`. On Windows: `copy .env.example .env`. On macOS or Linux: `cp .env.example .env`.

2. Run the commands:

```sh
npm install
npm run migrate
npm start
```

`alice-token` and `bob-token` are two members of tenant `acme`, `carol-token` belongs to `globex`. Replace the demo login in `src/server.ts` (or `src/worker.ts`) before you deploy.

## Test it

`npm test` runs against a database of its own, read from `.env.test`, and never from `.env`: it drops and recreates the test schema or database, so point it at a throwaway server.

1. Copy `.env.example` to `.env.test` and set `DATABASE_URL` to a throwaway database. On Windows: `copy .env.example .env.test`. On macOS or Linux: `cp .env.example .env.test`.
2. Run the tests:

```sh
npm test
```

## Add an entity

```sh
npx xonava generate entity invoices --field title:string --field paid:boolean --dry-run
```

`xonava generate entity` writes the entity, its table, its migration and a test that checks the default deny policy. It never overwrites a file. It prints the lines you wire by hand (the route and the policy), because it does not edit `src/app.ts` or `src/authorization.ts` for you.
