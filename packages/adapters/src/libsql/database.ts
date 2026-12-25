import { ConfigurationError, PersistenceError, ValidationError } from "@xonava/core/domain"
import { statementShape } from "./statementText"

/** A value libSQL stores: what `bind()` accepts besides a boolean, which SQLite keeps as 0 or 1. */
export type LibsqlValue = null | string | number | bigint | ArrayBuffer

/** The members of a libSQL `ResultSet` the adapter reads. */
export interface LibsqlResultSet {
  readonly columns: readonly string[]
  readonly rows: readonly { readonly [index: number]: unknown }[]
  readonly rowsAffected: number
  readonly lastInsertRowid?: bigint | undefined
}

/** The members of a `@libsql/client` client the adapter calls. */
export interface LibsqlClient {
  readonly protocol: string
  execute(statement: { sql: string; args: (null | string | number | boolean | ArrayBuffer)[] }): Promise<LibsqlResultSet>
  batch(statements: { sql: string; args: (null | string | number | boolean | ArrayBuffer)[] }[], mode: "write"): Promise<LibsqlResultSet[]>
  sync(): Promise<unknown>
  reconnect(): unknown
}

export interface LibsqlDatabaseOptions {
  /**
   * Only for a remote client. A server can answer a plain read from a replica that is behind, and the protocol does not say so. By
   * default every statement, reads included, therefore runs in a write transaction, which libSQL always sends to the primary. Set this
   * to true when the server has no replicas: reads then run outside a write transaction. It is a statement about your deployment that
   * nothing can check; if it is wrong, a read the framework calls strong can be stale.
   */
  readonly singleNode?: boolean
}

export interface LibsqlResultMeta {
  /** The rows the statement inserted, updated or deleted. */
  readonly changes: number
  /** The rowid of the last insert, when the client reports one. Reading one above 2^53 throws. */
  readonly last_row_id: number | undefined
}

export interface LibsqlResult<T = Record<string, unknown>> {
  readonly success: true
  readonly results: T[]
  readonly meta: LibsqlResultMeta
}

export interface LibsqlStatement {
  bind(...values: unknown[]): LibsqlStatement
  all<T = Record<string, unknown>>(): Promise<LibsqlResult<T>>
  run<T = Record<string, unknown>>(): Promise<LibsqlResult<T>>
  first<T = unknown>(column: string): Promise<T | null>
  first<T = Record<string, unknown>>(): Promise<T | null>
  raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T[]>
}

/** The part of Cloudflare's `D1Database` that Drizzle's D1 driver and the `drizzle-d1` stores use, on a libSQL client. */
export interface LibsqlDatabase {
  prepare(sql: string): LibsqlStatement
  /** Runs statements this database prepared in one write transaction: every one of them commits, or none. */
  batch<T = Record<string, unknown>>(statements: readonly object[]): Promise<LibsqlResult<T>[]>
  exec(sql: string): Promise<never>
  withSession(constraint?: string): never
  dump(): Promise<never>
}

type BoundValue = null | string | number | boolean | ArrayBuffer
interface Prepared { readonly sql: string; readonly args: readonly BoundValue[] }

const UNSAFE_INTEGER = "The database holds an integer above 2^53 that a JavaScript number cannot represent, so it was not returned rounded. Fix: store such a value in a TEXT column, or select CAST(column AS TEXT)."

/** Copies the bytes: the statement may run after the caller has reused its buffer. */
const bytes = (value: ArrayBuffer | ArrayBufferView): ArrayBuffer => {
  const view = value instanceof ArrayBuffer ? new Uint8Array(value) : new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  return new Uint8Array(view).buffer
}

function boundValue(value: unknown, index: number): BoundValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value
  if (typeof value === "number") {
    if (Number.isFinite(value)) return value
    throw new ValidationError(`Parameter ${index + 1} is ${value}, which SQLite cannot store. Fix: bind a finite number or null.`)
  }
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return bytes(value)
  const type = value instanceof Date ? "Date" : typeof value
  throw new ValidationError(`Parameter ${index + 1} has the type ${type}, which the D1 database shape does not bind. Fix: bind a string, a finite number, a boolean, null or bytes (a bigint as text, a Date as epoch milliseconds).`)
}

function readValue(value: unknown): unknown {
  // D1 returns a blob as an array of byte values, and the column mappers of the stores are written for that.
  return value instanceof ArrayBuffer ? Array.from(new Uint8Array(value)) : value
}

const isUnsafeInteger = (error: unknown): boolean => error instanceof RangeError && /integer/i.test(error.message)

function rowid(value: bigint | undefined): number | undefined {
  if (value === undefined) return undefined
  const number = Number(value)
  if (!Number.isSafeInteger(number)) throw new PersistenceError(UNSAFE_INTEGER)
  return number
}

function resultOf(statement: Prepared, set: LibsqlResultSet): LibsqlResult<never> {
  const width = set.columns.length
  const results = set.rows.map((row) => Object.fromEntries(set.columns.map((column, i) => [column, readValue(row[i])])))
  // The local client reports 0 changed rows for a statement with RETURNING. RETURNING gives one row for each row the statement changed.
  const changes = set.rowsAffected > 0 || width === 0 || statementShape(statement.sql).readOnly ? set.rowsAffected : set.rows.length
  const meta = { changes, get last_row_id() { return rowid(set.lastInsertRowid) } }
  return { success: true, results: results as never[], meta }
}

const SYNC_NOT_SUPPORTED = /SyncNotSupported/

/** A replica answers `sync()`, or fails to reach its primary. Only a plain local database says that it has nothing to sync with. */
async function isPlainFile(client: LibsqlClient): Promise<boolean> {
  try {
    await client.sync()
    return false
  } catch (error) {
    return error instanceof Error && SYNC_NOT_SUPPORTED.test(error.message)
  }
}

interface LocalFile {
  /** An in-memory database exists only on its connection, so it must not be opened again. */
  readonly inMemory: boolean
}

async function check(client: LibsqlClient): Promise<LocalFile> {
  const local = client.protocol === "file"
  if (local && !(await isPlainFile(client))) {
    throw new ConfigurationError("This libSQL client is an embedded replica (syncUrl), whose reads can be behind the primary, so it cannot carry the framework's strong reads. Fix: connect to the primary with its libsql: or https: URL, or use a plain file: database without syncUrl.")
  }
  const row = (await client.execute({ sql: "SELECT foreign_keys, 1 AS one FROM pragma_foreign_keys", args: [] })).rows[0]
  if (typeof row?.[1] !== "number") throw new ConfigurationError("The libSQL client does not return integers as numbers, which the D1 stores need. Fix: create the client with intMode \"number\" (the default); it refuses an integer above 2^53 instead of rounding it.")
  if (row[0] !== 1) throw new ConfigurationError("Foreign keys are not enforced on this libSQL connection, and the framework's tables rely on them as they do on D1. Fix: use a server or client build that enforces foreign keys by default.")
  return { inMemory: local && (await client.execute({ sql: "SELECT file FROM pragma_database_list WHERE name = 'main'", args: [] })).rows[0]?.[0] === "" }
}

const LOCK_CODES = new Set(["SQLITE_BUSY", "SQLITE_LOCKED"])
const isLockFailure = (error: unknown): boolean => LOCK_CODES.has(String((error as { code?: unknown } | null)?.code))

/** Lets timers and sockets run. */
const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve) })

/**
 * The calls of one local client, in turn. They block the process while they run, so waiting for each other costs nothing. A local call
 * never waits for the event loop by itself: without the yield, a loop of calls would keep every timer and request from running.
 */
const turns = new WeakMap<LibsqlClient, Promise<unknown>>()
function inTurn<T>(client: LibsqlClient, work: () => Promise<T>): Promise<T> {
  const turn = (turns.get(client) ?? Promise.resolve()).then(yieldToEventLoop).then(work)
  turns.set(client, turn.catch(() => undefined))
  return turn
}

/**
 * Runs a call on a local client. A statement that failed on a lock stays open on its connection until the garbage collector finds it,
 * and until then every commit on that connection fails. So the connections are opened again after such a failure, before the next call.
 */
function onLocalClient<T>(client: LibsqlClient, inMemory: boolean, work: () => Promise<T>): Promise<T> {
  return inTurn(client, async () => {
    try {
      return await work()
    } catch (error) {
      if (!inMemory && isLockFailure(error)) await client.reconnect()
      throw error
    }
  })
}

/**
 * Returns a libSQL client as the D1 database shape, for `drizzle()` from `drizzle-orm/d1` and everything in
 * `@xonava/adapters/drizzle-d1`, so libSQL runs the same SQLite stores and migrations as D1.
 *
 * The first statement also checks the client: an embedded replica, a client that does not return integers as numbers, and a
 * connection that does not enforce foreign keys are refused.
 *
 * Give the adapter a client of its own: after a lock failure on a local file it opens the client's connections again, which ends an
 * interactive transaction the application holds on the same client.
 */
export function createLibsqlDatabase(client: LibsqlClient, options: LibsqlDatabaseOptions = {}): LibsqlDatabase {
  if (typeof client?.execute !== "function" || typeof client.batch !== "function" || typeof client.sync !== "function" || typeof client.reconnect !== "function" || typeof client.protocol !== "string") {
    throw new ConfigurationError("createLibsqlDatabase needs a libSQL client. Fix: pass the result of createClient() from @libsql/client.")
  }
  const readsOnPrimary = client.protocol === "file" || options.singleNode === true
  const own = new WeakMap<object, Prepared>()

  let checked: Promise<LocalFile> | undefined
  const ready = (): Promise<LocalFile> => {
    checked ??= check(client).catch((error: unknown) => {
      // A database that could not be reached is asked again by the next statement.
      checked = undefined
      throw error
    })
    return checked
  }

  let explained = false

  const send = async (statements: readonly Prepared[], plainRead: boolean): Promise<LibsqlResultSet[]> => {
    for (const { sql, args } of statements) {
      const { parameters, readOnly } = statementShape(sql)
      if (parameters !== args.length) throw new ValidationError(`The statement needs ${parameters} values and ${args.length} were bound. Fix: bind exactly one value for each parameter.`)
      if (!readOnly && args.some((value) => typeof value === "string" && value.includes("\u0000"))) throw new ValidationError("A value holds the character U+0000. libSQL clients return text only up to that character, so the value would come back cut short. Fix: remove U+0000 from the input, or store the value as bytes.")
    }
    if (client.protocol === "file") {
      if (explained && statements.some(({ sql }) => !statementShape(sql).readOnly)) throw new ConfigurationError("This libSQL database has run an EXPLAIN. The local client leaves an explained statement open, and no write can commit until it is collected. Fix: explain statements on a client of their own and close it afterwards.")
      explained ||= statements.some(({ sql }) => statementShape(sql).explains)
    }
    const { inMemory } = await ready()
    const calls = statements.map(({ sql, args }) => ({ sql, args: [...args] }))
    const call = async (): Promise<LibsqlResultSet[]> => (plainRead ? [await client.execute(calls[0]!)] : client.batch(calls, "write"))
    try {
      const sets = await (client.protocol === "file" ? onLocalClient(client, inMemory, call) : call())
      if (sets.length !== calls.length) throw new PersistenceError("The libSQL client did not return one result for each statement of the batch, so the results cannot be matched.")
      return sets
    } catch (error) {
      if (isUnsafeInteger(error)) throw new PersistenceError(UNSAFE_INTEGER)
      throw error
    }
  }
  const one = async (statement: Prepared): Promise<LibsqlResultSet> => (await send([statement], readsOnPrimary && statementShape(statement.sql).readOnly))[0]!

  const prepare = (sql: string, args: readonly BoundValue[]): LibsqlStatement => {
    const self: Prepared = { sql, args }
    const all = async (): Promise<LibsqlResult<never>> => resultOf(self, await one(self))
    const statement: LibsqlStatement = {
      bind: (...values) => prepare(sql, values.map(boundValue)),
      all,
      run: all,
      first: async (column?: string): Promise<never | null> => {
        const row = (await all()).results[0] as Record<string, unknown> | undefined
        if (row === undefined) return null
        if (column === undefined) return row as never
        if (!Object.hasOwn(row, column)) throw new ConfigurationError(`first() was asked for a column the statement does not return ("${column}"). Fix: name a column of the statement.`)
        return row[column] as never
      },
      raw: async (rawOptions) => {
        const set = await one(self)
        const rows: unknown[][] = set.rows.map((row) => set.columns.map((_, i) => readValue(row[i])))
        return (rawOptions?.columnNames === true ? [[...set.columns], ...rows] : rows) as never[]
      },
    }
    own.set(statement, self)
    return statement
  }

  return {
    prepare: (sql) => prepare(sql, []),
    async batch<T>(statements: readonly object[]): Promise<LibsqlResult<T>[]> {
      if (statements.length === 0) throw new ConfigurationError("batch() was given no statements. Fix: skip the call when there is nothing to run.")
      const prepared = statements.map((statement) => own.get(statement) ?? (() => { throw new ConfigurationError("batch() was given a statement that this database did not prepare. Fix: call prepare() on the same database.") })())
      return (await send(prepared, false)).map((set, i) => resultOf(prepared[i]!, set))
    },
    exec: () => Promise.reject(new ConfigurationError("exec() is not supported on libSQL. Fix: pass prepared statements to batch(), or call executeMultiple() on the libSQL client.")),
    withSession: () => { throw new ConfigurationError("withSession() is not supported on libSQL: there is no D1 session bookmark. Fix: use the database itself; its reads go to the primary.") },
    dump: () => Promise.reject(new ConfigurationError("dump() is not supported on libSQL. Fix: use the backup tools of your libSQL server, or copy the database file while nothing writes to it.")),
  }
}
