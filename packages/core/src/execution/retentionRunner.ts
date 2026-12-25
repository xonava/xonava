import { ioArgs, type IoContext } from "../operation/deadline"
import { ConfigurationError, ValidationError } from "../domain/errors"
import type { PruneCount } from "../operation/pruneCount"
import type { JobDefinition, JobExecution, JobResult } from "./types"

export const DEFAULT_RETENTION_JOB_TYPE = "xonava.retention"
export const DEFAULT_RETENTION_MAX_BATCHES = 10
export const DEFAULT_RETENTION_MAX_DURATION_MS = 30_000
export const MAX_RETENTION_BATCHES = 10_000
const MAX_RETENTION_NAME_LENGTH = 128
const RETENTION_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/

/** What one batch of a prune reports. `deleted` is required; the outbox-table prune also reports `undelivered`. */
export interface RetentionBatchResult {
  readonly deleted: number
  readonly undelivered?: number
}

/**
 * One configured prune. It is generic over the store: `run(limit)` deletes at most `limit` records and reports how many it
 * deleted. A batch that deletes fewer than `limit` means nothing more is prunable right now. The retention window lives in the
 * closure, so it is always explicit; the runner has no windows of its own.
 */
export interface RetentionPrune {
  /** Unique, stable name used in reports and in a schedule's `only` payload (letters, digits, `.`, `_`, `:`, `-`). */
  readonly name: string
  /** Records deleted at most per batch; a positive safe integer. */
  readonly limit: number
  /** Throws when the prune's window or limit is invalid. Called once when the runner is created so a bad window never reaches a run. */
  readonly validate?: () => void
  /** `io` carries the runner's stop signal; a store honours it, and the runner itself stops between batches. */
  run(limit: number, io?: IoContext): Promise<RetentionBatchResult>
  /**
   * Dry run: how many rows the real prune would select now, at most `cap`, by the store's own selection. Absent when the store cannot count;
   * the runner never calls it (a run only deletes).
   */
  count?(cap: number, io?: IoContext): Promise<PruneCount>
}

export type RetentionStopReason = "drained" | "batches" | "time" | "aborted" | "error"

export interface RetentionPruneReport {
  readonly name: string
  /** Records deleted across this run's batches (also on `error`: what was deleted before the failure). */
  readonly deleted: number
  readonly batches: number
  /** Old rows kept because their event is not delivered (outbox table only). */
  readonly undelivered?: number
  /** True when the run stopped on its budget or an abort while the last batch was full, so more may remain for the next run. */
  readonly moreRemaining: boolean
  readonly stoppedBy: RetentionStopReason
  readonly error?: string
}

export interface RetentionRunReport {
  /** False when any prune failed. */
  readonly ok: boolean
  /** True when every selected prune drained (no budget stop, abort or error). */
  readonly complete: boolean
  readonly deleted: number
  readonly prunes: readonly RetentionPruneReport[]
}

export interface RetentionRunnerOptions {
  readonly prunes: readonly RetentionPrune[]
  /** Job type of the scheduled job; defaults to `DEFAULT_RETENTION_JOB_TYPE`. Use distinct types for distinct runners. */
  readonly jobType?: string
  /** Job definition version; defaults to 1. */
  readonly jobVersion?: number
  /** Batches per prune per run; defaults to `DEFAULT_RETENTION_MAX_BATCHES`. */
  readonly maxBatchesPerPrune?: number
  /** Wall-clock budget per prune per run, checked between batches; defaults to `DEFAULT_RETENTION_MAX_DURATION_MS`. */
  readonly maxDurationMsPerPrune?: number
  /** Attempts of the scheduled job; defaults to 1 (the next occurrence retries). */
  readonly maxAttempts?: number
  /** Monotonic millisecond clock for the time budget; defaults to `Date.now`. */
  readonly now?: () => number
}

export interface RetentionRunOptions {
  /** Run only these prunes (by name); an unknown name is rejected. Default: all. */
  readonly only?: readonly string[]
  /** Stops before the next batch when aborted. */
  readonly signal?: AbortSignal
}

export type RetentionJobPayload = { readonly only?: readonly string[] }

export interface RetentionRunner {
  readonly jobType: string
  readonly jobVersion: number
  readonly names: readonly string[]
  /** Runs the prunes now and reports. Never throws for a failing prune: it is reported and `ok` is false. */
  run(options?: RetentionRunOptions): Promise<RetentionRunReport>
  /**
   * The job definition to register with the job registry. Schedule it like any job (system scope; payload `{}` or
   * `{"only":["audit"]}`): schedule leasing and the job claim make one worker run each occurrence. A failed run fails the job.
   */
  readonly definition: JobDefinition<RetentionJobPayload>
}

function positiveInteger(value: unknown, what: string, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > max) throw new ConfigurationError(`${what} must be an integer from 1 to ${max}`)
  return value
}

function validateName(name: unknown): string {
  if (typeof name !== "string" || name.length === 0 || name.length > MAX_RETENTION_NAME_LENGTH || !RETENTION_NAME.test(name)) {
    throw new ConfigurationError(`Retention prune name must be 1 to ${MAX_RETENTION_NAME_LENGTH} characters of letters, digits, '.', '_', ':' or '-'`)
  }
  return name
}

function errorText(error: unknown): string {
  return Array.from(error instanceof Error ? error.message : String(error)).slice(0, 512).join("")
}

/**
 * Creates an opt-in retention runner. Nothing is deleted until the job is scheduled (or `run` is called); every window is
 * the one you passed to each prune. Fails closed: no prunes, a duplicate or invalid name, an invalid limit or window, or a
 * non-positive budget throws `ConfigurationError`.
 */
export function createRetentionRunner(options: RetentionRunnerOptions): RetentionRunner {
  if (!options || !Array.isArray(options.prunes) || options.prunes.length === 0) throw new ConfigurationError("A retention runner needs at least one prune")
  const maxBatches = positiveInteger(options.maxBatchesPerPrune ?? DEFAULT_RETENTION_MAX_BATCHES, "Retention maxBatchesPerPrune", MAX_RETENTION_BATCHES)
  const maxDurationMs = positiveInteger(options.maxDurationMsPerPrune ?? DEFAULT_RETENTION_MAX_DURATION_MS, "Retention maxDurationMsPerPrune")
  const jobType = options.jobType ?? DEFAULT_RETENTION_JOB_TYPE
  if (typeof jobType !== "string" || jobType.trim().length === 0) throw new ConfigurationError("Retention jobType must be non-empty")
  const jobVersion = positiveInteger(options.jobVersion ?? 1, "Retention jobVersion")
  const maxAttempts = positiveInteger(options.maxAttempts ?? 1, "Retention maxAttempts")
  const now = options.now ?? Date.now
  if (typeof now !== "function") throw new ConfigurationError("Retention now must be a function")

  const prunes = new Map<string, RetentionPrune>()
  for (const prune of options.prunes) {
    if (prune === null || typeof prune !== "object" || typeof prune.run !== "function") throw new ConfigurationError("A retention prune must provide run")
    const name = validateName(prune.name)
    if (prunes.has(name)) throw new ConfigurationError(`Retention prune "${name}" is registered twice. Fix: register each prune name once.`)
    positiveInteger(prune.limit, `Retention prune ${name} limit`)
    if (prune.validate !== undefined) {
      if (typeof prune.validate !== "function") throw new ConfigurationError(`Retention prune ${name} validate must be a function`)
      prune.validate()
    }
    prunes.set(name, Object.freeze({ name, limit: prune.limit, run: prune.run }))
  }
  const names = Object.freeze([...prunes.keys()])

  function select(only: readonly string[] | undefined): readonly RetentionPrune[] {
    if (only === undefined) return [...prunes.values()]
    if (!Array.isArray(only) || only.length === 0) throw new ValidationError("Retention 'only' must be a non-empty list of prune names")
    const unique = new Set<string>()
    for (const name of only) {
      if (typeof name !== "string" || !prunes.has(name)) throw new ValidationError(`Unknown retention prune: ${String(name)}`)
      if (unique.has(name)) throw new ValidationError(`Retention prune listed twice: ${name}`)
      unique.add(name)
    }
    return [...unique].map((name) => prunes.get(name)!)
  }

  async function runPrune(prune: RetentionPrune, signal: AbortSignal | undefined): Promise<RetentionPruneReport> {
    const startedAt = now()
    let deleted = 0
    let batches = 0
    let undelivered: number | undefined
    let lastFull = false
    const report = (stoppedBy: RetentionStopReason, error?: string): RetentionPruneReport => Object.freeze({
      name: prune.name, deleted, batches, ...(undelivered === undefined ? {} : { undelivered }),
      moreRemaining: stoppedBy !== "drained" && stoppedBy !== "error" && lastFull,
      stoppedBy, ...(error === undefined ? {} : { error }),
    })
    for (;;) {
      if (signal?.aborted === true) return report("aborted")
      if (batches >= maxBatches) return report("batches")
      if (batches > 0 && now() - startedAt >= maxDurationMs) return report("time")
      let result: RetentionBatchResult
      try {
        result = await prune.run(prune.limit, ...ioArgs(signal === undefined ? undefined : { signal }))
        if (result === null || typeof result !== "object" || !Number.isSafeInteger(result.deleted) || result.deleted < 0 || result.deleted > prune.limit) {
          throw new Error(`prune ${prune.name} reported an invalid deleted count`)
        }
      } catch (error) {
        return report("error", errorText(error))
      }
      batches++
      deleted += result.deleted
      if (typeof result.undelivered === "number" && Number.isSafeInteger(result.undelivered) && result.undelivered >= 0) undelivered = (undelivered ?? 0) + result.undelivered
      lastFull = result.deleted === prune.limit
      if (!lastFull) return report("drained")
    }
  }

  async function run(runOptions: RetentionRunOptions = {}): Promise<RetentionRunReport> {
    const selected = select(runOptions.only)
    const reports: RetentionPruneReport[] = []
    for (const prune of selected) reports.push(await runPrune(prune, runOptions.signal))
    return Object.freeze({
      ok: reports.every((entry) => entry.stoppedBy !== "error"),
      complete: reports.every((entry) => entry.stoppedBy === "drained"),
      deleted: reports.reduce((sum, entry) => sum + entry.deleted, 0),
      prunes: Object.freeze(reports),
    })
  }

  const definition: JobDefinition<RetentionJobPayload> = {
    type: jobType,
    version: jobVersion,
    scope: "system",
    maxAttempts,
    retryDelayMs: 0,
    retryBackoffMultiplier: 1,
    decodePayload(input) {
      if (input === null || typeof input !== "object" || Array.isArray(input)) throw new ValidationError("Retention job payload must be an object")
      if (Object.keys(input).some((key) => key !== "only")) throw new ValidationError("Retention job payload accepts only 'only'")
      const only = (input as { only?: unknown }).only
      if (only === undefined) return {}
      select(only as readonly string[])
      return { only: only as readonly string[] }
    },
    async execute(args: JobExecution<RetentionJobPayload>): Promise<JobResult> {
      const report = await run({ ...(args.payload.only ? { only: args.payload.only } : {}), ...(args.signal ? { signal: args.signal } : {}) })
      const data = JSON.parse(JSON.stringify(report)) as Record<string, unknown>
      if (report.ok) return { success: true, data }
      const failed = report.prunes.filter((entry) => entry.stoppedBy === "error").map((entry) => `${entry.name}: ${entry.error}`)
      return { success: false, data, error: new Error(`Retention prunes failed: ${failed.join("; ")}`) }
    },
  }
  return Object.freeze({ jobType, jobVersion, names, run, definition: Object.freeze(definition) })
}
