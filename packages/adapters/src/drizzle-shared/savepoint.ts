import { sql, type SQL } from "drizzle-orm"
import { savepointRollbackFailure } from "@xonava/core/persistence"
import { assertTransactionIoActive } from "./transactionOutcome"
import { classifyPersistenceFailure, type DrizzleDialect } from "./errors"
import type { IoContext } from "@xonava/core/operation"

/** The part of a Drizzle transaction the savepoint statements need. */
export interface SavepointExecutor {
  execute(query: SQL): Promise<unknown>
}

// A name only has to differ from every savepoint that is open on the same transaction at the same time; a process-wide counter does.
let sequence = 0

/**
 * The one implementation of `SavepointProvider.runInSavepoint` for the Drizzle adapters (PostgreSQL and MySQL share the SQL):
 * `SAVEPOINT`, the work, then `RELEASE SAVEPOINT`. A failure of the work, or of the release, rolls back to the savepoint and
 * releases it, and rethrows the original error; the transaction stays usable. When the rollback itself fails the transaction is in
 * an unknown state (MySQL has already discarded it after a deadlock, PostgreSQL after a lost connection): the error is core's
 * `savepointRollbackFailure`, carrying the original failure's classification so a whole-operation retry still sees a deadlock.
 *
 * An aborted or expired `io` never opens the savepoint.
 */
export async function runDrizzleSavepoint<TResult>(db: SavepointExecutor, dialect: DrizzleDialect, work: () => Promise<TResult>, io?: IoContext): Promise<TResult> {
  assertTransactionIoActive(io)
  const name = `xonava_sp_${++sequence}`
  await db.execute(sql.raw(`SAVEPOINT ${name}`))
  const rollback = async (failure: unknown): Promise<void> => {
    try {
      await db.execute(sql.raw(`ROLLBACK TO SAVEPOINT ${name}`))
      await db.execute(sql.raw(`RELEASE SAVEPOINT ${name}`))
    } catch (rollbackError) {
      throw savepointRollbackFailure(rollbackError, classifyPersistenceFailure(failure, dialect))
    }
  }
  let result: TResult
  try {
    result = await work()
  } catch (error) {
    await rollback(error)
    throw error
  }
  try {
    await db.execute(sql.raw(`RELEASE SAVEPOINT ${name}`))
  } catch (error) {
    await rollback(error)
    throw error
  }
  return result
}
