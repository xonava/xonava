/**
 * Child process of the graceful shutdown suites (bundled like jobReserveWorker.ts): an HTTP server and a job dispatch loop
 * over the real job store, wired the way the guide wires an application. The parent signals it and reads its stdout.
 */
import { createServer } from "node:http"
import { createJobRegistry, createShutdownCoordinator, dispatchDueJobs, runDispatchLoop, type JobStore } from "@xonava/core/execution"
import { installShutdownSignals, registerHttpServer } from "@xonava/adapters/node"
import { openMySqlReserveStartFixture } from "../integration/mysql/reserveStartFixture.js"
import { openPgReserveStartFixture } from "../integration/pg/reserveStartFixture.js"

const [dialect, database, workerId, mode, leaseMs, drainMs] = process.argv.slice(2) as [string, string, string, "hang" | "finish" | "ignore" | "handover", string, string]

const say = (line: string): void => { process.stdout.write(`${line}\n`) }

async function open(): Promise<{ store: JobStore; complete: (jobId: string) => Promise<void>; close: () => Promise<void> }> {
  if (dialect === "pg") {
    const fixture = openPgReserveStartFixture("required")
    return { store: fixture.store, complete: async (id) => { await fixture.pool.query("INSERT INTO rs_jobs.completions(job_id, worker_id) VALUES ($1, $2)", [id, workerId]) }, close: () => fixture.close() }
  }
  const fixture = openMySqlReserveStartFixture("required", database)
  return { store: fixture.store, complete: async (id) => { await fixture.pool.query("INSERT INTO completions(job_id, worker_id) VALUES (?, ?)", [id, workerId]) }, close: () => fixture.close() }
}

// "ignore" and "handover" run a long handler that never looks at its signal; "handover" releases it all the same.
const stubborn = mode === "ignore" || mode === "handover"

const db = await open()
const registry = createJobRegistry()
const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  const timer = setTimeout(resolve, ms)
  signal?.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason) }, { once: true })
})
registry.register({
  type: "shutdown.work", version: 1, scope: "system", maxAttempts: 2, retryDelayMs: 10, retryBackoffMultiplier: 1,
  decodePayload: (input) => input as { ms: number; long: boolean },
  execute: async (context) => {
    const payload = context.payload as { ms: number; long: boolean }
    say(`STARTED ${context.jobId} ${payload.long ? "long" : "short"}`)
    // A long job in a "hang" worker outlasts any drain deadline; elsewhere it is as quick as a short one.
    await sleep(payload.long && mode !== "finish" ? 120_000 : payload.ms, stubborn ? undefined : context.signal)
    await db.complete(context.jobId)
    return { success: true }
  },
})

const shutdown = createShutdownCoordinator({
  readinessDelayMs: 400,
  drainTimeoutMs: Number(drainMs),
  releaseTimeoutMs: 5_000,
  close: [{ name: "database", run: () => db.close() }],
})

const server = createServer((request, response) => {
  void (async () => {
    if (request.url === "/ready") {
      const [component] = await shutdown.health.checkReadiness()
      response.statusCode = component!.status === "healthy" ? 200 : 503
      return void response.end(component!.status)
    }
    if (request.url === "/slow") {
      say("REQUEST")
      await sleep(900)
      return void response.end("finished")
    }
    response.end("ok")
  })()
})
server.keepAliveTimeout = 60_000
registerHttpServer(shutdown, server)

shutdown.track("jobs", runDispatchLoop({
  signal: shutdown.signal,
  pollIntervalMs: 50,
  onError: (error) => say(`TICK-ERROR ${String(error)}`),
  tick: () => dispatchDueJobs({
    store: db.store, registry, workerId, leaseDurationMs: Number(leaseMs), claimLimit: 6, concurrency: 3, requester: { scope: "system" },
    signal: shutdown.signal, releaseSignal: shutdown.releaseSignal, releaseGraceMs: 500, releaseUnsettled: mode === "handover",
  }),
}))

// exitAfterMs is far beyond the parent's patience, so an exit it sees is the process ending by itself. A stubborn handler keeps
// the process alive, so there the exit is the helper's; "handover" lingers, to let the parent see both processes at work.
installShutdownSignals(shutdown, { exitAfterMs: mode === "ignore" ? 500 : mode === "handover" ? 5_000 : 600_000, onReport: (report) => say(`REPORT ${JSON.stringify(report)}`) })
server.listen(0, "127.0.0.1", () => say(`LISTENING ${(server.address() as { port: number }).port}`))
