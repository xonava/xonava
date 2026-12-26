/**
 * The Node process half of graceful shutdown (docs/spec/execution.md, "Shutdown"): an HTTP server as a participant of the
 * core coordinator, and signal handlers for an application that asks for them. Importing this module installs nothing.
 * Cloudflare Workers and other hosts without a process to drain do not use it.
 */
import type { IncomingMessage, Server, ServerResponse } from "node:http"
import { ConfigurationError } from "@xonava/core/domain"
import type { ShutdownCoordinator, ShutdownReport } from "@xonava/core/execution"

const DEFAULT_FORCE_EXIT_MS = 2_000
const DEFAULT_EXIT_AFTER_MS = 10_000

/**
 * Registers a `node:http` (or `node:https`) server, including the one under Express or Fastify (`app.server`). Once the
 * shutdown starts every response asks its client to close the connection, so keep-alive clients move to another process
 * while this one is still listening. At the stop stage the server stops accepting connections, idle ones are closed, and
 * requests under way complete. At the drain deadline the remaining connections are destroyed, which aborts their requests'
 * signals. Upgraded connections (WebSocket) are not tracked by Node and are the application's to close.
 */
export function registerHttpServer(shutdown: ShutdownCoordinator, server: Server, name = "http"): void {
  const responses = new Set<ServerResponse>()
  let closing = false
  const closeAfterwards = (response: ServerResponse): void => {
    if (!response.headersSent) response.setHeader("connection", "close")
  }
  // A response whose headers had already left cannot ask: its connection is closed once it is idle.
  const closeIdle = (): void => { if (closing) setImmediate(() => server.closeIdleConnections()) }
  const track = (_request: IncomingMessage, response: ServerResponse): void => {
    responses.add(response)
    response.once("close", () => { responses.delete(response); closeIdle() })
    if (shutdown.stopping) closeAfterwards(response)
  }
  shutdown.register(name, {
    stop: () => new Promise<void>((resolve, reject) => {
      closing = true
      for (const response of responses) closeAfterwards(response)
      server.close((error?: Error & { code?: string }) => error && error.code !== "ERR_SERVER_NOT_RUNNING" ? reject(error) : resolve())
      server.closeIdleConnections()
    }),
    force: () => server.closeAllConnections(),
  })
  // Before the application's own listener, so the header is set before anything is written.
  server.prependListener("request", track)
}

/** The parts of `process` the signal handlers use. */
export interface ShutdownProcess {
  on(signal: NodeJS.Signals, listener: () => void): unknown
  off(signal: NodeJS.Signals, listener: () => void): unknown
  exit(code?: number): unknown
  exitCode?: number | string | null | undefined
}

export interface ShutdownSignalOptions {
  /** Default `SIGTERM` and `SIGINT`. */
  readonly signals?: readonly NodeJS.Signals[]
  /** How long after a second signal the process is ended, whatever is still running. Default 2000. */
  readonly forceExitMs?: number
  /**
   * How long after the report the process may take to exit by itself before it is ended. A handle the application left open
   * (a pool not listed in `close`) would otherwise keep it alive. Default 10000.
   */
  readonly exitAfterMs?: number
  readonly onReport?: (report: ShutdownReport) => void
  /** Default `process`. */
  readonly process?: ShutdownProcess
}

/**
 * Runs the shutdown on the first signal and forces it on the second. When it ends, `exitCode` is 0 if everything finished or
 * was released and 1 otherwise, and the process is left to exit by itself. Returns a function that removes the handlers.
 */
export function installShutdownSignals(shutdown: ShutdownCoordinator, options: ShutdownSignalOptions = {}): () => void {
  const target: ShutdownProcess = options.process ?? process
  const forceExitMs = options.forceExitMs ?? DEFAULT_FORCE_EXIT_MS
  const exitAfterMs = options.exitAfterMs ?? DEFAULT_EXIT_AFTER_MS
  for (const [name, value] of [["forceExitMs", forceExitMs], ["exitAfterMs", exitAfterMs]] as const) {
    if (!Number.isSafeInteger(value) || value < 0 || value > 2_147_483_647) throw new ConfigurationError(`Shutdown ${name} must be a whole number of milliseconds from 0 to 2147483647. Fix: pass a valid ${name}, or remove it.`)
  }
  // Unreferenced: these timers end a process that something else keeps alive, and never keep it alive themselves.
  const exitLater = (ms: number): void => { setTimeout(() => target.exit(target.exitCode === undefined || target.exitCode === null ? 1 : Number(target.exitCode)), ms).unref() }
  let received = 0
  const onSignal = (): void => {
    received++
    if (received === 2) {
      void shutdown.force()
      exitLater(forceExitMs)
      return
    }
    if (received > 2) return void target.exit(1)
    void shutdown.run().then((report) => {
      // A failure code the application already set is kept.
      if (!report.ok) target.exitCode = 1
      else target.exitCode ??= 0
      try { options.onReport?.(report) } catch { /* a throwing observer must not stop the exit */ }
      exitLater(exitAfterMs)
    })
  }
  const signals = options.signals ?? ["SIGTERM", "SIGINT"]
  for (const signal of signals) target.on(signal, onSignal)
  return () => { for (const signal of signals) target.off(signal, onSignal) }
}

export * from "./webhookTransport"
export * from "./workerThreads"
