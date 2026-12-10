import { sql, type SQL } from "drizzle-orm"
import type { AdminPortsBinding } from "@xonava/core/admin"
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

function toSql(text: string, values: readonly unknown[] = []): SQL {
  const parts = text.split("?")
  if (parts.length - 1 !== values.length) throw new RangeError(`${parts.length - 1} placeholders for ${values.length} values`)
  const chunks: SQL[] = []
  parts.forEach((part, index) => { chunks.push(sql.raw(part)); if (index < values.length) chunks.push(sql`${values[index]}`) })
  return sql.join(chunks, sql.raw(""))
}

let savepoints = 0

/**
 * A pool-shaped view of one Drizzle database or transaction. Its connections run on the same connection; `beginTransaction`,
 * `commit` and `rollback` become a savepoint, its release and a rollback to it, so a store that keeps its own transaction commits
 * with the operation's and an error rolls both back. Outside a transaction (the read path) the three are no-ops and every
 * statement commits by itself: only reads run there.
 */
export function mySqlPoolOverDatabase(db: Executor, inTransaction: boolean): MySqlOperationPool {
  const run = async (text: string, values?: unknown[]) => (await db.execute(toSql(text, values))) as [never, unknown]
  const connection = (): MySqlOperationConnection => {
    const name = `xonava_op_${++savepoints}`
    const control = async (statement: string) => { if (inTransaction) await run(statement) }
    return {
      query: (text, values) => run(text, values),
      beginTransaction: () => control(`SAVEPOINT ${name}`),
      commit: () => control(`RELEASE SAVEPOINT ${name}`),
      rollback: async () => { await control(`ROLLBACK TO SAVEPOINT ${name}`); await control(`RELEASE SAVEPOINT ${name}`) },
      release() { /* the operation owns the connection */ },
    }
  }
  return { query: (text, values) => run(text, values), getConnection: async () => connection() }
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
