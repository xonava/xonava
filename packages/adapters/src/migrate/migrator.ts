import type { AdminSchemaPorts, SchemaApplyResult, SchemaState, SchemaStatusView } from "@xonava/core/admin"
import { ConfigurationError } from "@xonava/core/domain"
import type { IoContext } from "@xonava/core/operation"
import { classifySchema, type SchemaClassification } from "./classify"
import type { MigrationDialect } from "./sources"
import { failureMessage } from "./sources"

/** What a database session reads: the recorded migration ids (null without a version table) and whether framework tables exist. */
export interface SchemaRead {
  readonly recorded: readonly string[] | null
  readonly hasFrameworkTables: boolean
}

/** One connection's worth of schema operations. The dialect driver implements it; the migrator never touches SQL. */
export interface SchemaSession {
  read(): Promise<SchemaRead>
  /** Compares the live columns with the shipped schema; throws a `ConfigurationError` naming tables and columns. */
  columns(): Promise<void>
  /** Applies one shipped migration, in full or (on D1, atomically) not at all. Throws on failure. */
  apply(id: string): Promise<void>
  /** Whether the exclusive lock is still held (a D1 lease can expire); true where the lock lives on the session. */
  holdsLock(): Promise<boolean>
}

export const SCHEMA_LOCKED: unique symbol = Symbol("xonava.schema.locked")

export interface SchemaDriver {
  readonly dialect: MigrationDialect
  /** The migration ids this build ships, in order. */
  readonly shipped: readonly string[]
  /** The id of the migration that creates the schema version table: earlier ids are only recorded by it. */
  readonly versionMigration: string
  /** Every shipped file is idempotent (PostgreSQL), so an unrecorded database is applied again from the start rather than refused. */
  readonly rerunnable?: boolean
  /** Runs `work` on a session. An exclusive session holds the apply lock; when another applier holds it, `work` does not run and `SCHEMA_LOCKED` is returned. */
  session<T>(exclusive: boolean, work: (session: SchemaSession) => Promise<T>): Promise<T | typeof SCHEMA_LOCKED>
}

function viewOf(driver: SchemaDriver, c: SchemaClassification, columns: SchemaStatusView["columns"]): SchemaStatusView {
  const pending = new Set(c.pending)
  return {
    dialect: driver.dialect, state: c.state,
    migrations: driver.shipped.map((id) => ({ id, applied: !pending.has(id) })),
    pending: c.pending, unknown: c.unknown,
    ...(columns === undefined ? {} : { columns }),
    canApply: c.canApply,
    ...(c.explanation === undefined ? {} : { reason: c.explanation }),
  }
}

async function classified(driver: SchemaDriver, session: SchemaSession): Promise<SchemaClassification> {
  const read = await session.read()
  return classifySchema({ shipped: driver.shipped, recorded: read.recorded, hasFrameworkTables: read.hasFrameworkTables, versionMigration: driver.versionMigration, ...(driver.rerunnable === true ? { rerunnable: true } : {}) })
}

const stopped = (io: IoContext | undefined): "ABORTED" | "DEADLINE" | undefined =>
  io?.signal?.aborted === true ? "ABORTED" : io?.deadline !== undefined && Date.now() >= io.deadline.expiresAt.getTime() ? "DEADLINE" : undefined

/**
 * The schema port of one dialect driver: `status` reports, `apply` runs the missing shipped migrations in order under the
 * driver's exclusive lock. It stops at the first failure and says which migration failed; it refuses a database it cannot prove
 * (a newer schema, records out of order, unrecorded tables) before it runs anything.
 */
export function createSchemaMigrator(driver: SchemaDriver): AdminSchemaPorts {
  if (driver.shipped.length === 0 || !driver.shipped.includes(driver.versionMigration)) throw new ConfigurationError("A schema driver must ship its schema version migration")
  const versionIndex = driver.shipped.indexOf(driver.versionMigration)
  return Object.freeze({
    async status(): Promise<SchemaStatusView> {
      const outcome = await driver.session(false, async (session) => {
        const c = await classified(driver, session)
        let columns: SchemaStatusView["columns"]
        if (c.state === "current") {
          try { await session.columns(); columns = { ok: true } } catch (error) {
            if (!(error instanceof ConfigurationError)) throw error
            columns = { ok: false, problem: failureMessage(error) }
          }
        }
        return viewOf(driver, c, columns)
      })
      if (outcome === SCHEMA_LOCKED) throw new ConfigurationError("A shared migration session reported a lock it cannot hold, which is a bug in the migrator. Fix: report this error to the xonava maintainers with the driver and version.")
      return outcome
    },

    async apply(io?: IoContext): Promise<SchemaApplyResult> {
      const outcome = await driver.session(true, async (session): Promise<SchemaApplyResult> => {
        const before = await classified(driver, session)
        if (!before.canApply) return { applied: false, reason: before.reason!, state: before.state, migrations: [], remaining: before.pending }
        const done: string[] = []
        const midway = (): SchemaState => (done.length === 0 ? before.state : "pending")
        let remaining = before.pending
        for (const id of before.pending) {
          const why = stopped(io)
          if (why !== undefined) return { applied: false, reason: why, state: midway(), migrations: done, remaining }
          if (!(await session.holdsLock())) return { applied: false, reason: "SCHEMA_LOCKED", state: midway(), migrations: done, remaining }
          try {
            await session.apply(id)
            // From the version migration on, every migration records itself: a file that ran without recording is a failure, not a success.
            if (driver.shipped.indexOf(id) >= versionIndex && !(await session.read()).recorded?.includes(id)) throw new Error(`the migration ran but is not recorded in the schema version table`)
          } catch (error) {
            return { applied: false, reason: "MIGRATION_FAILED", state: midway(), migrations: done, remaining, failed: { id, message: failureMessage(error) } }
          }
          done.push(id)
          remaining = remaining.slice(1)
        }
        return { applied: true, state: "current", migrations: done, remaining: [] }
      })
      if (outcome !== SCHEMA_LOCKED) return outcome
      // Another applier holds the lock: report what is still missing without touching anything.
      const peek = await driver.session(false, (session) => classified(driver, session)).catch(() => undefined)
      return { applied: false, reason: "SCHEMA_LOCKED", migrations: [], remaining: peek === undefined || peek === SCHEMA_LOCKED ? [] : peek.pending }
    },
  })
}
