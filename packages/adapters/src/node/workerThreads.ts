/**
 * CPU-heavy job work on a worker thread (docs/guides/scaling.md, "CPU-heavy jobs"). The parent keeps the claim, the
 * heartbeat, the lease and the commit; a thread receives a task name and a copy of the input, and nothing else. This is
 * isolation from blocking, crashes and memory exhaustion, not a security sandbox. Node.js only.
 */
import { MessageChannel, Worker, type MessagePort, type ResourceLimits } from "node:worker_threads"
import { ConfigurationError, settingsWithDefaults, type SettingRules } from "@xonava/core/domain"
import { JobCapacityError, type JobExecution, type JobResult } from "@xonava/core/execution"

/** What a task in the thread module receives after its input: `export async function name(input, context)`. */
export interface ThreadTaskContext {
  readonly signal: AbortSignal
  readonly reportProgress: (value: unknown) => void
}

export type ThreadFailureReason = "input" | "output" | "task" | "crash" | "out_of_memory" | "cancelled"

/** Why a thread task gave no result. The message never carries the input, the output or the task's own error text. */
export class ThreadJobError extends Error {
  override readonly name = "ThreadJobError"
  constructor(message: string, readonly reason: ThreadFailureReason, readonly kind: "retryable" | "permanent" = "retryable") {
    super(message)
  }
}

export interface WorkerThreadPoolOptions {
  /** The ES module of task functions, for example `new URL("./tasks.js", import.meta.url)`. */
  readonly module: URL
  /** Threads kept running, 1 to 64. */
  readonly size: number
  /** Tasks that may wait for a thread, 0 to 10000. Default `size`. */
  readonly maxQueue?: number
  /**
   * Node's per-thread memory limits, for example `{ maxOldGenerationSizeMb: 256 }`. Node ignores them when the process
   * runs with a heap flag such as `--max-old-space-size`; the pool then refuses to start.
   */
  readonly resourceLimits?: ResourceLimits
  /** How long an aborted task has to stop before its thread is terminated. Default 500, at most 60000. */
  readonly stopGraceMs?: number
  /** The wait before a thread that crashed twice in a row is replaced. It doubles with each further crash. Default 100. */
  readonly baseDelayMs?: number
  /** The longest wait before a crashed thread is replaced. Default 30000. */
  readonly maxDelayMs?: number
  /** Names of the environment variables a thread may see. Default none. */
  readonly env?: readonly string[]
  /** The unsanitized failure, for the application's own log. It may contain data the task was working on. */
  readonly onError?: (error: unknown, failure: { readonly task: string | undefined; readonly reason: ThreadFailureReason }) => void
}

export interface ThreadRunOptions {
  readonly signal?: AbortSignal
  readonly onProgress?: (value: unknown) => void
}

export interface WorkerThreadPool {
  /** The functions the module exports: the only names `run` accepts. */
  readonly tasks: readonly string[]
  /** Threads that have not exited. */
  readonly threads: number
  /** Runs one task. Settles only once the task has stopped running, whether it returned or its thread was terminated. */
  run(task: string, input: unknown, options?: ThreadRunOptions): Promise<unknown>
  /** Takes no new task, lets running and waiting ones finish, then ends the threads. */
  close(): Promise<void>
  /** Takes no new task, hands waiting ones back and stops running ones (abort, `stopGraceMs`, terminate). */
  terminate(): Promise<void>
}

// Plain CommonJS source rather than a second file: it runs unchanged from `src` and from `dist`.
const THREAD_SOURCE = `
"use strict"
const { workerData, resourceLimits } = require("node:worker_threads")
const heapMb = require("node:v8").getHeapStatistics().heap_size_limit / 1048576
const port = workerData.port
import(workerData.module).then((tasks) => {
  let current
  port.on("message", async (message) => {
    if (message.type === "abort") { if (current && current.id === message.id) current.controller.abort(); return }
    const { id } = message
    const controller = new AbortController()
    current = { id, controller }
    const reportProgress = (value) => port.postMessage({ type: "progress", id, value })
    let output
    try {
      output = await tasks[message.task](message.input, Object.freeze({ signal: controller.signal, reportProgress }))
    } catch (error) {
      const failure = { type: "failed", id, name: String(error && error.name), permanent: Boolean(error && error.kind === "permanent") }
      try { port.postMessage({ ...failure, error }) } catch { port.postMessage(failure) }
      return
    }
    try { port.postMessage({ type: "done", id, output }) } catch (error) { port.postMessage({ type: "unsendable", id, error: String(error) }) }
  })
  port.postMessage({ type: "ready", heapMb, youngMb: resourceLimits.maxYoungGenerationSizeMb, tasks: Object.keys(tasks).filter((name) => typeof tasks[name] === "function") })
})
`

type PoolTimings = Required<Pick<WorkerThreadPoolOptions, "stopGraceMs" | "baseDelayMs" | "maxDelayMs">>
export const WORKER_THREAD_POOL_RULES: SettingRules<PoolTimings> = Object.freeze({
  stopGraceMs: { default: 500, min: 0, max: 60_000 }, baseDelayMs: { default: 100, min: 10, max: 60_000 }, maxDelayMs: { default: 30_000, min: 100, max: 3_600_000 },
})

/** Refuses what would not arrive in the thread as it was written: functions, class instances, accessors, shared memory. */
function assertPlainData(value: unknown, forbidden: ReadonlySet<unknown>, path = "input", seen = new Set<unknown>()): void {
  const refuse = (what: string): never => {
    throw new ThreadJobError(`Thread ${path} is ${what}. Fix: return plain data from prepare (objects, arrays, primitives, Date, Map, Set, typed arrays), never a context, session, client or secret.`, "input", "permanent")
  }
  if (typeof value === "function" || typeof value === "symbol") refuse(`a ${typeof value}`)
  if (typeof value !== "object" || value === null || seen.has(value)) return
  seen.add(value)
  if (forbidden.has(value)) refuse("the job context or its authority")
  if (ArrayBuffer.isView(value)) return value.buffer instanceof ArrayBuffer ? undefined : refuse("shared memory")
  const prototype: unknown = Object.getPrototypeOf(value)
  if (value instanceof Map || value instanceof Set) {
    let index = 0
    for (const entry of value) assertPlainData(entry, forbidden, `${path}[${index++}]`, seen)
    return
  }
  if (prototype === Date.prototype || prototype === RegExp.prototype || prototype === ArrayBuffer.prototype) return
  if (prototype !== Object.prototype && prototype !== Array.prototype && prototype !== null) refuse("a class instance")
  for (const key of Reflect.ownKeys(value)) {
    const property = Object.getOwnPropertyDescriptor(value, key)!
    if (typeof key === "symbol") refuse("keyed by a symbol")
    if (!("value" in property)) refuse("an accessor property")
    assertPlainData(property.value, forbidden, `${path}.${String(key)}`, seen)
  }
}

function copyInput(input: unknown): unknown {
  assertPlainData(input, new Set())
  try {
    return structuredClone(input)
  } catch {
    throw new ThreadJobError("Thread input cannot be copied to a thread. Fix: return plain data from prepare.", "input", "permanent")
  }
}

interface Task {
  readonly id: number
  readonly name: string
  readonly input: unknown
  readonly options: ThreadRunOptions
  readonly resolve: (output: unknown) => void
  readonly reject: (error: Error) => void
  stopped?: Error
  timer?: ReturnType<typeof setTimeout>
  onAbort?: () => void
}

interface Thread {
  readonly worker: Worker
  readonly port: MessagePort
  readonly exited: Promise<void>
  ready: boolean
  task?: Task | undefined
  failure?: unknown
  /** Set when the pool ended the thread itself, so its exit is not counted as a crash. */
  ending?: boolean
}

function integer(name: string, value: number, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new ConfigurationError(`Worker thread pool ${name} must be an integer from ${min} to ${max}. Fix: pass a value in that range.`)
  return value
}

/** Starts the threads and reads the module's task names; rejects when the module cannot be loaded or exports no function. */
export async function createWorkerThreadPool(options: WorkerThreadPoolOptions): Promise<WorkerThreadPool> {
  if (!(options.module instanceof URL) || options.module.protocol !== "file:") throw new ConfigurationError("Worker thread pool module must be a file: URL. Fix: pass new URL(\"./tasks.js\", import.meta.url).")
  const size = integer("size", options.size, 1, 64)
  const maxQueue = integer("maxQueue", options.maxQueue ?? size, 0, 10_000)
  const { stopGraceMs, baseDelayMs, maxDelayMs } = settingsWithDefaults("Worker thread pool", WORKER_THREAD_POOL_RULES, { stopGraceMs: options.stopGraceMs, baseDelayMs: options.baseDelayMs, maxDelayMs: options.maxDelayMs }) as PoolTimings
  if (baseDelayMs > maxDelayMs) throw new ConfigurationError(`Worker thread pool baseDelayMs is ${baseDelayMs}, more than maxDelayMs ${maxDelayMs}. Fix: raise maxDelayMs or lower baseDelayMs.`)
  const moduleUrl = options.module.href
  const envNames = [...(options.env ?? [])]
  if (envNames.some((name) => typeof name !== "string" || name.length === 0)) throw new ConfigurationError("Worker thread pool env must list variable names. Fix: pass names such as \"TZ\".")

  const threads = new Set<Thread>()
  const queue: Task[] = []
  const respawns = new Set<ReturnType<typeof setTimeout>>()
  let tasks: readonly string[] = []
  let crashes = 0
  let nextId = 0
  let started = false
  let ignoredLimitMb: number | undefined
  let closing: Promise<void> | undefined
  let drained: (() => void) | undefined

  const report = (error: unknown, task: string | undefined, reason: ThreadFailureReason): void => {
    // Observational: a logger that throws must not take the pool down from inside an event handler.
    try { options.onError?.(error, { task, reason }) } catch { /* ignored */ }
  }

  const settle = (task: Task, outcome: { readonly output: unknown } | { readonly error: Error }): void => {
    clearTimeout(task.timer)
    if (task.onAbort) task.options.signal?.removeEventListener("abort", task.onAbort)
    // A stopped task's result is discarded whatever it was: it is never committed.
    if (task.stopped) task.reject(task.stopped)
    else if ("error" in outcome) task.reject(outcome.error)
    else task.resolve(outcome.output)
  }

  const end = (thread: Thread): void => {
    thread.ending = true
    void thread.worker.terminate()
  }

  const stop = (task: Task, error: Error): void => {
    if (task.stopped) return
    task.stopped = error
    const waiting = queue.indexOf(task)
    if (waiting >= 0) {
      queue.splice(waiting, 1)
      settle(task, { error })
      finishIfDrained()
      return
    }
    for (const thread of threads) {
      if (thread.task !== task) continue
      thread.port.postMessage({ type: "abort", id: task.id })
      task.timer = setTimeout(() => end(thread), stopGraceMs)
    }
  }

  const idle = (): Thread | undefined => [...threads].find((thread) => thread.ready && !thread.ending && !thread.task)

  const dispatch = (): void => {
    for (let thread = idle(); thread !== undefined && queue.length > 0; thread = idle()) {
      const task = queue.shift()!
      thread.task = task
      thread.worker.ref()
      thread.port.postMessage({ type: "run", id: task.id, task: task.name, input: task.input })
    }
  }

  function finishIfDrained(): void {
    if (queue.length === 0 && ![...threads].some((thread) => thread.task)) drained?.()
  }

  const free = (thread: Thread): void => {
    thread.task = undefined
    thread.worker.unref()
    crashes = 0
  }

  const receive = (thread: Thread, message: { type: string; id?: number; heapMb?: number; youngMb?: number; tasks?: string[]; output?: unknown; value?: unknown; error?: unknown; name?: string; permanent?: boolean }): void => {
    if (message.type === "ready") {
      thread.ready = true
      if (!started) {
        tasks = Object.freeze(message.tasks!)
        // V8 rounds the young generation up, to less than twice its limit.
        const oldMb = options.resourceLimits?.maxOldGenerationSizeMb
        if (oldMb !== undefined && message.heapMb! > oldMb + 2 * message.youngMb! + 8) ignoredLimitMb = Math.round(message.heapMb!)
      }
      else thread.worker.unref()
      dispatch()
      return
    }
    const task = thread.task
    if (!task || message.id !== task.id) return
    if (message.type === "progress") {
      if (!task.stopped) try { task.options.onProgress?.(message.value) } catch (error) { report(error, task.name, "task") }
      return
    }
    // A thread already being terminated is left to its exit, so the caller settles only once it is gone.
    if (thread.ending) return
    free(thread)
    if (message.type === "done") settle(task, { output: message.output })
    else {
      const reason: ThreadFailureReason = message.type === "unsendable" ? "output" : "task"
      if (!task.stopped) report(message.error, task.name, reason)
      const kind = /^[A-Za-z]{0,40}Error$/.test(message.name ?? "") ? message.name! : "Error"
      settle(task, {
        error: reason === "output"
          ? new ThreadJobError(`Thread task ${task.name} returned a value that cannot be copied back`, reason, "permanent")
          : new ThreadJobError(`Thread task ${task.name} threw ${kind}`, reason, message.permanent ? "permanent" : "retryable"),
      })
    }
    dispatch()
    finishIfDrained()
  }

  const spawn = (): Promise<void> => {
    const { port1, port2 } = new MessageChannel()
    const worker = new Worker(THREAD_SOURCE, {
      eval: true,
      workerData: { port: port2, module: moduleUrl },
      transferList: [port2],
      env: Object.fromEntries(envNames.flatMap((name) => process.env[name] === undefined ? [] : [[name, process.env[name]]])),
      argv: [],
      execArgv: [],
      ...(options.resourceLimits ? { resourceLimits: options.resourceLimits } : {}),
    })
    let ready: () => void
    let failed: (error: unknown) => void
    const starting = new Promise<void>((resolve, reject) => { ready = resolve; failed = reject })
    starting.catch(() => undefined)
    let gone: () => void
    const thread: Thread = { worker, port: port1, ready: false, exited: new Promise<void>((resolve) => { gone = resolve }) }
    threads.add(thread)
    port1.on("message", (message) => { receive(thread, message); if (thread.ready) ready() })
    // The port alone must not keep the process alive; the worker is referenced while it starts or works.
    port1.unref()
    worker.on("error", (error) => { thread.failure = error })
    worker.on("exit", (code) => {
      threads.delete(thread)
      port1.close()
      const task = thread.task
      thread.task = undefined
      failed(thread.failure ?? new Error(`Thread exited with code ${code} while starting`))
      if (!thread.ending) {
        crashes += 1
        const memory = (thread.failure as { code?: string } | undefined)?.code === "ERR_WORKER_OUT_OF_MEMORY"
        const reason = memory ? "out_of_memory" : "crash"
        report(thread.failure ?? new Error(`Thread exited with code ${code}`), task?.name, reason)
        if (task) settle(task, { error: new ThreadJobError(`Thread task ${task.name} failed: ${memory ? "the thread ran out of memory" : "the thread stopped unexpectedly"}`, reason) })
      } else if (task) settle(task, { error: task.stopped ?? new ThreadJobError(`Thread task ${task.name} was terminated`, "cancelled") })
      if (started && (!closing || queue.length > 0)) replace(thread.ending === true)
      gone()
      finishIfDrained()
    })
    return starting
  }

  // A thread the pool ended is replaced at once; one that keeps crashing is replaced ever later.
  const replace = (deliberate: boolean): void => {
    const delay = deliberate || crashes <= 1 ? 0 : Math.min(maxDelayMs, baseDelayMs * 2 ** (crashes - 2))
    const timer = setTimeout(() => { respawns.delete(timer); void spawn() }, delay)
    respawns.add(timer)
  }

  const shut = async (): Promise<void> => {
    for (const timer of respawns) clearTimeout(timer)
    respawns.clear()
    const exits = [...threads].map((thread) => { end(thread); return thread.exited })
    await Promise.all(exits)
  }

  const close = (): Promise<void> => {
    closing ??= new Promise<void>((resolve) => { drained = resolve; finishIfDrained() }).then(shut)
    return closing
  }

  try {
    await Promise.all(Array.from({ length: size }, spawn))
    if (tasks.length === 0) throw new Error("the module exports no function")
  } catch (error) {
    await shut()
    throw new ConfigurationError(`Worker thread pool could not start ${moduleUrl}: ${error instanceof Error ? error.message : String(error)}. Fix: point module at a built ES module that exports the task functions.`)
  }
  if (ignoredLimitMb !== undefined) {
    await shut()
    throw new ConfigurationError(`Worker thread pool resourceLimits have no effect: a Node heap flag gives each thread ${ignoredLimitMb} MB. Fix: remove --max-old-space-size, --max-old-space-size-percentage and --max-semi-space-size from NODE_OPTIONS and the node command, or omit resourceLimits.`)
  }
  started = true
  for (const thread of threads) thread.worker.unref()

  return {
    get tasks() { return tasks },
    get threads() { return threads.size },
    run(name, input, runOptions = {}) {
      if (!tasks.includes(name)) return Promise.reject(new ConfigurationError(`Worker thread module has no task named ${name}. Fix: use one of ${tasks.join(", ")}.`))
      if (closing) return Promise.reject(new JobCapacityError("The worker thread pool is closed"))
      if (runOptions.signal?.aborted) return Promise.reject(new ThreadJobError(`Thread task ${name} was cancelled`, "cancelled"))
      if (queue.length >= maxQueue && !idle()) return Promise.reject(new JobCapacityError("The worker thread pool is full"))
      let copy: unknown
      try { copy = copyInput(input) } catch (error) { return Promise.reject(error as Error) }
      return new Promise((resolve, reject) => {
        const task: Task = { id: ++nextId, name, input: copy, options: runOptions, resolve, reject }
        if (runOptions.signal) {
          task.onAbort = () => stop(task, new ThreadJobError(`Thread task ${name} was cancelled`, "cancelled"))
          runOptions.signal.addEventListener("abort", task.onAbort, { once: true })
        }
        queue.push(task)
        dispatch()
      })
    },
    close,
    terminate() {
      const closed = close()
      const error = (): JobCapacityError => new JobCapacityError("The worker thread pool was terminated")
      for (const task of [...queue]) stop(task, error())
      for (const thread of threads) if (thread.task) stop(thread.task, error())
      return closed
    },
  }
}

export interface ThreadedJobOptions<TPayload, TInput, TOutput> {
  readonly pool: WorkerThreadPool
  /** An exported function of the pool's module, fixed here and never taken from a payload. */
  readonly task: string
  /** In the parent: authorize and load what the task needs, and return it as plain data. */
  readonly prepare: (context: JobExecution<TPayload>) => TInput | Promise<TInput>
  /** In the parent, under the job's lease: write what the task computed. */
  readonly commit: (context: JobExecution<TPayload>, output: TOutput) => JobResult | Promise<JobResult>
  /** In the parent. Calls do not overlap; while one runs only the latest report is kept. A rejection fails the job. */
  readonly onProgress?: (context: JobExecution<TPayload>, value: unknown) => unknown
}

/** A job handler (`JobDefinition.execute`) whose computation runs on a pool thread. */
export function threadedJob<TPayload = Record<string, unknown>, TInput = unknown, TOutput = unknown>(
  options: ThreadedJobOptions<TPayload, TInput, TOutput>,
): (context: JobExecution<TPayload>) => Promise<JobResult> {
  const { pool, task, prepare, commit, onProgress } = options
  if (!pool.tasks.includes(task)) throw new ConfigurationError(`Worker thread module has no task named ${task}. Fix: use one of ${pool.tasks.join(", ")}.`)
  return async (context) => {
    const signal = context.signal
    const input = await prepare(context)
    signal?.throwIfAborted()
    assertPlainData(input, new Set<unknown>([context, context.authority]))
    let latest: { readonly value: unknown } | undefined
    let reporting: Promise<void> | undefined
    let failure: { readonly error: unknown } | undefined
    const drain = async (): Promise<void> => {
      while (latest && !failure) {
        const { value } = latest
        latest = undefined
        try { await onProgress?.(context, value) } catch (error) { failure = { error } }
      }
      reporting = undefined
    }
    const output = await pool.run(task, input, {
      ...(signal ? { signal } : {}),
      ...(onProgress ? { onProgress: (value: unknown) => { latest = { value }; reporting ??= drain() } } : {}),
    })
    await reporting
    if (failure) throw failure.error
    signal?.throwIfAborted()
    return context.fencedEffect.execute({
      effectName: `thread:${task}`,
      idempotencyKey: context.jobId,
      fn: async () => {
        signal?.throwIfAborted()
        return commit(context, output as TOutput)
      },
    })
  }
}
