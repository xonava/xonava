---
"@xonava/core": patch
---

Core audit fixes, batch 1:

- ABAC: a policy clause whose `operator` is present but not a string is now rejected instead of being stored as `equals`. An omitted operator still defaults to `equals`.
- `defineEntity` rejects unknown keys in `audit`, `routes` and `validation` instead of silently dropping them.
- An optional durable audit on an operation that opens no transaction takes its best-effort fallback; an outbox audit is never appended outside a transaction.
- Schedule failure backoff is clamped to the Date range, so a very large `maxDelayMs` no longer aborts the materialization tick.
- A half-open circuit-breaker probe that has not settled within `resetAfterMs` is abandoned and the next call becomes the probe. `CircuitBreakerState` gains an optional `trialStartedAt`.
