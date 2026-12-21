import type { ScaleStatement } from "./scaleSuite.js"

/** The SQL and parameters of a `query`/`execute` call in any of the drivers' call shapes (text, or a config object, then values). */
function statementOf(first: unknown, second: unknown): ScaleStatement | undefined {
  if (typeof first === "string") return { sql: first, params: Array.isArray(second) ? second : [] }
  if (typeof first === "object" && first !== null) {
    const config = first as { text?: unknown; sql?: unknown; values?: unknown }
    const sql = typeof config.text === "string" ? config.text : config.sql
    if (typeof sql === "string") return { sql, params: Array.isArray(config.values) ? config.values : Array.isArray(second) ? second : [] }
  }
  return undefined
}

/** Wraps `object[method]` on this one instance so every call is recorded before it runs. */
function patchMethod(object: object, method: string, sink: ScaleStatement[]): void {
  const original = (object as Record<string, unknown>)[method] as (...args: unknown[]) => unknown
  ;(object as Record<string, unknown>)[method] = (...args: unknown[]) => {
    const statement = statementOf(args[0], args[1])
    if (statement !== undefined) sink.push(statement)
    return original.apply(object, args)
  }
}

/**
 * Records every statement of a `pg.Pool`. `Pool.query` itself checks a client out through `connect`, so patching the clients that
 * `connect` hands out (callback and promise forms) sees each statement once, however the store reaches the pool.
 */
export function recordPgPool(pool: object, sink: ScaleStatement[]): void {
  const connect = (pool as { connect(...args: unknown[]): unknown }).connect.bind(pool)
  const patched = new WeakSet<object>()
  const patch = (client: object) => { if (!patched.has(client)) { patched.add(client); patchMethod(client, "query", sink) } return client }
  ;(pool as { connect(...args: unknown[]): unknown }).connect = (...args: unknown[]) => {
    const callback = args[0]
    if (typeof callback === "function") return connect((error: unknown, client: object | undefined, done: unknown) => { if (client) patch(client); (callback as (...a: unknown[]) => void)(error, client, done) })
    return (connect() as Promise<object>).then(patch)
  }
}

/** Records every statement of a `mysql2/promise` pool and of its connections, prepared or not. */
export function recordMySqlPool(pool: object, sink: ScaleStatement[]): void {
  patchMethod(pool, "query", sink)
  patchMethod(pool, "execute", sink)
  const getConnection = (pool as unknown as { getConnection(): Promise<object> }).getConnection.bind(pool)
  const patched = new WeakSet<object>()
  ;(pool as unknown as { getConnection(): Promise<object> }).getConnection = async () => {
    const connection = await getConnection()
    if (!patched.has(connection)) { patched.add(connection); patchMethod(connection, "query", sink); patchMethod(connection, "execute", sink) }
    return connection
  }
}

type D1Meta = { rows_read?: number }
type D1Result = { meta?: D1Meta }
interface D1StatementLike { bind(...values: unknown[]): D1StatementLike; run(): Promise<D1Result>; all(): Promise<D1Result>; first(column?: string): Promise<unknown>; raw(options?: unknown): Promise<unknown> }
interface D1Like { prepare(sql: string): D1StatementLike; batch(statements: D1StatementLike[]): Promise<D1Result[]> }

const readOnly = /^\s*\(?\s*(select|with)\b/i

/**
 * Wraps a D1 binding: records each statement when it runs and sums the `rows_read` the driver reports. `first` and `raw` return
 * no metadata, so a read-only statement run that way is read once more through `all()` to learn what it cost.
 */
export function recordD1<T extends D1Like>(db: T, sink: ScaleStatement[], reads: { rows: number }): T {
  const wrap = (inner: D1StatementLike, sql: string, params: readonly unknown[]): D1StatementLike & { inner: D1StatementLike; sql: string; params: readonly unknown[] } => {
    const note = (result: D1Result) => { reads.rows += result.meta?.rows_read ?? 0; return result }
    const record = () => { sink.push({ sql, params }) }
    return {
      inner, sql, params,
      bind: (...values) => wrap(inner.bind(...values), sql, values),
      run: async () => { record(); return note(await inner.run()) },
      all: async () => { record(); return note(await inner.all()) },
      first: async (column) => { record(); if (readOnly.test(sql)) note(await inner.all()); return inner.first(column) },
      raw: async (options) => { record(); if (readOnly.test(sql)) note(await inner.all()); return inner.raw(options) },
    }
  }
  return new Proxy(db, {
    get(target, property) {
      if (property === "prepare") return (sql: string) => wrap(target.prepare(sql), sql, [])
      if (property === "batch") return async (statements: Array<D1StatementLike & { inner?: D1StatementLike; sql?: string; params?: readonly unknown[] }>) => {
        for (const statement of statements) if (statement.sql !== undefined) sink.push({ sql: statement.sql, params: statement.params ?? [] })
        const results = await target.batch(statements.map((statement) => statement.inner ?? statement))
        for (const result of results) reads.rows += result.meta?.rows_read ?? 0
        return results
      }
      const value = (target as Record<string | symbol, unknown>)[property]
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value
    },
  })
}
