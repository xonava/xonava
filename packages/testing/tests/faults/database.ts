import { drizzle } from "drizzle-orm/d1"
import { createFakeD1 } from "../../../adapters/src/__tests__/support/fakeD1"
import { applyShippedD1Migrations } from "../../integration/d1/frameworkMigrations"

const JULIAN_EPOCH = 2440587.5

/** An in-process SQLite with the shipped framework tables, whose clock is the (faked) clock of the process. */
export interface Database {
  /** The D1 binding. */
  readonly binding: ReturnType<typeof createFakeD1>
  readonly db: ReturnType<typeof drizzle>
  rows(query: string): Record<string, unknown>[]
  /** Runs `work` in one transaction: everything or nothing is kept. */
  transaction<T>(work: () => Promise<T>): Promise<T>
  /** What a database does when its client is gone. */
  dropConnection(): void
  /** Empties every table. */
  reset(): void
}

export async function openDatabase(setup: readonly string[]): Promise<Database> {
  const binding = createFakeD1()
  const { sqlite } = binding
  const instant = (args: unknown[]): number => {
    if (args[0] !== "now" && args[0] !== "subsec") throw new Error(`the test database does not know the time ${String(args[0])}`)
    return Date.now()
  }
  sqlite.function("julianday", { varargs: true }, (...args: unknown[]) => instant(args) / 86_400_000 + JULIAN_EPOCH)
  sqlite.function("unixepoch", { varargs: true }, (...args: unknown[]) => instant(args) / 1000)
  sqlite.function("strftime", { varargs: true }, (_format: unknown, ...args: unknown[]) => new Date(args[0] === "now" ? Date.now() : Number(args[0]) * 1000).toISOString())
  await applyShippedD1Migrations(binding as never)
  for (const statement of setup) sqlite.exec(statement)
  const tables = (sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[])
    .map((table) => table.name).filter((name) => (sqlite.prepare(`SELECT count(*) AS n FROM "${name}"`).get() as { n: number }).n === 0)

  let open = false
  let waiting: (() => void)[] = []
  const closed = (): void => { open = false; const next = waiting; waiting = []; for (const wake of next) wake() }
  const batch = binding.batch.bind(binding)
  // A batch inside an open transaction is part of it.
  binding.batch = async (statements) => {
    if (!open) return batch(statements)
    const results = []
    for (const statement of statements) {
      const { results: rows, meta } = await statement.all()
      results.push({ success: true as const, results: rows, meta })
    }
    return results
  }
  const rollback = (): void => { if (open) { sqlite.exec("ROLLBACK"); closed() } }
  return {
    binding,
    db: drizzle(binding as never),
    rows: (query) => sqlite.prepare(query).all() as Record<string, unknown>[],
    transaction: async (work) => {
      // One at a time, as if every transaction touched the same row.
      while (open) await new Promise<void>((resolve) => { waiting.push(resolve) })
      sqlite.exec("BEGIN")
      open = true
      try {
        const result = await work()
        // `dropConnection` may have ended it meanwhile.
        if (!open) throw new Error("the connection was closed")
        sqlite.exec("COMMIT")
        closed()
        return result
      } catch (error) {
        rollback()
        throw error
      }
    },
    dropConnection: rollback,
    reset: () => {
      rollback()
      sqlite.exec("PRAGMA foreign_keys = OFF")
      for (const table of tables) sqlite.exec(`DELETE FROM "${table}"`)
      sqlite.exec("PRAGMA foreign_keys = ON")
    },
  }
}
