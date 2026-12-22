# Resilience

## Scope and requirements

Core defines and validates SDK-neutral timeout, retry, circuit-breaker, and bulkhead policy values for external-port implementations. It does not expose or implement a generic network client. A provider that executes one of these policies MUST keep it bounded and explicit. Retry MUST consider idempotency and retryability; it MUST NOT blindly repeat an unsafe mutation. Backoff and attempt limits MUST respect the enclosing deadline/budget. A fallback MUST NOT silently weaken authorization, durability, or consistency guarantees.

Attempt counting, delay calculation, jitter source, eligible error categories, and terminal outcome MUST be deterministic under the declared clock/randomness inputs. Circuit state transitions and observation windows MUST be concurrency-safe per key. Cancellation stops future attempts and scheduled delay.

## Overload protection

Opt-in, per process, in `@xonava/adapters/http` (`createOverloadProtection`); without it nothing changes. It is one bulkhead of `maxInFlight` slots with no queue.

- **Position.** It MUST run before authentication, body reading and any database connection: session lookup is itself work a saturated process cannot take on. A refusal is therefore anonymous, unaudited and says only that the server is busy. It is 503 with `Retry-After`.
- **Limits.** A request is refused when no slot is free, or when the application's `databaseWaiting` probe reports more waiting callers than `maxDatabaseWaiting`. The count is of waiting callers, not of waiting time. A probe that throws or answers a negative or non-number MUST refuse.
- **Essential routes.** `essentialReserve` slots are usable only by requests `isEssential` marks; they are not refused for database waits, only when every slot is taken.
- **Health routes.** Requests whose pathname equals an entry of `healthPaths` (default `/health`, `/healthz`, `/ready`, `/readyz`, `/live`, `/livez`) MUST NOT be refused or counted.
- **Release.** A slot MUST be released exactly once: when the handler throws; when it returns a response without a body; otherwise when the body ends, fails or is cancelled, when the request signal aborts, or after `streamTimeoutMs`, which cancels the body. A client that disconnects while the handler still works does not free the slot early: the work, and any connection it holds, is still running.
- **Observation.** Each refusal emits `overload.refused` with `reason` (`in_flight`, `database_wait`), `priority` (`essential`, `normal`) and `inFlight`, and no request data. `stats()` gives current load and refusal counts.

## Errors and conformance

Invalid core policy values fail validation. Core conformance covers bounds, idempotency guards, and defensive immutable policy snapshots. Execution semantics—including eligible errors, exhaustion, deadline/cancellation, circuit races, fallback restrictions, and telemetry safety—MUST be certified by each provider that claims to execute those policies; core conformance alone does not make that provider-level claim.

Traceability: `packages/core/src/resilience`.

## Executable primitives (normative behaviour)

- **Backoff policy** (`BackoffPolicy`): serializable `{ maxAttempts, initialDelayMs, backoffMultiplier, maxDelayMs, jitter }`. The delay after failed attempt `n` is `min(maxDelayMs, initialDelayMs × backoffMultiplier^(n−1))`; `jitter: "equal"` yields `base/2 + random × base/2`, rounded down. A retry never happens immediately: whenever `base` is positive the delay is at least 1 ms (so a 1 ms base cannot round to 0 ms); only an explicit `initialDelayMs: 0` policy yields 0 ms. It is shared by workflows, consumers, and the resilience executor.
- **Circuit breaker**: pure state machine. `closed` opens after `failureThreshold` consecutive failures; `open` admits a single half-open trial after `resetAfterMs`; the trial's success closes the circuit and its failure re-opens it. A half-open probe that has not settled within `resetAfterMs` of its admission is abandoned: the next call becomes the new probe (the generation is bumped) and the abandoned probe's late result is ignored, so a call that never returns cannot hold the circuit open forever. An open circuit fails fast with `UNAVAILABLE` without calling the dependency. A call counts as a failure when it rejects for any reason other than its caller's own cancellation, including a `TIMEOUT` and a permanent (non-retryable) error such as a validation rejection from the dependency: the breaker does not classify errors, and retry eligibility does not affect it. Cancellation by the caller is neutral and releases a half-open probe without changing the status. Callers that must not trip the breaker on permanent errors MUST catch them inside the work function.
- **Bulkhead**: at most `maxConcurrent` calls in flight and `maxQueue` waiting; excess callers fail fast with `UNAVAILABLE`; a waiter that is cancelled leaves the queue immediately and never holds a slot.
- **Executor** (`withResilience`): bulkhead admission, then per attempt a breaker check, a per-attempt timeout (`TIMEOUT`, with the attempt's abort signal fired), and jittered retry. It retries only reads and idempotent mutations, never non-idempotent mutations and never errors a framework marks non-retryable. Cancellation stops backoff immediately, and a caller abort rejects the call at once even when the work ignores its signal. `retry.maxAttempts` is capped at 100 (`ConfigurationError` above that), and a retry without `backoffMs` waits `DEFAULT_RETRY_BACKOFF_MS` (100 ms, equal jitter) rather than retrying immediately. Under a bulkhead, a retry MUST NOT start while an earlier timed-out attempt of the same call is still running; the call fails with `UNAVAILABLE` instead, so concurrency never exceeds `maxConcurrent`. Timers, listeners, and bulkhead slots are always released.
