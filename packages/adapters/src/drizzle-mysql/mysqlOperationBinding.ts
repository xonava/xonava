import { sql, type SQL } from "drizzle-orm"
import type { AdminPortsBinding } from "@xonava/core/admin"
import { ConfigurationError } from "@xonava/core/domain"
import type { PersistenceProvider } from "@xonava/core/persistence"
import type { MySqlDatabaseLike } from "./drizzleRepository"
import { mySqlSessions, mySqlTransactionScopes } from "./mysqlSessions"

/** The part of mysql2's pool and connection the framework's MySQL stores call (promise API; results are `[rows, fields]`). */
export interface MySqlOperationConnection {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  query<T = any>(text: string, values?: unknown[]): Promise<[T, unknown]>
  beginTransaction(): Promise<void>
  commit(): Promise<void>
  rollback(): Promise<void>
  release(): void
}
export interface MySqlOperationPool {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  query<T = any>(text: string, values?: unknown[]): Promise<[T, unknown]>
  getConnection(): Promise<MySqlOperationConnection>
}

/** What `bindMySqlAdminPorts` hands the builder: the stores of this package, built over the operation's transaction. */
export interface MySqlOperationStores {
  /** For the Drizzle stores (`createDrizzleMySqlJobStore`, ...). */
  readonly session: MySqlDatabaseLike
  /** For the pool-based stores (`DrizzleMySqlWorkflowStore`, `MySqlAtomicRecordBackend`, ...): same queries, on the operation's transaction. */
  readonly pool: MySqlOperationPool
}

interface Executor { execute(query: SQL): Promise<unknown> }

/** One bound value as mysql2's `query` writes it: an array is a list (`a, b`), a nested array a parenthesized one (`(a, b), (c, d)`). Drizzle would parenthesize every array, which turns `IN (?)` into `IN ((a, b))`. */
function toValue(value: unknown): SQL {
  if (!Array.isArray(value)) return sql`${value}`
  return sql.join(value.map((entry) => (Array.isArray(entry) ? sql`(${toValue(entry)})` : sql`${entry}`)), sql.raw(", "))
}

function toSql(text: string, values: readonly unknown[] = []): SQL {
  const parts = text.split("?")
  if (parts.length - 1 !== values.length) throw new RangeError(`${parts.length - 1} placeholders for ${values.length} values`)
  const chunks: SQL[] = []
  parts.forEach((part, index) => { chunks.push(sql.raw(part)); if (index < values.length) chunks.push(toValue(values[index])) })
  return sql.join(chunks, sql.raw(""))
}

let savepoints = 0

function stripLeadingNoise(text: string): string {
  let rest = text
  for (;;) {
    const next = rest.replace(/^\s+/, "").replace(/^\/\*[\s\S]*?\*\//, "").replace(/^(--\s|#)[^\n]*(\n|$)/, "")
    if (next === rest) return next
    rest = next
  }
}

const CONTROL_START = /^(BEGIN|START|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|XA|LOCK|UNLOCK)\b|^SET\s+(GLOBAL\s+|SESSION\s+|LOCAL\s+)?(TRANSACTION|AUTOCOMMIT|@@(session\.|global\.)?(autocommit|transaction_isolation|tx_isolation))/i

/**
 * Throws for a transaction-control statement sent as text: the connection's own methods are the only supported way to
 * begin, commit or roll back, and running one raw could end the operation's transaction or change its isolation.
 */
function refuseControlText(text: string): void {
  const body = stripLeadingNoise(text)
  const fragments = /^(CREATE|ALTER)\b/i.test(body) ? [body] : body.split(";").map(stripLeadingNoise)
  if (fragments.some((fragment) => CONTROL_START.test(fragment))) {
    throw new ConfigurationError("A store issued a transaction-control statement as text, which the operation binding does not map (it maps only the connection's beginTransaction, commit and rollback), so it was not run. Fix: let the operation own the transaction, and remove BEGIN, COMMIT and ROLLBACK from the store (statement: " + body.slice(0, 60) + ")")
  }
}

/**
 * A pool-shaped view of one Drizzle database or transaction. Its connections run on the same connection; `beginTransaction`,
 * `commit` and `rollback` become a savepoint, its release and a rollback to it, so a store that keeps its own transaction commits
 * with the operation's and an error rolls both back. Outside a transaction (the read path) they throw, so a write cannot silently run statement by statement. A
 * transaction-control statement sent as text is refused.
 */
export function mySqlPoolOverDatabase(db: Executor, inTransaction: boolean): MySqlOperationPool {
  const run = async (text: string, values?: unknown[]) => (await db.execute(toSql(text, values))) as [never, unknown]
  const connection = (): MySqlOperationConnection => {
    const name = `xonava_op_${++savepoints}`
    const control = async (statement: string) => {
      if (!inTransaction) throw new ConfigurationError("A store tried to open or end a transaction outside the operation's transaction (the read binding), where only reads may run. Fix: run writes inside an operation with required atomicity.")
      await run(statement)
    }
    return {
      query: async (text, values) => { refuseControlText(text); return run(text, values) },
      beginTransaction: () => control(`SAVEPOINT ${name}`),
      commit: () => control(`RELEASE SAVEPOINT ${name}`),
      rollback: async () => { await control(`ROLLBACK TO SAVEPOINT ${name}`); await control(`RELEASE SAVEPOINT ${name}`) },
      release() { /* the operation owns the connection */ },
    }
  }
  return { query: async (text, values) => { refuseControlText(text); return run(text, values) }, getConnection: async () => connection() }
}

/**
 * Binds the stores an operator tool uses to the persistence of each action. `build` runs once per action with the stores' session
 * and pool already on that action's transaction; a mutating action's store writes then commit or roll back with its audit
 * record. The binding it returns declares that (`joinsOperationTransaction: true`). `build` must be cheap: it also runs once
 * against the environment's own persistence to see which optional ports exist.
 */
export function bindMySqlAdminPorts<T extends object>(build: (stores: MySqlOperationStores) => T): AdminPortsBinding<T> {
  return {
    joinsOperationTransaction: true,
    bind(persistence: PersistenceProvider): T {
      const session = mySqlSessions.resolve(persistence)
      return build({ session, pool: mySqlPoolOverDatabase(session as unknown as Executor, mySqlTransactionScopes.has(session)) })
    },
  }
}
