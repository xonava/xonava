import { sql, type SQL } from "drizzle-orm"
import type { AdminPortsBinding } from "@xonava/core/admin"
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

function toSql(text: string, values: readonly unknown[] = []): SQL {
  const chunks = text.split(/(\$\d+)/).map((part) => {
    const match = /^\$(\d+)$/.exec(part)
    if (match === null) return sql.raw(part)
    const index = Number(match[1]) - 1
    if (index >= values.length) throw new RangeError(`Placeholder ${part} has no value`)
    return sql`${values[index]}`
  })
  return sql.join(chunks, sql.raw(""))
}

let savepoints = 0

/**
 * A pool-shaped view of one Drizzle database or transaction. Its `connect()` clients run on the same connection; their
 * `BEGIN`, `COMMIT` and `ROLLBACK` become a savepoint, its release and a rollback to it. Inside the operation's transaction, a
 * store that keeps its own transaction therefore commits with the operation's, and an error rolls both back. Outside a
 * transaction (the read path) the three statements are no-ops and every statement commits by itself: only reads run there.
 */
export function pgPoolOverDatabase(db: Executor, inTransaction: boolean): PgOperationPool {
  const run = async (text: string, values?: unknown[]) => (await db.execute(toSql(text, values))) as { rows: never[]; rowCount: number | null }
  const client = (): PgOperationClient => {
    const name = `xonava_op_${++savepoints}`
    return {
      async query(text, values) {
        const control = /^\s*(BEGIN|COMMIT|ROLLBACK)\s*;?\s*$/i.exec(text)
        if (control === null) return run(text, values)
        if (!inTransaction) return { rows: [], rowCount: null }
        switch (control[1]!.toUpperCase()) {
          case "BEGIN": return run(`SAVEPOINT ${name}`)
          case "COMMIT": return run(`RELEASE SAVEPOINT ${name}`)
          default: await run(`ROLLBACK TO SAVEPOINT ${name}`); return run(`RELEASE SAVEPOINT ${name}`)
        }
      },
      release() { /* the operation owns the connection */ },
    }
  }
  return { query: (text, values) => run(text, values), connect: async () => client() }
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
