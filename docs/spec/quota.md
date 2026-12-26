# Quota

## Scope and requirements

A quota contract evaluates consumption against a scoped allowance. Scope, unit, amount, period, and result MUST be explicit. Implementations MUST reject invalid/negative consumption and MUST preserve declared atomicity under concurrency. Enforcement failure behavior MUST be explicit; security-sensitive limits SHOULD fail closed.

The result MUST distinguish allowed, exhausted, remaining amount, and renewal/reset information where periodic. Consumption at exactly the allowance is permitted unless policy explicitly reserves capacity; consumption beyond it is denied. Weighted amount MUST use an exact bounded numeric representation appropriate to the unit.

## Windows, keys and stores

Windows are fixed. A window of `windowMs` starts at every whole multiple of `windowMs` since 1970-01-01T00:00:00Z, by the clock of the
store, never the caller's. `resetAt` is the first instant of the next window. When the clock of a store steps back, the counter MUST
stay in the newer window.

One counter belongs to the quota key, the subject (scope, principal and plan) and the window length. The limit is not part of it, so
another limit applies to the units already used.

- A store MUST decide and count in one atomic step. The units counted in one window MUST NOT exceed the limit under any concurrency.
- A refused request MUST change nothing.
- An idempotency key belongs to one quota and subject. The same key with the same amount, limit and window counts once and returns the
  first decision, also in a later window. The same key with another request is a `ConflictError`. A refusal is not remembered.
- `release` gives back the units of one key, once, and only while the window that counted them is open. It MUST NOT take a counter
  below zero or touch another window. A released key MUST NOT count again.
- `prune` deletes only finished windows and their receipts, in bounded steps, and never a row under a legal hold.

`createQuota` refuses unknown settings and values out of range when it is called. When the store cannot answer or answers with an
invalid decision, `consume` fails (`fail-closed`, the default) or lets the work through and says so (`fail-open`, `counted: false`).
`inspect` and `release` never guess. A refusal is a `QuotaExceededError`, a `RateLimitError`: HTTP 429 with `Retry-After`.

## Errors and conformance

Invalid scope/unit/amount/period is validation failure; unsupported atomicity capability failure; provider faults follow explicit fail policy. Conformance covers boundary equality, exceedance, concurrent consumption, period rollover, scoped isolation, invalid backend results, and failure mode.

Traceability: `packages/core/src/quota`; `drizzleQuotaStore.ts` of each database adapter; `runQuotaStoreContractTests` in `@xonava/testing`, with a model comparison, race and crash tests per database.
