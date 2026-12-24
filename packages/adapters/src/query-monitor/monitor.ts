import { AsyncLocalStorage } from "node:async_hooks"
import { ConfigurationError } from "@xonava/core/domain"
import type { ExecutionScopeLabel, RunWithin } from "@xonava/core/execution"
import type { SqlDialect } from "./lexer"
import { normaliseSql, UNPARSABLE_SHAPE, unplannableReason, type SqlShape } from "./shape"
import { QUERY_SHAPES_FORMAT, QUERY_SHAPES_VERSION, type QueryShapeFile } from "./shapeFile"

/** Upper bounds (milliseconds, inclusive) of the duration buckets; a last bucket holds everything slower. */
export const QUERY_DURATION_BUCKETS_MS: readonly number[] = Object.freeze([1, 2, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000])
const DEFAULT_MAX_SHAPES = 500
const DEFAULT_REPEATED_THRESHOLD = 10
const SHAPE_CACHE_ENTRIES = 1000
const SHAPE_CACHE_TEXT = 8192
const MAX_KEY_LENGTH = 200
/** Statements that frame other statements: a repeated one is not the sign of a query in a loop. */
const CONTROL = /^(?:begin|start|commit|rollback|savepoint|release|set)\b/i

export interface QueryScope {
  readonly kind: ExecutionScopeLabel["kind"] | "unattributed"
  readonly key: string
}
const UNATTRIBUTED: QueryScope = Object.freeze({ kind: "unattributed", key: "unattributed" })

/** A failed statement, without its message: a driver message can quote a value. */
export interface QueryFailure {
  readonly errorClass: string
  /** The SQLSTATE, the MySQL error name or the SQLite result code. */
  readonly errorCode?: string
}

export interface QueryEvent {
  readonly dialect: SqlDialect
  readonly scope: QueryScope
  readonly shape: string
  readonly durationMs: number
  /** Rows returned, or rows changed by a write. Absent when the driver did not say. */
  readonly rows?: number
  readonly error?: QueryFailure
}

export interface RepeatedQueryEvent {
  readonly dialect: SqlDialect
  /** The outermost request or job the repeats happened in. */
  readonly scope: QueryScope
  readonly shape: string
  readonly count: number
  readonly totalMs: number
}

export interface QueryMonitorOptions {
  /** A statement that takes at least this long is slow. */
  readonly slowMs: number
  readonly onSlowQuery?: (event: QueryEvent) => void
  /** Called once when a request, operation or job ends in which one shape ran at least `repeatedThreshold` times. */
  readonly onRepeatedQuery?: (event: RepeatedQueryEvent) => void
  /** Default 10. */
  readonly repeatedThreshold?: number
  /** How many (scope, shape) pairs are kept; further ones are only counted, in `overflow`. Default 500. */
  readonly maxShapes?: number
  /** Milliseconds, monotonic. Default `performance.now`. */
  readonly now?: () => number
}

export interface QueryStatistics {
  readonly dialect: SqlDialect
  readonly scope: QueryScope
  readonly shape: string
  readonly calls: number
  readonly errors: number
  readonly slow: number
  readonly totalMs: number
  readonly maxMs: number
  readonly rows: number
  /** Counts per duration bucket: one for each of `QUERY_DURATION_BUCKETS_MS`, then the slower ones. */
  readonly buckets: readonly number[]
  /** Contexts in which the shape reached the repeat threshold, and the most repeats one of them had. */
  readonly repeatedContexts: number
  readonly maxRepeats: number
}

export interface QuerySnapshot {
  readonly queries: readonly QueryStatistics[]
  /** Statements not kept by shape because `maxShapes` was reached. */
  readonly overflow: { readonly calls: number; readonly errors: number; readonly totalMs: number }
}

export interface QueryMonitor {
  /**
   * Runs `run` with its statements attributed to `scope`. Pass it as `runWithin` to the HTTP adapters, the operation environment and
   * the dispatcher, or call it around your own work.
   */
  readonly runWithin: RunWithin
  snapshot(): QuerySnapshot
  reset(): void
  /** The plannable statements as data for `xonava explain --from`: shapes and counts, no value. */
  exportShapes(): QueryShapeFile
}

export interface StatementOutcome {
  readonly rows?: number | undefined
  readonly error?: unknown
  readonly failed?: boolean
  /** The time the database reported, used instead of the measured one (a statement inside a D1 batch has no time of its own). */
  readonly durationMs?: number | undefined
}

/** Ends the statement it was returned for; only the first call counts. It never throws. */
export type FinishStatement = (outcome: StatementOutcome) => void

export interface QueryRecorder {
  begin(sql: string, dialect: SqlDialect): FinishStatement
}

const recorders = new WeakMap<QueryMonitor, QueryRecorder>()

/** The recording side of a monitor made by `createQueryMonitor`; a hand-made object is refused. */
export function recorderOf(monitor: QueryMonitor): QueryRecorder {
  const recorder = recorders.get(monitor)
  if (recorder === undefined) throw new ConfigurationError("The query monitor was not created by createQueryMonitor, so nothing would be recorded. Fix: pass the object createQueryMonitor returned.")
  return recorder
}

const SQLITE_CODES = /\bSQLITE_(?:CONSTRAINT|BUSY|LOCKED|ERROR|MISMATCH|TOOBIG|READONLY|INTERRUPT|FULL|AUTH|NOMEM|IOERR|CORRUPT|RANGE)(?:_[A-Z]+)?\b/
const NAME = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/

/** The class and code of an error, and nothing of its message. D1 reports its result code only inside the message: one of a fixed list is read from it. */
export function failureOf(error: unknown, dialect: SqlDialect): QueryFailure {
  try {
    if (typeof error !== "object" || error === null) return { errorClass: "Error" }
    const record = error as { constructor?: { name?: unknown }; code?: unknown; sqlState?: unknown; message?: unknown; cause?: unknown }
    const name = record.constructor?.name
    const errorClass = typeof name === "string" && NAME.test(name) ? name : "Error"
    let errorCode: string | undefined
    if (dialect === "sqlite") errorCode = typeof record.message === "string" ? SQLITE_CODES.exec(record.message)?.[0] : undefined
    else if (typeof record.code === "string" && /^(?:[0-9A-Z]{5}|(?:ER|CR|PROTOCOL|E)_?[A-Z0-9_]{1,60})$/.test(record.code)) errorCode = record.code
    return errorCode === undefined ? { errorClass } : { errorClass, errorCode }
  } catch { return { errorClass: "Error" } }
}

interface Aggregate {
  readonly dialect: SqlDialect
  readonly scope: QueryScope
  readonly shape: string
  readonly exportable: boolean
  calls: number
  errors: number
  slow: number
  totalMs: number
  maxMs: number
  rows: number
  readonly buckets: number[]
  repeatedContexts: number
  maxRepeats: number
}

interface Repeats { readonly scope: QueryScope; readonly shapes: Map<string, { count: number; totalMs: number; dialect: SqlDialect; shape: string; aggregates: Set<Aggregate> }>; closed: boolean }
interface Context { readonly scope: QueryScope; readonly repeats: Repeats }

const positiveInteger = (value: number, name: string): number => {
  if (!Number.isSafeInteger(value) || value < 1) throw new ConfigurationError(`The query monitor's ${name} must be a positive integer. Fix: pass a whole number of at least 1.`)
  return value
}

/** A callback must never change the outcome of the statement it reports. */
function notify<T>(callback: ((event: T) => unknown) | undefined, event: T): void {
  if (callback === undefined) return
  try {
    const result = callback(event)
    if (typeof (result as PromiseLike<unknown> | undefined)?.then === "function") (result as PromiseLike<unknown>).then(undefined, () => undefined)
  } catch { /* the application's alerting failed; the statement did not */ }
}

/**
 * Records the duration, rows and calls of every statement shape of the drivers it wraps, per route, operation or job. A shape is the
 * statement with every value removed; parameters are never read and driver error messages are never kept.
 */
export function createQueryMonitor(options: QueryMonitorOptions): QueryMonitor {
  if (!Number.isFinite(options.slowMs) || options.slowMs < 0) throw new ConfigurationError("The query monitor's slowMs must be a number of milliseconds of at least 0. Fix: pass slowMs.")
  const slowMs = options.slowMs
  const threshold = positiveInteger(options.repeatedThreshold ?? DEFAULT_REPEATED_THRESHOLD, "repeatedThreshold")
  const maxShapes = positiveInteger(options.maxShapes ?? DEFAULT_MAX_SHAPES, "maxShapes")
  const now = options.now ?? (() => performance.now())
  const storage = new AsyncLocalStorage<Context>()
  const aggregates = new Map<string, Aggregate>()
  let overflow = { calls: 0, errors: 0, totalMs: 0 }
  // Keyed by the statement text, so a statement the application repeats is tokenised once. The text never leaves this map.
  const cache = new Map<string, SqlShape & { readonly exportable: boolean }>()

  const shapeFor = (sql: string, dialect: SqlDialect): SqlShape & { readonly exportable: boolean } => {
    const key = `${dialect}\u0000${sql}`
    const cached = cache.get(key)
    if (cached !== undefined) return cached
    const shaped = normaliseSql(sql, dialect)
    const entry = { ...shaped, exportable: !shaped.truncated && !shaped.questionOperator && unplannableReason(shaped.shape, dialect) === undefined }
    if (sql.length <= SHAPE_CACHE_TEXT) {
      if (cache.size >= SHAPE_CACHE_ENTRIES) cache.delete(cache.keys().next().value!)
      cache.set(key, entry)
    }
    return entry
  }

  const record = (dialect: SqlDialect, context: Context | undefined, shaped: { shape: string; exportable: boolean }, durationMs: number, outcome: StatementOutcome): void => {
    const scope = context?.scope ?? UNATTRIBUTED
    const failed = outcome.failed === true
    const rows = typeof outcome.rows === "number" && Number.isFinite(outcome.rows) && outcome.rows >= 0 ? outcome.rows : undefined
    const slow = durationMs >= slowMs
    const key = `${dialect}\u0000${scope.kind}\u0000${scope.key}\u0000${shaped.shape}`
    let aggregate = aggregates.get(key)
    if (aggregate === undefined && aggregates.size < maxShapes) {
      aggregate = { dialect, scope, shape: shaped.shape, exportable: shaped.exportable, calls: 0, errors: 0, slow: 0, totalMs: 0, maxMs: 0, rows: 0, buckets: new Array<number>(QUERY_DURATION_BUCKETS_MS.length + 1).fill(0), repeatedContexts: 0, maxRepeats: 0 }
      aggregates.set(key, aggregate)
    }
    if (aggregate === undefined) overflow = { calls: overflow.calls + 1, errors: overflow.errors + (failed ? 1 : 0), totalMs: overflow.totalMs + durationMs }
    else {
      aggregate.calls += 1
      if (failed) aggregate.errors += 1
      if (slow) aggregate.slow += 1
      aggregate.totalMs += durationMs
      aggregate.maxMs = Math.max(aggregate.maxMs, durationMs)
      aggregate.rows += rows ?? 0
      let bucket = 0
      while (bucket < QUERY_DURATION_BUCKETS_MS.length && durationMs > QUERY_DURATION_BUCKETS_MS[bucket]!) bucket += 1
      aggregate.buckets[bucket]! += 1
    }
    const repeats = context?.repeats
    if (repeats !== undefined && !repeats.closed && shaped.shape !== UNPARSABLE_SHAPE && !CONTROL.test(shaped.shape)) {
      const repeatKey = `${dialect}\u0000${shaped.shape}`
      let entry = repeats.shapes.get(repeatKey)
      if (entry === undefined && repeats.shapes.size < maxShapes) repeats.shapes.set(repeatKey, entry = { count: 0, totalMs: 0, dialect, shape: shaped.shape, aggregates: new Set() })
      if (entry !== undefined) {
        entry.count += 1
        entry.totalMs += durationMs
        if (aggregate !== undefined) entry.aggregates.add(aggregate)
      }
    }
    if (slow) notify(options.onSlowQuery, Object.freeze({ dialect, scope, shape: shaped.shape, durationMs, ...(rows === undefined ? {} : { rows }), ...(failed ? { error: failureOf(outcome.error, dialect) } : {}) }))
  }

  const close = (repeats: Repeats): void => {
    if (repeats.closed) return
    repeats.closed = true
    for (const entry of repeats.shapes.values()) {
      if (entry.count < threshold) continue
      for (const aggregate of entry.aggregates) {
        aggregate.repeatedContexts += 1
        aggregate.maxRepeats = Math.max(aggregate.maxRepeats, entry.count)
      }
      notify(options.onRepeatedQuery, Object.freeze({ dialect: entry.dialect, scope: repeats.scope, shape: entry.shape, count: entry.count, totalMs: entry.totalMs }))
    }
  }

  const runWithin: RunWithin = <T>(label: ExecutionScopeLabel, run: () => T): T => {
    const scope: QueryScope = Object.freeze({ kind: label.kind, key: String(label.key).slice(0, MAX_KEY_LENGTH) })
    const outer = storage.getStore()
    // A nested scope names its own statements, and its repeats count towards the request or job around it.
    const owner = outer === undefined || outer.repeats.closed
    const context: Context = { scope, repeats: owner ? { scope, shapes: new Map(), closed: false } : outer.repeats }
    if (!owner) return storage.run(context, run)
    return storage.run(context, () => {
      let result: T
      try { result = run() } catch (error) { close(context.repeats); throw error }
      if (typeof (result as PromiseLike<unknown> | undefined)?.then !== "function") { close(context.repeats); return result }
      return (result as PromiseLike<unknown>).then(
        (value) => { close(context.repeats); return value },
        (error: unknown) => { close(context.repeats); throw error },
      ) as T
    })
  }

  const statistics = (aggregate: Aggregate): QueryStatistics => {
    const { exportable: _exportable, buckets, ...rest } = aggregate
    return { ...rest, buckets: [...buckets] }
  }

  const monitor: QueryMonitor = Object.freeze({
    runWithin,
    snapshot: (): QuerySnapshot => ({ queries: [...aggregates.values()].map(statistics), overflow: { ...overflow } }),
    reset: (): void => { aggregates.clear(); overflow = { calls: 0, errors: 0, totalMs: 0 } },
    exportShapes: (): QueryShapeFile => ({
      format: QUERY_SHAPES_FORMAT,
      version: QUERY_SHAPES_VERSION,
      slowMs,
      queries: [...aggregates.values()].filter((aggregate) => aggregate.exportable).map((aggregate) => ({
        dialect: aggregate.dialect, scope: aggregate.scope, shape: aggregate.shape, calls: aggregate.calls, errors: aggregate.errors,
        totalMs: aggregate.totalMs, maxMs: aggregate.maxMs, rows: aggregate.rows,
      })),
    }),
  })

  recorders.set(monitor, {
    begin(sql, dialect) {
      try {
        const context = storage.getStore()
        const shaped = shapeFor(sql, dialect)
        const started = now()
        let done = false
        return (outcome) => {
          if (done) return
          done = true
          try { record(dialect, context, shaped, Math.max(0, outcome.durationMs ?? now() - started), outcome) } catch { /* recording never fails a statement */ }
        }
      } catch { return () => undefined }
    },
  })
  return monitor
}
