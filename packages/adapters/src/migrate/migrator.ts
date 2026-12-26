import type { AdminSchemaPorts, SchemaApplyResult, SchemaRequest, SchemaState, SchemaStatusView } from "@xonava/core/admin"
import { ConfigurationError } from "@xonava/core/domain"
import type { IoContext } from "@xonava/core/operation"
import { FRAMEWORK_DOMAINS, FRAMEWORK_TABLE_DOMAINS, LEGACY_CHAINS, migrationsOf, domainOfMigration, resolveFrameworkDomains, type FrameworkDomain } from "../drizzle-shared/frameworkDomains"
import { classifySchema, recordsOf, type SchemaClassification } from "./classify"
import { indexesOfMigrations } from "./frameworkIndexes"
import type { MigrationDialect } from "./sources"
import { failureMessage } from "./sources"

/** What a database session reads: the recorded migration ids (null without a version table) and which of the asked tables exist. */
export interface SchemaRead {
  readonly recorded: readonly string[] | null
  readonly tables: readonly string[]
}

/** One connection's worth of schema operations. The dialect driver implements it; the migrator never touches SQL. */
export interface SchemaSession {
  read(tables: readonly string[]): Promise<SchemaRead>
  /** Compares the live columns of these domains with the shipped schema; throws a `ConfigurationError` naming tables and columns. */
  columns(domains: readonly FrameworkDomain[]): Promise<void>
  /** The names of every index the schema holds. */
  indexes(): Promise<readonly string[]>
  /** Applies one shipped migration, in full or (on D1, atomically) not at all. Throws on failure. */
  apply(id: string): Promise<void>
  /** Records ids in one statement, without running anything. */
  record(ids: readonly string[]): Promise<void>
  /** Whether the exclusive lock is still held (a D1 lease can expire); true where the lock lives on the session. */
  holdsLock(): Promise<boolean>
}

export const SCHEMA_LOCKED: unique symbol = Symbol("xonava.schema.locked")

export interface SchemaDriver {
  readonly dialect: MigrationDialect
  /** The migration ids this build ships, in order. */
  readonly shipped: readonly string[]
  /** The domains to apply and report (default: every domain); a request can name others. */
  readonly domains?: readonly FrameworkDomain[]
  /** Runs `work` on a session. An exclusive session holds the apply lock; when another applier holds it, `work` does not run and `SCHEMA_LOCKED` is returned. */
  session<T>(exclusive: boolean, work: (session: SchemaSession) => Promise<T>): Promise<T | typeof SCHEMA_LOCKED>
}

const stopped = (io: IoContext | undefined): "ABORTED" | "DEADLINE" | undefined =>
  io?.signal?.aborted === true ? "ABORTED" : io?.deadline !== undefined && Date.now() >= io.deadline.expiresAt.getTime() ? "DEADLINE" : undefined

/**
 * The schema port of one dialect driver. `status` reports; `apply` runs the missing migrations of the selected domains in order under
 * the driver's exclusive lock. It stops at the first failure and says which migration failed. It refuses a database it cannot prove
 * (newer, older, records out of order, tables nobody recorded) before it runs anything. A database of 0.14 is adopted: its tables are
 * compared with the shipped schema and its domains recorded.
 */
export function createSchemaMigrator(driver: SchemaDriver): AdminSchemaPorts {
  const { dialect, shipped } = driver
  if (!FRAMEWORK_DOMAINS.every((domain) => migrationsOf(shipped, [domain]).length > 0)) throw new ConfigurationError("A schema driver must ship every framework domain. Fix: pass the shipped migration ids of the dialect.")
  const configured = resolveFrameworkDomains(driver.domains)
  const tableDomains = FRAMEWORK_TABLE_DOMAINS[dialect]
  const tableNames = [...tableDomains.keys()]
  const select = (request: SchemaRequest | undefined): readonly FrameworkDomain[] => (request?.domains === undefined ? configured : resolveFrameworkDomains(request.domains))

  /** What differs between the tables of an old database and the ones the domains create; undefined when nothing does. */
  const difference = async (session: SchemaSession, read: SchemaRead, adopt: readonly string[]): Promise<string | undefined> => {
    const domains = FRAMEWORK_DOMAINS.filter((domain) => adopt.some((id) => domainOfMigration(id) === domain))
    const present = new Set(read.tables)
    const tables = tableNames.filter((name) => domains.includes(tableDomains.get(name)!) && !present.has(name))
    if (tables.length > 0) return `missing tables: ${tables.join(", ")}`
    try { await session.columns(domains) } catch (error) {
      if (!(error instanceof ConfigurationError)) throw error
      return failureMessage(error)
    }
    const live = new Set((await session.indexes()).map((name) => name.toLowerCase()))
    const indexes = [...indexesOfMigrations(dialect, adopt).keys()].filter((name) => !live.has(name))
    return indexes.length > 0 ? `missing indexes: ${indexes.join(", ")}` : undefined
  }

  const classified = async (session: SchemaSession, domains: readonly FrameworkDomain[]): Promise<SchemaClassification> => {
    const read = await session.read(tableNames)
    const found = classifySchema({ shipped, domains, recorded: read.recorded, tables: read.tables, tableDomains, legacy: LEGACY_CHAINS[dialect] })
    if (found.adopt.length === 0) return found
    const problem = await difference(session, read, found.adopt)
    return problem === undefined ? found : {
      ...found, state: "outdated", adopt: [], canApply: false, reason: "SCHEMA_OUTDATED",
      explanation: `the database records the migrations of 0.14, but its tables differ from what they create (${problem}); repair it, or run \`xonava migrate apply --yes\` with @xonava/adapters 0.14 first`,
    }
  }

  const viewOf = (c: SchemaClassification, domains: readonly FrameworkDomain[], columns: SchemaStatusView["columns"]): SchemaStatusView => {
    const missing = new Set([...c.pending, ...c.adopt])
    return {
      dialect, state: c.state,
      domains: FRAMEWORK_DOMAINS.map((name) => ({ name, selected: domains.includes(name), applied: c.applied.includes(name) })),
      migrations: migrationsOf(shipped, domains).map((id) => ({ id, applied: !missing.has(id) })),
      pending: c.pending, unknown: c.unknown,
      ...(columns === undefined ? {} : { columns }),
      canApply: c.canApply,
      ...(c.explanation === undefined ? {} : { reason: c.explanation }),
    }
  }

  return Object.freeze({
    async status(request?: SchemaRequest): Promise<SchemaStatusView> {
      const domains = select(request)
      const outcome = await driver.session(false, async (session) => {
        const c = await classified(session, domains)
        let columns: SchemaStatusView["columns"]
        if (c.state === "current") {
          try { await session.columns(domains); columns = { ok: true } } catch (error) {
            if (!(error instanceof ConfigurationError)) throw error
            columns = { ok: false, problem: failureMessage(error) }
          }
        }
        return viewOf(c, domains, columns)
      })
      if (outcome === SCHEMA_LOCKED) throw new ConfigurationError("A shared migration session reported a lock it cannot hold, which is a bug in the migrator. Fix: report this error to the xonava maintainers with the driver and version.")
      return outcome
    },

    async apply(request?: SchemaRequest, io?: IoContext): Promise<SchemaApplyResult> {
      const domains = select(request)
      const outcome = await driver.session(true, async (session): Promise<SchemaApplyResult> => {
        const before = await classified(session, domains)
        if (!before.canApply) return { applied: false, reason: before.reason!, state: before.state, migrations: [], remaining: before.pending, ...(before.explanation === undefined ? {} : { explanation: before.explanation }) }
        const done: string[] = []
        let adopted: { readonly adopted: readonly string[] } | undefined
        const midway = (): SchemaState => (done.length === 0 && adopted === undefined ? before.state : "pending")
        let remaining = before.pending
        const halt = (reason: string): SchemaApplyResult => ({ applied: false, reason, state: midway(), migrations: done, remaining, ...adopted })
        const gate = async (): Promise<string | undefined> => stopped(io) ?? ((await session.holdsLock()) ? undefined : "SCHEMA_LOCKED")
        const fail = (id: string, error: unknown): SchemaApplyResult => ({ ...halt("MIGRATION_FAILED"), failed: { id, message: failureMessage(error) } })
        if (before.adopt.length > 0) {
          const why = await gate()
          if (why !== undefined) return halt(why)
          try { await session.record(recordsOf(before.adopt)) } catch (error) { return fail(before.adopt[0]!, error) }
          adopted = { adopted: [...new Set(before.adopt.map(domainOfMigration))] }
        }
        for (const id of before.pending) {
          const why = await gate()
          if (why !== undefined) return halt(why)
          try {
            await session.apply(id)
            // A file that ran without recording itself is a failure, not a success.
            if (!(await session.read([])).recorded?.includes(id)) throw new Error("the migration ran but is not recorded in the schema version table")
          } catch (error) { return fail(id, error) }
          done.push(id)
          remaining = remaining.slice(1)
        }
        return { applied: true, state: "current", migrations: done, remaining: [], ...adopted }
      })
      if (outcome !== SCHEMA_LOCKED) return outcome
      // Another applier holds the lock: report what is still missing without touching anything.
      const peek = await driver.session(false, (session) => classified(session, domains)).catch(() => undefined)
      return { applied: false, reason: "SCHEMA_LOCKED", migrations: [], remaining: peek === undefined || peek === SCHEMA_LOCKED ? [] : peek.pending }
    },
  })
}
