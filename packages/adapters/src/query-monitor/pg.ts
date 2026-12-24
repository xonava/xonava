import { AsyncResource } from "node:async_hooks"
import { ConfigurationError } from "@xonava/core/domain"
import { recorderOf, type FinishStatement, type QueryMonitor, type QueryRecorder } from "./monitor"

// The drivers' method overloads cannot be restated: each wrapper passes the caller's arguments through unchanged.
type Method = (...args: unknown[]) => unknown
type Target = Record<string, unknown>

const owners = new WeakMap<object, QueryRecorder>()
const isThenable = (value: unknown): value is PromiseLike<unknown> => typeof (value as { then?: unknown } | null | undefined)?.then === "function"

function rowsOf(result: unknown): number | undefined {
  if (Array.isArray(result)) return result.reduce<number>((sum, one) => sum + (rowsOf(one) ?? 0), 0)
  const { rowCount, rows } = (result ?? {}) as { rowCount?: unknown; rows?: { length?: unknown } }
  if (typeof rowCount === "number") return rowCount
  return typeof rows?.length === "number" ? rows.length : undefined
}

/** A cursor or stream (`pg-cursor`, `pg-query-stream`) reports through its own handlers: they are observed, not replaced. */
function observeSubmittable(query: Target, finish: FinishStatement): void {
  let rows = 0
  const observe = (name: string, before: (args: unknown[]) => void): void => {
    const original = query[name]
    if (typeof original !== "function") return
    query[name] = function (this: unknown, ...args: unknown[]): unknown {
      before(args)
      return (original as Method).apply(this, args)
    }
  }
  observe("handleDataRow", () => { rows += 1 })
  observe("handleError", (args) => finish({ failed: true, error: args[0] }))
  observe("handleReadyForQuery", () => finish({ rows }))
}

function instrumentClient(client: Target, recorder: QueryRecorder): void {
  const current = owners.get(client)
  if (current !== undefined) return
  owners.set(client, recorder)
  const original = client.query as Method
  // A statement prepared by name may be run again without its text.
  const prepared = new Map<string, string>()
  client.query = function (this: unknown, ...args: unknown[]): unknown {
    const config = args[0] as { text?: unknown; name?: unknown; callback?: unknown; submit?: unknown; cursor?: { text?: unknown } } | string | null | undefined
    if (config === null || config === undefined) return original.apply(this, args)
    const submittable = typeof config === "object" && typeof config.submit === "function"
    let text = typeof config === "string" ? config : typeof config.text === "string" ? config.text : typeof config.cursor?.text === "string" ? config.cursor.text : undefined
    if (typeof config === "object" && typeof config.name === "string") {
      if (text === undefined) text = prepared.get(config.name)
      else if (prepared.size < 1000) prepared.set(config.name, text)
    }
    const finish = recorder.begin(text ?? "", "postgres")
    const done = (callback: Method): Method => function (this: unknown, error: unknown, result: unknown, ...rest: unknown[]): unknown {
      finish(error === null || error === undefined ? { rows: rowsOf(result) } : { failed: true, error })
      return callback.apply(this, [error, result, ...rest])
    }
    const passed = [...args]
    let hasCallback = false
    for (let i = 1; i < passed.length && i < 3; i += 1) if (typeof passed[i] === "function") { passed[i] = done(passed[i] as Method); hasCallback = true }
    if (!hasCallback && typeof config === "object" && typeof config.callback === "function") {
      hasCallback = true
      if (submittable) (config as { callback: unknown }).callback = done(config.callback as Method)
      else passed[0] = { ...config, callback: done(config.callback as Method) }
    }
    if (submittable) observeSubmittable(config as Target, finish)
    let result: unknown
    try { result = original.apply(this, passed) } catch (error) {
      finish({ failed: true, error })
      throw error
    }
    if (hasCallback || submittable || !isThenable(result)) return result
    return result.then(
      (value) => { finish({ rows: rowsOf(value) }); return value },
      (error: unknown) => { finish({ failed: true, error }); throw error },
    )
  }
}

function instrumentPool(pool: Target, recorder: QueryRecorder): void {
  owners.set(pool, recorder)
  const connect = pool.connect as Method
  // `pool.query` runs through `connect` too, so every statement is seen once, on the client that runs it.
  pool.connect = function (this: unknown, callback?: unknown): unknown {
    if (typeof callback === "function") {
      // A queued request is served from whoever releases a client: the callback stays in its own caller's context.
      const bound = AsyncResource.bind(callback as Method)
      return connect.call(this, (error: unknown, client: unknown, release: unknown) => {
        if (client !== undefined && client !== null) instrumentClient(client as Target, recorder)
        return bound(error, client, release)
      })
    }
    return (connect.call(this) as PromiseLike<unknown>).then((client) => { instrumentClient(client as Target, recorder); return client })
  }
}

/**
 * Records every statement of a node-postgres `Pool` or `Client`. It wraps the methods of the object you pass and returns that same
 * object, so it is what you hand to `drizzle()` and to the framework; results, errors, transactions and `instanceof` are unchanged.
 */
export function monitorPg<T extends object>(monitor: QueryMonitor, poolOrClient: T): T {
  const recorder = recorderOf(monitor)
  const target = poolOrClient as unknown as Target
  const owner = owners.get(target)
  if (owner === recorder) return poolOrClient
  if (owner !== undefined) throw new ConfigurationError("This node-postgres object is already monitored by another query monitor. Fix: wrap each pool or client once.")
  if (typeof target.query !== "function") throw new ConfigurationError("monitorPg needs a node-postgres Pool or Client. Fix: pass the object you create with new Pool() or new Client().")
  if (typeof target.totalCount === "number" && typeof target.connect === "function") instrumentPool(target, recorder)
  else instrumentClient(target, recorder)
  return poolOrClient
}
