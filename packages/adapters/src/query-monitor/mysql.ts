import { AsyncResource } from "node:async_hooks"
import { ConfigurationError } from "@xonava/core/domain"
import { recorderOf, type FinishStatement, type QueryMonitor, type QueryRecorder } from "./monitor"

// mysql2's overloads cannot be restated: each wrapper passes the caller's arguments through unchanged.
type Method = (...args: unknown[]) => unknown
type Target = Record<string, unknown>

const owners = new WeakMap<object, QueryRecorder>()

function rowsOf(result: unknown): number | undefined {
  if (Array.isArray(result)) return result.length
  const affected = (result as { affectedRows?: unknown } | null | undefined)?.affectedRows
  return typeof affected === "number" ? affected : undefined
}

const callbackFor = (finish: FinishStatement, callback: Method): Method => function (this: unknown, error: unknown, result: unknown, ...rest: unknown[]): unknown {
  finish(error === null || error === undefined ? { rows: rowsOf(result) } : { failed: true, error })
  return callback.call(this, error, result, ...rest)
}

/**
 * Observes a command that has no callback (a stream or an event consumer) through its own `emit`, so no listener is added: adding an
 * `error` listener would swallow an error the application does not handle.
 */
function observeEvents(command: Target, finish: FinishStatement): void {
  const emit = command.emit as Method | undefined
  if (typeof emit !== "function") return
  let rows = 0
  command.emit = function (this: unknown, ...args: unknown[]): unknown {
    const [event, value] = args
    if (event === "result") {
      const affected = (value as { affectedRows?: unknown; constructor?: { name?: string } } | undefined)
      rows += affected?.constructor?.name === "ResultSetHeader" && typeof affected.affectedRows === "number" ? affected.affectedRows : 1
    } else if (event === "error") finish({ failed: true, error: value })
    else if (event === "end") finish({ rows })
    return emit.apply(this, args)
  }
}

function instrumentConnection(connection: Target, recorder: QueryRecorder): void {
  if (owners.has(connection)) return
  owners.set(connection, recorder)
  for (const name of ["query", "execute"] as const) {
    const original = connection[name] as Method | undefined
    if (typeof original !== "function") continue
    connection[name] = function (this: unknown, ...args: unknown[]): unknown {
      const first = args[0] as { sql?: unknown; onResult?: unknown; emit?: unknown } | string | null | undefined
      // Read before the call: the driver writes the formatted statement, with its values, back into the command.
      const text = typeof first === "string" ? first : typeof first?.sql === "string" ? first.sql : undefined
      if (text === undefined) return original.apply(this, args)
      const finish = recorder.begin(text, "mysql")
      const command = typeof first === "object" && typeof first?.emit === "function" ? first as Target : undefined
      const passed = [...args]
      let observed = false
      if (command !== undefined) {
        // `pool.query` hands the connection a ready command, with its callback on it.
        if (typeof command.onResult === "function") { command.onResult = callbackFor(finish, command.onResult as Method); observed = true }
      } else {
        for (let i = 1; i < passed.length && i < 3; i += 1) if (typeof passed[i] === "function") { passed[i] = callbackFor(finish, passed[i] as Method); observed = true }
      }
      let result: unknown
      try { result = original.apply(this, passed) } catch (error) {
        finish({ failed: true, error })
        throw error
      }
      if (!observed && typeof result === "object" && result !== null) observeEvents(result as Target, finish)
      return result
    }
  }
}

function instrumentPool(pool: Target, recorder: QueryRecorder): void {
  owners.set(pool, recorder)
  const getConnection = pool.getConnection as Method
  // `pool.query` and `pool.execute` run through `getConnection` too, so every statement is seen once.
  pool.getConnection = function (this: unknown, callback: unknown): unknown {
    if (typeof callback !== "function") return getConnection.call(this, callback)
    // A queued request is served from whoever releases a connection: the callback stays in its own caller's context.
    const bound = AsyncResource.bind(callback as Method)
    return getConnection.call(this, (error: unknown, connection: unknown) => {
      if (connection !== undefined && connection !== null) instrumentConnection(connection as Target, recorder)
      return bound(error, connection)
    })
  }
}

/** The callback-style object under a mysql2 pool or connection, which the promise API calls into. */
function coreOf(target: Target): { core: Target; pool: boolean } | undefined {
  const under = target.pool as Target | undefined
  if (typeof under?.getConnection === "function") return { core: under, pool: true }
  if (typeof target.getConnection === "function") return { core: target, pool: true }
  const connection = target.connection as Target | undefined
  if (typeof connection?.query === "function") return { core: connection, pool: false }
  return typeof target.query === "function" ? { core: target, pool: false } : undefined
}

/**
 * Records every statement of a mysql2 pool or connection, callback or promise API. It wraps the methods of the object under the one
 * you pass and returns that same object; results, errors, transactions, streaming and `instanceof` are unchanged.
 */
export function monitorMySql<T extends object>(monitor: QueryMonitor, poolOrConnection: T): T {
  const recorder = recorderOf(monitor)
  const found = coreOf(poolOrConnection as unknown as Target)
  if (found === undefined) throw new ConfigurationError("monitorMySql needs a mysql2 pool or connection. Fix: pass the object mysql.createPool() or mysql.createConnection() returned.")
  const owner = owners.get(found.core)
  if (owner === recorder) return poolOrConnection
  if (owner !== undefined) throw new ConfigurationError("This mysql2 object is already monitored by another query monitor. Fix: wrap each pool or connection once.")
  if (found.pool) instrumentPool(found.core, recorder)
  else instrumentConnection(found.core, recorder)
  return poolOrConnection
}
