# Graceful shutdown

One procedure for ending a process without dropping requests or leaving work waiting for leases to expire. What it guarantees is in the [specification](../spec/execution.md#shutdown-normative-opt-in).

## The procedure

1. The process is told to stop (`SIGTERM`).
2. It reports **not ready** and goes on serving while the load balancer notices.
3. It stops accepting connections and claiming work.
4. Requests and claimed work run on, up to the drain deadline.
5. What is still running is aborted. Work that stops has its claim released, so another process takes it at once; work that ignores its signal keeps its claim until the lease lapses.
6. Telemetry is flushed, pools are closed, and the process exits by itself.

## Wiring it, in Node

```ts
import { createServer } from "node:http"
import { aggregateHealth } from "@xonava/core/health"
import { createShutdownCoordinator, dispatchDueJobs, runDispatchLoop, type DispatcherConfig } from "@xonava/core/execution"
import { installShutdownSignals, registerHttpServer } from "@xonava/adapters/node"

declare const jobs: DispatcherConfig
declare const pool: { end(): Promise<void> }
declare const telemetry: { forceFlush(): Promise<void> }
declare const serve: Parameters<typeof createServer>[1]

const shutdown = createShutdownCoordinator({
  readinessDelayMs: 5_000,
  drainTimeoutMs: 20_000,
  flush: [{ name: "telemetry", run: () => telemetry.forceFlush() }],
  close: [{ name: "database", run: () => pool.end() }],
})

const server = createServer(serve)
registerHttpServer(shutdown, server)

shutdown.track("jobs", runDispatchLoop({
  signal: shutdown.signal,
  pollIntervalMs: 250,
  tick: () => dispatchDueJobs({ ...jobs, signal: shutdown.signal, releaseSignal: shutdown.releaseSignal }),
}))

// The readiness route: unhealthy from the moment the shutdown starts. Add your own components.
export const readiness = async () => aggregateHealth([], await shutdown.health.checkReadiness())

installShutdownSignals(shutdown)
server.listen(3000)
```

- Pass **both** signals to every dispatcher and runner: `dispatchWorkflows`, `materializeDueSchedules`, `deliverOutboxMessage` and `consumeInboxMessage` take the same two options. A runner given only `signal` behaves as before: unstarted claims wait for their leases.
- `shutdown.track` waits for a loop that ends on `shutdown.signal`. For anything else use `shutdown.register(name, { stop, force })`: `stop` stops taking work and resolves when the running work has finished, `force` cuts it off at the deadline. The idempotency finalizer service is `register("finalizer", { stop: () => service.stop() })`.
- Express and Fastify run on a `node:http` server: register that server (`app.listen()`'s return value, or Fastify's `app.server`).
- Upgraded connections (WebSocket) are not tracked by Node. [Live connections](live-updates.md) register their own participant (`live.register(shutdown)`); close other sockets in a participant of your own.
- **Handlers must honour their signal.** One that ignores it is never handed to another process while it runs. Its claim lapses with its lease and the attempt is spent, so a job that ignores its signal and outlasts several deployments in a row can reach the dead-letter queue. `report.unsettled` names such work. Pass `context.signal` to what the handler awaits, or raise `drainTimeoutMs` above its usual duration. `releaseUnsettled: true` on a dispatcher or runner hands it over at once instead: only for handlers that may safely run twice at the same time.
- Keep `leaseDurationMs` well above `releaseGraceMs + flushTimeoutMs + closeTimeoutMs + exitAfterMs`. A handler that ignores its signal can live that long after its last renewal, and only the lease keeps another process away from its work meanwhile.
- A second signal forces the exit: the waiting is skipped, running work is released, and the process is ended after `forceExitMs` (default 2 s).
- After the report the process should exit by itself. If a handle you did not list in `close` keeps it alive, it is ended after `exitAfterMs` (default 10 s).
- The exit code is 0 when `report.ok`, else 1. Log the report (`onReport`) and look at `stages` when it is not `clean`.

## Choosing the times

The orchestrator's kill deadline (Kubernetes `terminationGracePeriodSeconds`) MUST exceed `readinessDelayMs + drainTimeoutMs + releaseTimeoutMs + flushTimeoutMs + closeTimeoutMs`, or the process is killed mid-release and leases expire as after a crash. Make `readinessDelayMs` longer than the load balancer takes to act on a failed readiness check (its interval times its failure threshold). Make `drainTimeoutMs` longer than your slowest normal request and job; work that routinely exceeds it is restarted on every deployment and, although it is never dead-lettered for that, may never finish. Save progress with job checkpoints if it is long.

## Cloudflare Workers

There is no process to drain: see [the specification](../spec/execution.md#shutdown-normative-opt-in). Lease expiry recovers unfinished claims.

## What shows it works

[`crash/gracefulShutdownSuite.ts`](../../packages/testing/crash/gracefulShutdownSuite.ts) signals real child processes on PostgreSQL and MySQL while they serve requests and run jobs, and checks the same with `SIGKILL` for contrast.
