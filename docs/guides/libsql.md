# libSQL

`@xonava/adapters/libsql` lets the D1 stores run on [libSQL](https://github.com/tursodatabase/libsql). There is one set of SQLite stores: `createLibsqlDatabase` gives a libSQL client the shape of a D1 database, and everything in `@xonava/adapters/drizzle-d1` works on it as it does on D1.

A local database file is proven by the D1 integration, conformance, race, crash and scale suites. A libSQL server uses the same code but **has not been proven against a running server**. There is no libSQL certificate set.

## Set it up

```bash
npm install @xonava/core @xonava/adapters drizzle-orm @libsql/client
```

```ts
import { createClient } from "@libsql/client"
import { drizzle } from "drizzle-orm/d1"
import { createLibsqlDatabase } from "@xonava/adapters/libsql"

const client = createClient({ url: "file:data/app.db", timeout: 5_000 })
export const database = createLibsqlDatabase(client)
export const db = drizzle(database) // hand this to the drizzle-d1 stores and provider
```

- Import `drizzle` from `drizzle-orm/d1`, not from `drizzle-orm/libsql`.
- Give the adapter a client of its own. After a lock failure it opens the client's connections again, which ends an interactive transaction you hold on the same client.
- `timeout` is how long a statement waits for a lock that another process holds. It is 0 by default, which fails at once. A local client blocks the whole process while it runs or waits, so keep it to a few seconds. A lock failure is reported as a retryable error.
- For a file that several processes use, turn on WAL once: `await client.execute("PRAGMA journal_mode = WAL")`.

## Apply the migrations

libSQL uses the D1 migration files as they are, and takes the same `domains` choice ([persistence setup](persistence-setup.md#choose-the-domains-you-need)). Pass the same database to the D1 migrator, and `xonava migrate` and `xonava doctor` work through it:

```ts
import { createD1SchemaMigrator } from "@xonava/adapters/migrate"

const schema = createD1SchemaMigrator({ database })
await schema.apply()
```

Your own migration files can go through `client.executeMultiple(sql)`.

## A libSQL server

```ts
const client = createClient({ url: "libsql://db.example.com", authToken })
const database = createLibsqlDatabase(client)
```

A server can answer a plain read from a replica that is behind, and the client is not told. So with a remote client every statement, reads included, runs in a write transaction, which libSQL sends to the primary. Reads then wait for writers. If your server has no replicas, say so and reads run on their own:

```ts
createLibsqlDatabase(client, { singleNode: true })
```

Nothing can check that statement. If it is wrong, a read the framework calls strong can be stale.

An embedded replica (a client with `syncUrl`) is refused, because its reads can be behind the primary.

## What differs from D1

| | D1 | libSQL through this adapter |
| --- | --- | --- |
| Integer above 2^53 | returned rounded | refused; select `CAST(column AS TEXT)` |
| NaN, Infinity | stored as NULL | refused |
| Text with U+0000 | stored | refused on write |
| `bigint`, `Date`, `undefined` as a value | refused | refused |
| Wrong number of values | refused | refused (a libSQL client alone fills in NULL) |
| Foreign keys | enforced | enforced; a connection that does not is refused |
| `exec`, `dump`, `withSession` | supported | refused, with what to use instead |
| `meta` | many members | `changes` and `last_row_id` |
| `PRAGMA` | several | only the ones that read the catalog |

The limits that the D1 stores keep, such as 100 bound values in a statement, stay the same on libSQL.

An `EXPLAIN` on a local client leaves its statement open, and no write on that connection can commit until it is collected. The adapter therefore refuses to write after one. `xonava explain` only reads, so it works; in your own code, explain on a client of its own and close it.
