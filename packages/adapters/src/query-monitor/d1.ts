import { ConfigurationError } from "@xonava/core/domain"
import { recorderOf, type QueryMonitor, type QueryRecorder, type StatementOutcome } from "./monitor"

type Method = (...args: unknown[]) => unknown
type Target = Record<string, unknown>

interface D1Meta { readonly changes?: unknown; readonly duration?: unknown }

const resultOutcome = (result: unknown): StatementOutcome => {
  const { results, meta } = (result ?? {}) as { results?: unknown; meta?: D1Meta }
  const returned = Array.isArray(results) ? results.length : undefined
  const changes = typeof meta?.changes === "number" ? meta.changes : 0
  return { rows: returned === undefined || (returned === 0 && changes > 0) ? changes : returned }
}

/** A prepared statement as the monitor hands it out: the driver's own statement and its text. */
const statements = new WeakMap<object, { readonly real: Target; readonly sql: string }>()
const monitored = new WeakSet<object>()

function wrapStatement(real: Target, sql: string, recorder: QueryRecorder): object {
  const run = (method: string, outcomeOf: (value: unknown) => StatementOutcome) => async (...args: unknown[]): Promise<unknown> => {
    const finish = recorder.begin(sql, "sqlite")
    let value: unknown
    try { value = await (real[method] as Method).apply(real, args) } catch (error) {
      finish({ failed: true, error })
      throw error
    }
    finish(outcomeOf(value))
    return value
  }
  const statement = {
    bind: (...values: unknown[]) => wrapStatement((real.bind as Method).apply(real, values) as Target, sql, recorder),
    all: run("all", resultOutcome),
    run: run("run", resultOutcome),
    first: run("first", (value) => ({ rows: value === null ? 0 : 1 })),
    raw: run("raw", (value) => ({ rows: Array.isArray(value) ? value.length : undefined })),
  }
  statements.set(statement, { real, sql })
  return statement
}

function wrapDatabase(database: Target, recorder: QueryRecorder): object {
  const overrides: Record<string, Method> = {
    prepare: (sql: unknown) => wrapStatement((database.prepare as Method).call(database, sql) as Target, String(sql), recorder),
    // One driver call with the driver's own statements, so the batch stays one atomic transaction.
    batch: async (batch: unknown) => {
      const list = batch as object[]
      const known = list.map((statement) => statements.get(statement))
      const finishes = known.map((entry) => entry === undefined ? undefined : recorder.begin(entry.sql, "sqlite"))
      let results: unknown[]
      try { results = await (database.batch as Method).call(database, list.map((statement, i) => known[i]?.real ?? statement)) as unknown[] } catch (error) {
        for (const finish of finishes) finish?.({ failed: true, error })
        throw error
      }
      finishes.forEach((finish, i) => {
        const duration = (results[i] as { meta?: D1Meta } | undefined)?.meta?.duration
        finish?.({ ...resultOutcome(results[i]), ...(typeof duration === "number" ? { durationMs: duration } : {}) })
      })
      return results
    },
    exec: async (sql: unknown) => {
      const finish = recorder.begin(String(sql), "sqlite")
      try {
        const value = await (database.exec as Method).call(database, sql)
        finish({})
        return value
      } catch (error) {
        finish({ failed: true, error })
        throw error
      }
    },
    withSession: (...args: unknown[]) => {
      const wrapped = wrapDatabase((database.withSession as Method).apply(database, args) as Target, recorder)
      return wrapped
    },
  }
  const wrapped = new Proxy(database, {
    get(target, property) {
      const value = Reflect.get(target, property) as unknown
      if (typeof value !== "function") return value
      if (typeof property === "string" && Object.hasOwn(overrides, property)) return overrides[property]
      return (...args: unknown[]) => Reflect.apply(value as Method, target, args)
    },
  })
  monitored.add(wrapped)
  return wrapped
}

/**
 * Records every statement of a D1 binding and returns a binding to use in its place: hand it to `drizzle()` and to the framework.
 * A statement it prepares runs in a batch of this binding only, not in one of the unwrapped binding.
 */
export function monitorD1<T extends object>(monitor: QueryMonitor, database: T): T {
  const recorder = recorderOf(monitor)
  if (monitored.has(database)) throw new ConfigurationError("This D1 binding is already monitored. Fix: wrap the binding from env once, not the wrapped one.")
  if (typeof (database as { prepare?: unknown }).prepare !== "function") throw new ConfigurationError("monitorD1 needs a D1 database binding. Fix: pass env.DB.")
  return wrapDatabase(database as unknown as Target, recorder) as T
}
