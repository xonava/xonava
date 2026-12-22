// The code of docs/guides/graceful-shutdown.md: typechecked here, and kept identical by documentationExamples.test.ts.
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
