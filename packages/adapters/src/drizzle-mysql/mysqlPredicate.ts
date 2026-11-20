import { getTableName, sql, type SQL } from "drizzle-orm"
import { getTableConfig, type AnyMySqlColumn, type AnyMySqlTable } from "drizzle-orm/mysql-core"
import type { PredicateNode } from "@xonava/core/domain"
import { ConfigurationError } from "@xonava/core/domain"
import { compileDrizzlePredicate as compileShared, type DrizzleColumnMap, type PredicateCompilerOptions } from "../drizzle-shared/predicateCompiler"

/** MySQL predicate compilation; defaults to case-sensitive, code-point text comparison. */
export function compileDrizzlePredicate(filter: PredicateNode, columnMap: DrizzleColumnMap, options: PredicateCompilerOptions = {}): SQL<unknown> {
  return compileShared(filter, columnMap, { dialect: "mysql", ...options })
}

interface CollationQueryable { query(sql: string, values?: unknown[]): Promise<[unknown, unknown]> }

/**
 * Verifies that every listed text column uses a NO PAD binary collation (such
 * as `utf8mb4_0900_bin`), so a repository may safely set
 * `mysqlBinaryCollation: true` and compare columns directly (keeping index
 * use) without changing predicate semantics. PAD SPACE binary collations
 * (`utf8mb4_bin`) are rejected: they compare 'a' and 'a ' as equal and sort
 * 'a' after 'a\t', unlike code-point order.
 *
 * A repository created with `mysqlBinaryCollation: true` runs this itself, once, before its first predicate query
 * (see {@link createBinaryCollationGuard}); call it directly to check a schema at deploy time or in a test.
 */
export async function assertMySqlBinaryCollation(db: CollationQueryable, table: string, columns: readonly string[], options: { readonly database?: string } = {}): Promise<void> {
  if (options.database !== undefined && !/^[A-Za-z0-9_]+$/.test(options.database)) throw new ConfigurationError("Unsafe MySQL identifier")
  if (!/^[A-Za-z0-9_]+$/.test(table) || columns.some((column) => !/^[A-Za-z0-9_]+$/.test(column))) throw new ConfigurationError("Unsafe MySQL identifier")
  if (columns.length === 0) return
  const [rows] = await db.query(`SELECT c.COLUMN_NAME AS name, c.COLLATION_NAME AS collation, k.PAD_ATTRIBUTE AS pad FROM information_schema.COLUMNS c LEFT JOIN information_schema.COLLATIONS k ON k.COLLATION_NAME = c.COLLATION_NAME WHERE c.TABLE_SCHEMA=COALESCE(?,DATABASE()) AND c.TABLE_NAME=? AND c.COLUMN_NAME IN (${columns.map(() => "?").join(",")})`, [options.database ?? null, table, ...columns])
  const found = new Map((rows as { name: string; collation: string | null; pad: string | null }[]).map((row) => [row.name, row]))
  for (const column of columns) {
    const row = found.get(column)
    if (!row) throw new ConfigurationError(`Column ${table}.${column} does not exist`)
    const collation = row.collation
    if (collation === null || collation === undefined) continue
    if (!collation.endsWith("_bin")) throw new ConfigurationError(`Column ${table}.${column} uses non-binary collation ${collation}; predicates would ignore case`)
    if (row.pad !== "NO PAD") throw new ConfigurationError(`Column ${table}.${column} uses PAD SPACE collation ${collation}; predicates would ignore trailing spaces (use utf8mb4_0900_bin)`)
  }
}

/**
 * @deprecated The framework no longer depends on the session time zone, so there is nothing left to verify for it: its SQL
 * uses UTC_TIMESTAMP(3), its DATETIME(3) columns hold UTC, and predicates on TIMESTAMP columns bind instants with
 * FROM_UNIXTIME, which is exact in any session zone. Removed in 0.5.0. Call it only for application SQL of your own that
 * compares TIMESTAMP columns with session-zone-relative literals.
 *
 * Verifies that the session (the connection this runs on) is in UTC: two instants either side of a daylight-saving change are
 * checked, so a named zone that is UTC only part of the year is rejected. It checks one connection only; the adapter does not own
 * the pool it is given.
 */
export async function assertMySqlUtcSession(db: CollationQueryable): Promise<void> {
  const [rows] = await db.query("SELECT UNIX_TIMESTAMP('2024-01-01 00:00:00') AS winter, UNIX_TIMESTAMP('2024-07-01 00:00:00') AS summer")
  const row = (rows as { winter: unknown; summer: unknown }[])[0]
  if (Number(row?.winter) !== 1704067200 || Number(row?.summer) !== 1719792000) {
    throw new ConfigurationError("MySQL session time_zone is not UTC; TIMESTAMP predicates compare in the session zone (set time_zone='+00:00')")
  }
}

/** The query surface the collation guard runs through (a Drizzle MySQL database). */
interface GuardDatabase { execute(query: SQL): Promise<unknown> }

const CHARACTER_COLUMN_TYPE = /^(?:var)?char\b|^(?:tiny|medium|long)?text\b|^enum\b|^set\b/

/**
 * The guard behind `createDrizzleMySqlRepository({ mysqlBinaryCollation: true })`. Collation belongs to the schema, not the
 * connection, so one successful check holds for the process: the returned function runs
 * {@link assertMySqlBinaryCollation} for every mapped character column on its first call and is cheap afterwards. A failed
 * check (ConfigurationError, or a connection error) is not remembered, so the repository stays closed until the schema is
 * right and the next call checks again; concurrent first calls share one query.
 */
export function createBinaryCollationGuard(db: GuardDatabase, columnMap: Readonly<Record<string, unknown>>): () => Promise<void> {
  const byTable = new Map<string, { database?: string; table: string; columns: Set<string> }>()
  for (const column of Object.values(columnMap) as AnyMySqlColumn[]) {
    const getSQLType = (column as { getSQLType?: () => string }).getSQLType
    if (typeof getSQLType !== "function" || !CHARACTER_COLUMN_TYPE.test(String(getSQLType.call(column)).trim().toLowerCase())) continue
    const table = column.table
    const name = getTableName(table)
    const database = getTableConfig(table as AnyMySqlTable).schema
    const entry = byTable.get(`${database ?? ""}.${name}`) ?? { ...(database === undefined ? {} : { database }), table: name, columns: new Set<string>() }
    entry.columns.add(column.name)
    byTable.set(`${database ?? ""}.${name}`, entry)
  }
  const client: CollationQueryable = {
    async query(text, values = []) {
      const parts = text.split("?")
      const statement = sql.empty()
      parts.forEach((part, index) => {
        statement.append(sql.raw(part))
        if (index < values.length) statement.append(sql`${values[index]}`)
      })
      return (await db.execute(statement)) as [unknown, unknown]
    },
  }
  let verified = false
  let pending: Promise<void> | undefined
  return () => {
    if (verified) return Promise.resolve()
    pending ??= (async () => {
      for (const entry of byTable.values()) await assertMySqlBinaryCollation(client, entry.table, [...entry.columns], entry.database === undefined ? {} : { database: entry.database })
      verified = true
    })().finally(() => { pending = undefined })
    return pending
  }
}
