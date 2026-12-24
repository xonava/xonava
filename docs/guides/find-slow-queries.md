# Find slow and repeated queries

`@xonava/adapters/query-monitor` records the duration, rows and calls of every statement your application and the framework run, per
route, operation or job, and `xonava explain` turns what it recorded into index advice. It is off until you wrap a driver, and it needs
Node.js, or Workers with the `nodejs_compat` flag (`node:async_hooks`).

## Set it up

```ts
import pg from "pg"
import { drizzle } from "drizzle-orm/node-postgres"
import { createQueryMonitor, monitorPg } from "@xonava/adapters/query-monitor"

export const queries = createQueryMonitor({
  slowMs: 200,
  repeatedThreshold: 10,            // default
  maxShapes: 500,                   // default
  onSlowQuery: (event) => logger.warn(event, "slow query"),
  onRepeatedQuery: (event) => logger.warn(event, "repeated query"),
})

const pool = monitorPg(queries, new pg.Pool({ connectionString }))
const db = drizzle(pool)            // hand the same pool to the framework's stores
```

| Driver | Wrapper | Accepts |
|---|---|---|
| node-postgres | `monitorPg(monitor, x)` | `Pool`, `Client` |
| mysql2 | `monitorMySql(monitor, x)` | pool or connection, promise or callback API |
| Cloudflare D1 | `monitorD1(monitor, env.DB)` | the binding; **use the returned value** |

`monitorPg` and `monitorMySql` wrap the methods of the object you pass and return that same object: results, errors, transactions,
streams and `instanceof` are unchanged, and every holder of the object is monitored. `monitorD1` returns a new binding; a statement it
prepares runs in a batch of that binding only. Wrap each object once.

## Say where a statement came from

Statements are grouped by the innermost scope they run in. Pass `queries.runWithin` where the framework runs your code:

```ts
createHonoCrudApp(handlers, { runWithin: queries.runWithin })          // also express, fastify, fetch, next: "GET /orders/:id"
createOperationContext({ persistence, runtimeCapabilities, runWithin: queries.runWithin })   // the operation key
dispatchDueJobs({ ...config, runWithin: queries.runWithin })           // the job type
queries.runWithin({ kind: "job", key: "nightly-report" }, () => report())   // your own work
```

Without a scope a statement is `unattributed`; that includes a job store's own claim and lease statements, the workflow and outbox
runners, and a handler you mount without one of these adapters. A route is its pattern (`:id`), never the requested path.

## Read it

```ts
const { queries: rows, overflow } = queries.snapshot()
```

Each row has `scope`, `shape`, `calls`, `errors`, `slow`, `totalMs`, `maxMs`, `rows`, `buckets` (up to 1, 2, 5, 10, 25, 50, 100, 250,
500, 1000, 2500, 5000, 10000 ms and above) and `repeatedContexts` / `maxRepeats`. `overflow` counts the statements not kept because
`maxShapes` was reached. `queries.reset()` starts again. Serve the snapshot only to operators: it holds your table and column names.

**Repeated queries** are the N+1 signal: when one shape runs `repeatedThreshold` times or more within one request (the operations inside
it count towards it) or one job, `onRepeatedQuery` is called once, when that request ends, with the count. Transaction control and `SET`
are not counted.

## What is never recorded

A *shape* is the statement with every value written `?` (a list of values `?+`), without comments, cut at 2,000 characters.
Parameters are never read, and a driver error is kept only as its class and code (SQLSTATE, MySQL error name, SQLite result code),
never its message. A statement the tokenizer cannot read without doubt is recorded as `unparsable`, never as text: an unterminated quote,
a quote after a backslash in an ordinary string (the server's mode decides what it means), a MySQL `/*! */` comment, or more than
256 KiB. Two consequences:

- MySQL `"..."` is masked, also under `ANSI_QUOTES`, where it is a name.
- SQLite reads `"x"` as a string when there is no column `x`, so a double-quoted token is kept only where the grammar allows no value
  (after `FROM`, `INTO`, `AS`, beside a dot, in a column list, as a `SET` target). Unqualified columns elsewhere show as `?`.

Names are kept: do not build table or column names from data.

## Index advice

Write the shapes out, for example from an operator-only endpoint or at shutdown, then plan them against a database of production size:

```ts
await writeFile("shapes.json", JSON.stringify(queries.exportShapes()))
```

```sh
xonava explain --config ops.config.js --from shapes.json --slow-ms 100
```

`exportShapes()` holds only what can be planned: a single `SELECT`, `UPDATE`, `DELETE` or `INSERT ... SELECT` that reads a table. The
command treats the file as hostile and refuses all of it for anything else. It plans the statements whose slowest run reached the
threshold, never runs one (no `EXPLAIN ANALYZE`), and names the route or operation, the table, the filter and order columns and a
suggested index. It changes no schema.

No value was recorded, so the plan is made without one. PostgreSQL uses the generic plan (`EXPLAIN (GENERIC_PLAN)` from 16, a prepared
statement with `plan_cache_mode = force_generic_plan` before). MySQL uses the probe `'1'` (`1` for `LIMIT` and `OFFSET`), so a plan for
a real value can differ. SQLite plans do not depend on values. A statement that uses the PostgreSQL `?` operator is not exported.

## Cost

Measured on Node.js 22: about 2 µs per statement for one already seen, and about 22 µs the first time a text is seen (a 200-character
statement; the last 1,000 texts of up to 8 KiB are remembered). Against a local PostgreSQL the difference was smaller than the run-to-run
noise of a 30 µs query. Application code that puts values into the SQL text makes every text new and pays the second figure each time.
Not measured on deployed Workers.
