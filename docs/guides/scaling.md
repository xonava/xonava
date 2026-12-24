# Scaling to several processes

How to run a Xonava application as more than one process: web servers behind a load balancer, workers, or both. The framework keeps what must be shared in the database (and, for the cache, in the store you give it), so processes do not talk to each other. This guide lists what they must agree on, what stays per process, and how to replace them without losing work. It gives no throughput figures; measure your own application, and see [performance settings](../reference/performance-settings.md) for each knob.

## What every process needs

- **One database, migrated first.** Apply the migrations before deploying the code that needs them ([upgrading](upgrading.md#apply-the-migrations-first)).
- **The same keys.** Cursors are signed with the [integrity port](../spec/query/cursor.md) you supply; a process with another key rejects them. Rotate with `createRotatingCursorIntegrity`, deploying the new key as an accepted previous key before anything signs with it. The same holds for any other secret you configure (session verification, audit chain, encryption).
- **A shared, linearizable cache generation store.** A cache write that invalidates, and a cached read under an ABAC bundle, require linearizable generations shared by the fleet, and refuse an adapter that declares less ([cache spec](../spec/cache.md)). `InMemoryCacheAdapter` is per process. Use a shared adapter that declares both, or `SharedGenerationCacheAdapter` over `DbTagGenerationStore`, which keeps payloads in each process and generations in the database ([test](../../packages/adapters/src/cache/__tests__/sharedGenerationCacheAdapter.test.ts)). Cloudflare KV alone declares `eventual`.
- **A shared rate-limit store, if a limit must hold across the fleet.** `InMemoryRateLimitStore` counts in one process: with N processes a client can get up to N times the limit. The framework ships no database-backed rate-limit store; give `getRateLimitStore` one that consumes atomically in a shared service (`AtomicRateLimitStore`, [rate-limit spec](../spec/rate-limit.md)).
- **Shared object storage** for uploads. `InMemoryObjectStore` is for tests and development.
- **Its own `workerId`** for each dispatcher and runner. It is recorded as the lease owner; a fresh token per claim is what fences ([fencing](../spec/execution.md#fencing-normative)).
- **The same definitions**, or an order of deployment that tolerates the difference (see the checklist).

## Web processes and sticky sessions

**Sticky sessions are not needed.** The framework keeps no per-client state in a process: idempotency receipts are in the database, so a retry that reaches another process is answered from the same receipt ([idempotency](../spec/events/idempotency.md)); a cursor carries its own position and signature; a `session` read is served by the primary because the framework carries no session token ([read consistency](../spec/query.md)); and the response cache is invalidated through the shared generations above. Stickiness would not make a per-process rate limit correct either. If your own authentication keeps sessions in memory, that is the thing to move to a shared store.

A streaming response stays on the connection that opened it, as with any load balancer. Read replicas are chosen by proven lag, not by which process serves the request ([read consistency](../spec/query.md)).

## Workers

Any number of job, schedule, workflow and delivery workers can poll the same tables. A claim is atomic and fenced: concurrent claimers take disjoint work, and a process that lost its lease cannot record a result ([job store concurrency suite](../../packages/testing/integration/shared/jobStoreDifferentialConcurrency.ts), [workflow](../../packages/testing/integration/shared/workflowStoreDifferentialConcurrency.ts), [delivery](../../packages/testing/integration/shared/deliveryStoreDifferentialConcurrency.ts), [fencing contract](../../packages/testing/src/contracts/fencing.ts)). Execution is at-least-once: a crash after an effect and before the record repeats it, so effects need idempotency keys or `fencedEffects`.

`dispatchDueJobs` and `dispatchWorkflows` are single ticks; run them in [`runDispatchLoop`](../spec/execution.md#dispatch-loops-normative) with `jitter` so processes started together do not poll together, and `maxIdleIntervalMs` so idle ones poll less.

## CPU-heavy jobs

A handler that computes for seconds blocks every other job in the process, heartbeats included, so its lease can lapse while it works. On Node.js, `@xonava/adapters/node` runs that part on a worker thread. The parent keeps the claim, the heartbeat, the lease and the commit; the thread gets a task name and a copy of the input.

```ts
// tasks.ts, built to tasks.js: plain functions, no database and no framework context
export function render(input: { rows: string[] }, { signal, reportProgress }: { signal: AbortSignal; reportProgress: (value: unknown) => void }) {
  reportProgress(0)
  signal.throwIfAborted()
  return input.rows.join("\n")
}
```

```ts
import { createWorkerThreadPool, threadedJob } from "@xonava/adapters/node"

declare const loadRows: (tenantId: string | null) => Promise<string[]>
declare const storeFile: (jobId: string, content: string) => Promise<void>

const pool = await createWorkerThreadPool({
  module: new URL("./tasks.js", import.meta.url),
  size: 2,
  resourceLimits: { maxOldGenerationSizeMb: 256 },
})

export const execute = threadedJob({
  pool,
  task: "render",
  prepare: async (context) => ({ rows: await loadRows(context.tenantId) }),
  commit: async (context, content: string) => {
    await storeFile(context.jobId, content)
    return { success: true }
  },
})
```

Use `execute` in an ordinary job definition.

- **What crosses.** `prepare` runs in the parent, with the job's authority, and returns plain data: objects, arrays, primitives, `Date`, `RegExp`, `Map`, `Set`, `ArrayBuffer` and typed arrays. Functions, class instances, accessors, shared memory, the context and its authority are refused and the job fails. Do not put secrets or session tokens in the data.
- **Commit.** `commit` runs in the parent after the lease is verified again, as a fenced effect. A cancelled, timed-out or lost job is never committed. It is still at-least-once: make the write idempotent.
- **Cancellation.** A deadline, a lost lease or the shutdown deadline aborts the task's `signal`. After `stopGraceMs` (default 500 ms) the thread is terminated and replaced. The handler settles only once the task has stopped. Keep `stopGraceMs` below the dispatcher's `releaseGraceMs` (default 1 s), or a job interrupted by a shutdown keeps its claim until the lease lapses.
- **Failures.** A crash, `process.exit`, an unhandled rejection or an exhausted `resourceLimits` fails that one job as retryable and replaces the thread, with a growing delay while threads keep crashing. A task that throws fails the job (give the error `kind: "permanent"` to stop retries). The stored message carries no task data; `onError` receives the original error.
- **Capacity.** `size` threads run and `maxQueue` tasks wait (default `size`). Beyond that, or after `close()`, the job is released without spending an attempt and is due again after one lease duration. Keep the dispatcher's `concurrency` within `size + maxQueue`. Your own handler can do the same by throwing `JobCapacityError` before it has done anything.
- **Environment.** A thread sees no environment variables, arguments or Node flags. List the names it needs in `env`.
- **Shutdown.** `shutdown.register("threads", { stop: () => pool.close(), force: () => pool.terminate() })`.

Limits: Node.js only, not Cloudflare Workers (split the work into smaller jobs or workflow steps there). A thread is isolation from blocking, crashes and memory, not a security sandbox: task code runs with the process's file and network access, so run only your own code in it. Memory held outside the JavaScript heap (buffers) is not bounded by `maxOldGenerationSizeMb`. Node ignores `maxOldGenerationSizeMb` when the process runs with `--max-old-space-size` (also through `NODE_OPTIONS`), so the pool refuses to start with both: remove the flag, or omit `resourceLimits` and accept that one task can exhaust the process's memory. A thread inside a blocking native call is terminated when the call returns. Work a task leaves running after it returns is its own to clean up.

## Sizing pools and claim limits

Connections are the shared budget. Keep, for the whole fleet:

```
processes at peak × pool maximum  ≤  the database's connection limit − connections for migrations, administration and other clients
```

"At peak" includes the extra processes a rolling deployment runs beside the old ones.

Within one process:

- A request or job handler that is using the database holds at least one connection, a transaction for its whole length. `concurrency` (default 1) is how many claimed jobs of a tick run at once; add the in-flight requests if the process also serves HTTP.
- Claims, lease renewals and outcome writes need connections too, so a pool exactly equal to the number of handlers makes them queue. A renewal that cannot get a connection within half the lease counts as a lost lease.
- On MySQL, the watchdog that ends a timed-out or cancelled statement takes a second pooled connection ([limitations](../KNOWN-LIMITATIONS.md#operations-and-transactions)).
- Set your driver's connection acquisition timeout, so an exhausted pool fails instead of hanging.

For claims: keep `claimLimit` close to `concurrency`. A claim is a lease; work that waits behind slower work in the same batch for longer than `leaseDurationMs` is reported as `lease_lost` and claimed again, without spending an attempt ([reservation and start](../spec/execution.md#reservation-and-start-normative), [crash suite](../../packages/testing/crash/jobReserveStartSuite.ts)). A large `claimLimit` also keeps work from idle processes.

## Leases and clocks

- Whether a lease is **live** is judged on the database clock, so a skewed process cannot take or keep another's claim ([fencing](../spec/execution.md#fencing-normative)).
- Whether work is **due** is judged on the calling process's clock for jobs and schedules ([execution spec](../spec/execution.md#dispatch-retry-and-scheduling)), and retry times and cursor expiry are computed on it. A fast clock runs work early by its skew. Keep clocks synchronised (NTP).
- The job dispatcher renews a running claim every third of `leaseDurationMs`. Choose a lease longer than the worst pause of the process or the database: too short, and healthy work is taken over and repeated; too long, and work of a killed process waits that long. A [graceful shutdown](graceful-shutdown.md) does not wait for it.

## Overload protection

Turn it on when a process can accept more requests than its pool can serve, so that latency grows while requests queue for connections. [`createOverloadProtection`](../spec/resilience.md#overload-protection) refuses early with 503 and `Retry-After`: set `maxInFlight`, and give `databaseWaiting` (for node-postgres, `() => pool.waitingCount`) with `maxDatabaseWaiting`. It is **per process**: each has its own slots. It covers only the handlers you wrap, not job consumers. Quiet event streams need a heartbeat or must be left unwrapped. Health routes are never refused ([test](../../packages/adapters/src/http/__tests__/overloadProtection.test.ts)).

## Tenant fairness

Turn it on when tenants share a job queue and one tenant's backlog delays the others: [`DispatcherConfig.fairness`](../spec/execution.md#tenant-fairness-normative-opt-in). Do not turn it on if `priority` must be strict across tenants. Give every dispatcher of a queue the same `maxRunningPerTenant`, which the database enforces across processes. The ring position is per store instance, so a dispatcher restarted before it completes a turn can keep missing the tenants at its end. Workflow claims have no fairness ([suite](../../packages/testing/integration/shared/jobFairness.ts)).

## What is per process

| State | Effect with several processes |
| --- | --- |
| `InMemoryRateLimitStore` buckets | Limits multiply by the number of processes; reset on restart |
| `InMemoryCacheAdapter` payloads and generations | Not coherent; refused where coherence is required |
| Cache single-flight | Each process may resolve the same miss once ([limitations](../KNOWN-LIMITATIONS.md#cache-09)) |
| Overload slots and counters | Each process limits itself |
| Fairness ring position | Each dispatcher walks its own; the database still hands each job to one |
| Replica lag probe reuse (`lagProbeTtlMs`) | Each process probes and judges for itself |

## Rolling deployment checklist

1. Apply the migrations first; check they keep the running version working ([upgrading](upgrading.md)).
2. Deploy readers of a new format before writers of it: cursor keys, job and event payload versions. A job whose definition a worker does not have is deferred and dead-lettered after 24 hours by default; a workflow on an unregistered version is held until a worker registers it ([limitations](../KNOWN-LIMITATIONS.md#jobs-and-schedules)). Tagged cache entries may not be shared between versions ([limitations](../KNOWN-LIMITATIONS.md#cache-and-rate-limiting)).
3. Count the surge processes in the connection budget.
4. Run the [shutdown procedure](graceful-shutdown.md) in every process: both `signal` and `releaseSignal` on every dispatcher and runner.
5. Point the load balancer at the readiness route, and set `readinessDelayMs` longer than it takes to act on a failed check.
6. Give the orchestrator a kill deadline longer than the sum of the shutdown's stage limits.
7. Replace a few processes at a time, and wait for the new ones to report ready.
8. Watch shutdown reports that are not `clean`, `lease_lost` results, dead-letter counts, and `workflow.dispatch.version_deferred`.
