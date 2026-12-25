# Limit how much a tenant may use

A quota says how much one tenant, user or plan may use in a period: 100 exports a day, 5 imports an hour. You use it alone, in a
route, a job or a script. The rules it follows are in [the specification](../spec/quota.md).

A rate limit protects your servers from too many requests. A quota counts units of work, survives a restart, and can give units back.

## The smallest example

```ts
import { createInMemoryQuotaStore, createQuota } from "@xonava/core/quota"

const quota = createQuota({
  port: createInMemoryQuotaStore(),
  quotas: { exports: { limit: 100, windowMs: 86_400_000 } },
})

const acme = { scope: { kind: "tenant", tenantId: "acme" } } as const
const { used, remaining } = await quota.consume("exports", acme)
console.log(`${used} used, ${remaining} left today`)
```

When nothing is left, `consume` throws `QuotaExceededError`. In a Xonava route this answers HTTP 429 with a `Retry-After` header.

## Keep the counts in your database

The in-memory store is for tests and for one process. Several processes need a shared store. First apply the quota migration
(`xonava migrate apply`, or the file: PostgreSQL `0025_quotas.sql`, MySQL `0027_quotas.sql`, D1 and libSQL `0026_quotas.sql`).

```ts
import { createQuota } from "@xonava/core/quota"
import { DrizzlePgQuotaStore } from "@xonava/adapters/drizzle-pg"
import type { Pool } from "pg"

declare const pool: Pool

export const quota = createQuota({
  port: new DrizzlePgQuotaStore(pool),
  quotas: {
    exports: { limit: 100, windowMs: 86_400_000 },
    imports: { limit: 5, windowMs: 3_600_000 },
  },
})
```

| Database   | Store                                                                    |
|------------|--------------------------------------------------------------------------|
| PostgreSQL | `new DrizzlePgQuotaStore(pool, schema?)` from `@xonava/adapters/drizzle-pg` |
| MySQL      | `new DrizzleMySqlQuotaStore(pool, options?)` from `@xonava/adapters/drizzle-mysql` |
| D1, libSQL | `new DrizzleD1QuotaStore(binding)` from `@xonava/adapters/drizzle-d1` |

## Count a retry once

Give the work a key. The same key counts once, however often it is sent, and returns the first answer. If the work fails, give the
units back with the same key.

```ts
import type { Quota } from "@xonava/core/quota"

declare const quota: Quota<"exports">
declare function runExport(): Promise<void>

export async function exportOnce(tenantId: string, exportId: string): Promise<void> {
  const subject = { scope: { kind: "tenant", tenantId } } as const
  await quota.consume("exports", subject, { idempotencyKey: exportId })
  try {
    await runExport()
  } catch (error) {
    await quota.release("exports", subject, { idempotencyKey: exportId })
    throw error
  }
}
```

A released key is used up. Take a new key when you start the work again.

## Methods

| Method       | What it does                                                             |
|--------------|--------------------------------------------------------------------------|
| `consume`    | Uses units, or throws `QuotaExceededError`                               |
| `tryConsume` | Uses units, or answers `allowed: false`                                  |
| `inspect`    | Shows `used`, `remaining` and `resetAt`; changes nothing                 |
| `release`    | Gives the units of one key back, once, while their window is still open  |

## Settings

An unknown setting or a value out of range stops the application at startup.

| Setting                      | Default         | Allowed                          | What it does                                    |
|------------------------------|-----------------|----------------------------------|-------------------------------------------------|
| `quotas.<name>`              | none, required  | name of 1 to 200 characters      | Declares one quota                              |
| `quotas.<name>.limit`        | none, required  | 1 to 2^53 - 1                    | Units in one window                             |
| `quotas.<name>.windowMs`     | none, required  | 1 to 2^53 - 1                    | Length of the window in milliseconds            |
| `failureMode`                | `"fail-closed"` | `"fail-closed"`, `"fail-open"`   | What happens when the store does not answer; also per quota |
| `now`                        | `Date.now`      | a function                       | Clock for `Retry-After`; for tests              |

Per call: `amount` (default 1), `limit` (replaces the declared one, for example with the limit of a plan), `idempotencyKey`, and `io`
(your abort signal and deadline).

## Advanced

### Windows

Windows are fixed, not sliding. A window of one day starts at 00:00 UTC, a window of one hour at the full hour. The database's clock
decides, so the clocks of your servers do not matter. At the edge of two windows a tenant can use the end of one limit and the start
of the next. For a calendar month or a local time zone, fixed windows do not fit.

### What is counted together

One counter belongs to the quota name, the subject and the window length. A subject is a scope and, if you want, a principal and a
plan: `{ scope, principal, planKey }`. A plan key gives another counter. To change only the limit, pass `limit` in the call and
leave the subject as it is. If you change `windowMs`, counting starts again. The database holds the principal only as a hash.

### When the store does not answer

- `fail-closed` (default): `consume` throws, so the work does not run.
- `fail-open`: the work runs and the answer has `counted: false`. A store that hangs is not waited for. Units may be missing or
  counted, nobody knows. Use it only where a few units too many do no harm.

A wrong request, a reused key and a cancelled call always throw. `inspect` and `release` always throw when the store does not answer.

### Idempotency keys

A key belongs to one quota and one subject. Used again with another amount, limit or window it is refused with `ConflictError`. A
refused `consume` is not remembered: the same key is decided again later.

### Transactions

A store works on its own connection. Pass the pool, not the client of an open transaction. The count is not undone when your
transaction rolls back; use a key and `release`.

### Delete old rows

Finished windows stay in the tables until you delete them. Run the prune with your other retention work.

```ts
import { quotaRetentionPrune, type QuotaRetentionPort } from "@xonava/core/quota"

declare const store: QuotaRetentionPort

// Keep keys for a week after their window. A key that was deleted counts again.
export const quotaPrune = quotaRetentionPrune(store, { olderThanMs: 7 * 86_400_000 })
```

`limit` sets how many rows one step deletes (default 1000, 1 to 10000). Rows of a tenant under a legal hold stay.

### Your own store

Implement `QuotaPort` and run `runQuotaStoreContractTests` from `@xonava/testing` against it. It checks limits, windows, keys, refunds
and many parallel callers.
