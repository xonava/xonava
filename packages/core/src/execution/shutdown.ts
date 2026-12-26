import { ConfigurationError } from "../domain/errors"
import type { HealthPort } from "../health/health"
import { createTelemetryLogger, type TelemetryPort } from "../telemetry/telemetry"
import { collectUnsettled, type UnsettledWork } from "./release"
import { MAX_TIMER_DELAY_MS } from "./types"

const DEFAULT_DRAIN_TIMEOUT_MS = 20_000
const DEFAULT_STEP_TIMEOUT_MS = 5_000

/**
 * One process's shutdown, in stages (docs/spec/execution.md, "Shutdown"): report not ready, stop taking new work, let what is
 * running finish, release what is still running at the deadline, flush, close, report. Runtime-neutral: it installs no signal
 * handler and never exits. `@xonava/adapters/node` adds both for a Node process that asks for them.
 */

export type ShutdownStageName = "readiness" | "drain" | "release" | "flush" | "close"
export type ShutdownStageOutcome = "completed" | "failed" | "timed_out" | "skipped"

/** Something that takes or runs work: an HTTP server, a dispatch loop, a relay. */
export interface ShutdownParticipant {
  /** Stops taking new work, and resolves when what it was running has finished. */
  readonly stop: () => unknown
  /** Called at the drain deadline if `stop` has not resolved: cut the rest off (for a server, close its connections). */
  readonly force?: () => unknown
}

/** A flush or close action. `signal` aborts at the stage's time limit. */
export interface ShutdownStep {
  readonly name: string
  readonly run: (signal: AbortSignal) => unknown
}

export interface ShutdownOptions {
  /** How long to go on serving after reporting not ready, so the load balancer stops sending requests. Default 0. */
  readonly readinessDelayMs?: number
  /** How long running work and requests may take to finish. Default 20000. */
  readonly drainTimeoutMs?: number
  /** How long interrupted work has to release its claims. Default 5000. */
  readonly releaseTimeoutMs?: number
  /** Default 5000. */
  readonly flushTimeoutMs?: number
  /** Default 5000. */
  readonly closeTimeoutMs?: number
  /** Telemetry exporters and log transports, run together after the work has ended. */
  readonly flush?: readonly ShutdownStep[]
  /** Connection pools and clients, run one after another in this order, last. */
  readonly close?: readonly ShutdownStep[]
  readonly telemetry?: TelemetryPort
}

export interface ShutdownFailure {
  readonly name: string
  readonly error: string
}

export interface ShutdownStageReport {
  readonly stage: ShutdownStageName
  readonly outcome: ShutdownStageOutcome
  readonly durationMs: number
  readonly failures: readonly ShutdownFailure[]
  /** Participants or steps still unfinished when the stage ended. */
  readonly unfinished: readonly string[]
}

export interface ShutdownReport {
  /** Everything finished on its own: nothing was interrupted, failed or left running, and no forced exit was asked for. */
  readonly clean: boolean
  /** Nothing failed or was left running: work interrupted at the deadline counts, as long as it was released. Not forced. */
  readonly ok: boolean
  readonly forced: boolean
  /** Claimed work whose handler ignored its signal: still running, its claim left to lapse. Empty with `releaseUnsettled`. */
  readonly unsettled: readonly UnsettledWork[]
  readonly durationMs: number
  readonly stages: readonly ShutdownStageReport[]
}

export interface ShutdownCoordinator {
  /** Aborts when new work must stop. Pass it to dispatch loops and runners as `signal`. */
  readonly signal: AbortSignal
  /** Aborts at the drain deadline. Pass it to dispatchers and runners as `releaseSignal`. */
  readonly releaseSignal: AbortSignal
  /** True from the start of the shutdown: report not ready. Liveness is unaffected. */
  readonly stopping: boolean
  /** A health port whose readiness fails once the shutdown starts, to aggregate with the application's own. */
  readonly health: HealthPort
  register(name: string, participant: ShutdownParticipant): void
  /** Waits for work that ends by itself on `signal`, such as `runDispatchLoop(...)`. */
  track(name: string, work: Promise<unknown>): void
  /** Starts the shutdown. Every call returns the same report; it never rejects. */
  run(): Promise<ShutdownReport>
  /** Skips the waiting: releases running work now. Starts the shutdown if it has not started. */
  force(): Promise<ShutdownReport>
}

interface Task {
  readonly name: string
  readonly done: Promise<void>
  settled: boolean
  failure: string | undefined
}

function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
}

function startTask(name: string, work: () => unknown): Task {
  const task = { name, settled: false, failure: undefined } as { -readonly [K in keyof Task]: Task[K] }
  task.done = new Promise((resolve) => resolve(work())).then(
    () => { task.settled = true },
    (error: unknown) => { task.settled = true; task.failure = describe(error) },
  )
  return task
}

function limit(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_TIMER_DELAY_MS) throw new ConfigurationError(`Shutdown ${name} must be an integer from 0 to ${MAX_TIMER_DELAY_MS}. Fix: pass a whole number of milliseconds, or remove it.`)
  return value
}

/** Waits for the tasks, at most `ms`, or until `interrupt` aborts. The timer keeps the process alive and is always cleared. */
async function settleWithin(tasks: readonly Task[], ms: number, interrupt?: AbortSignal): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let interrupted = (): void => {}
  const cut = new Promise<void>((resolve) => {
    interrupted = resolve
    if (interrupt?.aborted) resolve()
    else {
      interrupt?.addEventListener("abort", interrupted, { once: true })
      timer = setTimeout(resolve, ms)
    }
  })
  await Promise.race([Promise.all(tasks.map((task) => task.done)), cut])
  clearTimeout(timer)
  interrupt?.removeEventListener("abort", interrupted)
}

export function createShutdownCoordinator(options: ShutdownOptions = {}): ShutdownCoordinator {
  const readinessDelayMs = limit("readinessDelayMs", options.readinessDelayMs ?? 0)
  const drainTimeoutMs = limit("drainTimeoutMs", options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS)
  const releaseTimeoutMs = limit("releaseTimeoutMs", options.releaseTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS)
  const flushTimeoutMs = limit("flushTimeoutMs", options.flushTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS)
  const closeTimeoutMs = limit("closeTimeoutMs", options.closeTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS)
  const stop = new AbortController()
  const release = new AbortController()
  const forced = new AbortController()
  const abandoned = collectUnsettled(release.signal)
  const participants: { readonly name: string; readonly participant: ShutdownParticipant }[] = []
  const names = new Set<string>()
  const log = createTelemetryLogger(options.telemetry, "execution.shutdown", () => new Date())
  let report: Promise<ShutdownReport> | undefined

  const register = (name: string, participant: ShutdownParticipant): void => {
    // A late registration would never be stopped or waited for.
    if (report !== undefined) throw new ConfigurationError(`Shutdown has started, so ${name} cannot be registered. Fix: register every participant when the process starts.`)
    if (names.has(name)) throw new ConfigurationError(`Shutdown already has a participant named ${name}. Fix: give each one its own name.`)
    if (typeof participant.stop !== "function") throw new ConfigurationError(`Shutdown participant ${name} needs a stop function. Fix: pass { stop }.`)
    names.add(name)
    participants.push({ name, participant })
  }

  const stageReport = (stage: ShutdownStageName, startedAt: number, tasks: readonly Task[]): ShutdownStageReport => {
    const failures = tasks.flatMap((task) => task.failure === undefined ? [] : [{ name: task.name, error: task.failure }])
    const unfinished = tasks.filter((task) => !task.settled).map((task) => task.name)
    const outcome: ShutdownStageOutcome = unfinished.length > 0 ? "timed_out" : failures.length > 0 ? "failed" : "completed"
    const entry = { stage, outcome, durationMs: Date.now() - startedAt, failures, unfinished }
    if (outcome !== "completed") log.warn("Shutdown stage did not complete", { stage, outcome, unfinished: unfinished.join(","), failed: failures.map((failure) => failure.name).join(",") })
    return entry
  }
  const skipped = (stage: ShutdownStageName): ShutdownStageReport => ({ stage, outcome: "skipped", durationMs: 0, failures: [], unfinished: [] })

  const execute = async (): Promise<ShutdownReport> => {
    const startedAt = Date.now()
    const stages: ShutdownStageReport[] = []
    log.info("Shutdown started", { readinessDelayMs, drainTimeoutMs })

    if (readinessDelayMs === 0) stages.push(skipped("readiness"))
    else {
      const delay = startTask("readiness delay", () => new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, readinessDelayMs)
        forced.signal.addEventListener("abort", () => { clearTimeout(timer); resolve() }, { once: true })
        if (forced.signal.aborted) { clearTimeout(timer); resolve() }
      }))
      const at = Date.now()
      await delay.done
      stages.push(stageReport("readiness", at, [delay]))
    }

    let at = Date.now()
    stop.abort(new Error("Shutting down"))
    const running = participants.map(({ name, participant }) => ({ participant, task: startTask(name, () => participant.stop()) }))
    const work = running.map((entry) => entry.task)
    await settleWithin(work, drainTimeoutMs, forced.signal)
    stages.push(stageReport("drain", at, work))

    const late = running.filter((entry) => !entry.task.settled)
    // Aborted even when everything registered has finished: a runner the application did not register is still told to let go.
    release.abort(new Error("Shutdown deadline reached"))
    if (late.length === 0) stages.push(skipped("release"))
    else {
      at = Date.now()
      const cuts = late.flatMap(({ participant, task }) => participant.force ? [startTask(`${task.name} (force)`, () => participant.force!())] : [])
      const waiting = [...late.map((entry) => entry.task), ...cuts]
      await settleWithin(waiting, releaseTimeoutMs)
      stages.push(stageReport("release", at, waiting))
    }

    const flushStage = options.flush ?? []
    if (flushStage.length === 0) stages.push(skipped("flush"))
    else {
      at = Date.now()
      const controller = new AbortController()
      const flushes = flushStage.map((step) => startTask(step.name, () => step.run(controller.signal)))
      await settleWithin(flushes, flushTimeoutMs)
      stages.push(stageReport("flush", at, flushes))
      controller.abort(new Error("Shutdown flush time limit reached"))
    }

    const closeStage = options.close ?? []
    if (closeStage.length === 0) stages.push(skipped("close"))
    else {
      at = Date.now()
      const controller = new AbortController()
      const closes: Task[] = []
      // In order, sharing the stage's time: a step that hangs is left behind at its share, so later ones still run.
      for (const [index, step] of closeStage.entries()) {
        const task = startTask(step.name, () => step.run(controller.signal))
        closes.push(task)
        const left = Math.max(0, closeTimeoutMs - (Date.now() - at))
        await settleWithin([task], Math.ceil(left / (closeStage.length - index)))
      }
      stages.push(stageReport("close", at, closes))
      controller.abort(new Error("Shutdown close time limit reached"))
    }

    const passed = (stage: ShutdownStageReport): boolean => stage.outcome === "completed" || stage.outcome === "skipped"
    const unsettled = [...abandoned]
    const settled = !forced.signal.aborted && unsettled.length === 0
    const clean = settled && stages.every(passed)
    // A drain that ran out of time is made good by a release that completed.
    const ok = settled && stages.every((stage) => stage.stage === "drain" ? stage.failures.length === 0 : passed(stage))
    const result: ShutdownReport = { clean, ok, forced: forced.signal.aborted, unsettled, durationMs: Date.now() - startedAt, stages }
    if (unsettled.length > 0) log.warn("Shutdown left work running", { unsettled: unsettled.map((work) => `${work.kind}:${work.type ?? ""}:${work.id}`).join(",") })
    log.info("Shutdown finished", { clean, ok, forced: result.forced, durationMs: result.durationMs })
    return result
  }

  const run = (): Promise<ShutdownReport> => report ??= Promise.resolve().then(execute)

  return {
    signal: stop.signal,
    releaseSignal: release.signal,
    get stopping() { return report !== undefined },
    health: {
      checkLiveness: async () => [],
      checkReadiness: async () => [{ key: "shutdown", status: report === undefined ? "healthy" : "unhealthy", critical: true, checkedAt: new Date() }],
    },
    register,
    track: (name, work) => {
      // Observed at once, so a loop that fails early is reported at shutdown instead of surfacing as unhandled.
      work.catch(() => undefined)
      register(name, { stop: () => work })
    },
    run,
    force: () => {
      const result = run()
      forced.abort(new Error("Forced shutdown"))
      return result
    },
  }
}
