import { sql, type SQL } from "drizzle-orm"
import type { AdminPortsBinding } from "@xonava/core/admin"
import { ConfigurationError } from "@xonava/core/domain"
import type { PersistenceProvider } from "@xonava/core/persistence"
import type { DrizzleSessionLike } from "./drizzleRepository"
import { pgRawDatabases, pgSessions } from "./pgSessions"

/** The part of node-postgres' `Pool` and `PoolClient` the framework's PostgreSQL stores call. */
export interface PgOperationClient {
  query<TRow = Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: TRow[]; rowCount: number | null }>
  release(): void
}
export interface PgOperationPool {
  query<TRow = Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: TRow[]; rowCount: number | null }>
  connect(): Promise<PgOperationClient>
}

/** What `bindPgAdminPorts` hands the builder: the stores of this package, built over the operation's transaction. */
export interface PgOperationStores {
  /** For the Drizzle stores (`createDrizzleJobStore`, ...). */
  readonly session: DrizzleSessionLike
  /** For the pool-based stores (`DrizzlePgWorkflowStore`, `PgAtomicRecordBackend`, `DrizzleJobProgressStore`): same queries, on the operation's transaction. */
  readonly pool: PgOperationPool
}

interface Executor { execute(query: SQL): Promise<unknown> }

/**
 * A JavaScript array of strings is one `text[]` parameter, as node-postgres binds it; Drizzle's `sql` template would expand it into a
 * list of scalar parameters (`($1, $2)`), which `= ANY($n)` cannot take. Other array contents have no defined binding here and are refused.
 */
function textArrayParameter(values: readonly unknown[]): SQL {
  const elements = values.map((value) => {
    if (typeof value !== "string") throw new TypeError("Only arrays of strings can be bound as a parameter")
    return `"${value.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"")}"`
  })
  return sql`${`{${elements.join(",")}}`}::text[]`
}

function toSql(text: string, values: readonly unknown[] = []): SQL {
  const chunks = text.split(/(\$\d+)/).map((part) => {
    const match = /^\$(\d+)$/.exec(part)
    if (match === null) return sql.raw(part)
    const index = Number(match[1]) - 1
    if (index >= values.length) throw new RangeError(`Placeholder ${part} has no value`)
    const value = values[index]
    return Array.isArray(value) ? textArrayParameter(value) : sql`${value}`
  })
  return sql.join(chunks, sql.raw(""))
}

let savepoints = 0

function stripLeadingNoise(text: string): string {
  let rest = text
  for (;;) {
    const next = rest.replace(/^\s+/, "").replace(/^\/\*[\s\S]*?\*\//, "").replace(/^--[^\n]*(\n|$)/, "")
    if (next === rest) return next
    rest = next
  }
}

const CONTROL_START = /^(BEGIN|START|COMMIT|END|ROLLBACK|ABORT|SAVEPOINT|RELEASE)\b|^PREPARE\s+TRANSACTION\b|^SET\s+(LOCAL\s+|SESSION\s+)?(TRANSACTION|SESSION\s+CHARACTERISTICS)\b/i
const PLAIN_CONTROL = /^(?:(BEGIN|COMMIT|END|ROLLBACK|ABORT)(?:\s+(?:WORK|TRANSACTION))?|(START)\s+TRANSACTION)\s*;?\s*$/i

/**
 * Classifies one SQL text: `undefined` when it is not transaction control, else the plain form it maps to. Any other
 * transaction-control statement (isolation levels, savepoints, `ROLLBACK TO`, `SET TRANSACTION`, ...) throws: running it raw
 * could end the operation's transaction or change its isolation.
 */
function classifyPgControl(text: string): "begin" | "commit" | "rollback" | undefined {
  const body = stripLeadingNoise(text)
  const fragments = /^(DO|CREATE|ALTER)\b/i.test(body) ? [body] : body.split(";").map(stripLeadingNoise)
  if (!fragments.some((fragment) => CONTROL_START.test(fragment))) return undefined
  const plain = PLAIN_CONTROL.exec(body)
  if (plain === null) throw new ConfigurationError("A store issued a transaction-control statement the operation binding cannot map to a savepoint, so it was not run. Fix: let the operation own the transaction, and remove BEGIN, COMMIT and ROLLBACK from the store (statement: " + body.slice(0, 60) + ")")
  const word = (plain[1] ?? plain[2])!.toUpperCase()
  return word === "BEGIN" || word === "START" ? "begin" : word === "ROLLBACK" || word === "ABORT" ? "rollback" : "commit"
}

/** The OID of `timestamptz`. The Drizzle session hands timestamps back as text, the pg pool as `Date`: the stores written for the pool expect `Date`. */
const TIMESTAMPTZ_OID = 1184
interface PgResult { rows: never[]; rowCount: number | null; fields?: readonly { readonly name: string; readonly dataTypeID: number }[] }

function withTimestamps(result: PgResult): PgResult {
  const columns = (result.fields ?? []).filter((field) => field.dataTypeID === TIMESTAMPTZ_OID).map((field) => field.name)
  if (columns.length === 0) return result
  const rows = result.rows.map((row) => {
    const copy: Record<string, unknown> = { ...(row as Record<string, unknown>) }
    for (const column of columns) if (typeof copy[column] === "string") copy[column] = new Date(copy[column] as string)
    return copy
  })
  return { ...result, rows: rows as never[] }
}

/**
 * A pool-shaped view of one Drizzle database or transaction. Its `connect()` clients run on the same connection; their
 * `BEGIN`, `COMMIT` and `ROLLBACK` become a savepoint, its release and a rollback to it. Inside the operation's transaction, a
 * store that keeps its own transaction therefore commits with the operation's, and an error rolls both back. Outside a
 * transaction (the read path) a transaction-control statement throws, so a write cannot silently run statement by statement.
 */
export function pgPoolOverDatabase(db: Executor, inTransaction: boolean): PgOperationPool {
  const run = async (text: string, values?: unknown[]) => withTimestamps((await db.execute(toSql(text, values))) as PgResult)
  const client = (): PgOperationClient => {
    const name = `xonava_op_${++savepoints}`
    return {
      async query(text, values) {
        const kind = classifyPgControl(text)
        if (kind === undefined) return run(text, values)
        if (!inTransaction) throw new ConfigurationError("A store tried to open or end a transaction outside the operation's transaction (the read binding), where only reads may run. Fix: run writes inside an operation with required atomicity.")
        switch (kind) {
          case "begin": return run(`SAVEPOINT ${name}`)
          case "commit": return run(`RELEASE SAVEPOINT ${name}`)
          default: await run(`ROLLBACK TO SAVEPOINT ${name}`); return run(`RELEASE SAVEPOINT ${name}`)
        }
      },
      release() { /* the operation owns the connection */ },
    }
  }
  return { query: async (text, values) => { if (classifyPgControl(text) !== undefined) throw new ConfigurationError("Transaction control must go through a client from connect(); it was not run"); return run(text, values) }, connect: async () => client() }
}

/**
 * Binds the stores an operator tool uses to the persistence of each action. `build` runs once per action with the stores' session
 * and pool already on that action's transaction; a mutating action's store writes then commit or roll back with its audit
 * record. The binding it returns declares that (`joinsOperationTransaction: true`). `build` must be cheap: it also runs once
 * against the environment's own persistence to see which optional ports exist.
 */
export function bindPgAdminPorts<T extends object>(build: (stores: PgOperationStores) => T): AdminPortsBinding<T> {
  return {
    joinsOperationTransaction: true,
    bind(persistence: PersistenceProvider): T {
      const raw = pgRawDatabases.resolve(persistence)
      return build({ session: pgSessions.resolve(persistence), pool: pgPoolOverDatabase(raw.db as unknown as Executor, raw.inTransaction) })
    },
  }
}
