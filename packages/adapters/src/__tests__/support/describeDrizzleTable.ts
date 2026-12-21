import { is, SQL } from "drizzle-orm"
import { getTableConfig as getMySqlTableConfig, MySqlDialect, type MySqlTable } from "drizzle-orm/mysql-core"
import { getTableConfig as getPgTableConfig, PgDialect, type PgTable } from "drizzle-orm/pg-core"
import { getTableConfig as getSQLiteTableConfig, SQLiteSyncDialect, type SQLiteTable } from "drizzle-orm/sqlite-core"

interface ColumnLike { name: string; columnType: string; notNull: boolean; primary: boolean; hasDefault: boolean; default: unknown; generated?: { as: unknown; mode?: string } | undefined; generatedIdentity?: { type: string } | undefined; autoIncrement?: boolean; getSQLType(): string }
interface IndexLike { config: { name: string; unique: boolean; columns: readonly { name: string }[]; where?: SQL | undefined } }
interface ConfigLike {
  name: string; schema?: string | undefined; columns: readonly ColumnLike[]; indexes: readonly IndexLike[]
  primaryKeys: readonly { columns: readonly { name: string }[]; getName(): string }[]
  uniqueConstraints: readonly { name?: string | undefined; columns: readonly { name: string }[] }[]
  checks: readonly { name: string; value: SQL }[]
  foreignKeys: readonly { onDelete?: string | undefined; getName(): string; reference(): { columns: readonly { name: string }[]; foreignColumns: readonly { name: string; table: unknown }[] } }[]
}

type Render = (value: SQL) => string
const columns = (list: readonly { name: string }[]) => `(${list.map((column) => column.name).join(", ")})`

/** A line-per-element description of a Drizzle table (what drizzle-kit would create), for snapshot tests of the framework schema. */
function describe(config: ConfigLike, render: Render, foreignTableName: (table: unknown) => string): string[] {
  const lines = [`table ${config.schema === undefined ? "" : `${config.schema}.`}${config.name}`]
  for (const column of config.columns) {
    const parts = [`column ${column.name} ${column.getSQLType()} [${column.columnType}]`]
    if (column.notNull) parts.push("not null")
    if (column.primary) parts.push("primary key")
    if (column.hasDefault && column.default !== undefined) parts.push(`default ${is(column.default, SQL) ? render(column.default) : JSON.stringify(column.default)}`)
    if (column.generated) parts.push(`generated ${is(column.generated.as, SQL) ? render(column.generated.as) : String(column.generated.as)} ${column.generated.mode ?? ""}`.trimEnd())
    if (column.generatedIdentity) parts.push(`identity ${column.generatedIdentity.type}`)
    if (column.autoIncrement) parts.push("auto_increment")
    lines.push(parts.join(" "))
  }
  for (const key of config.primaryKeys) lines.push(`primary key ${key.getName()} ${columns(key.columns)}`)
  for (const index of config.indexes) lines.push(`${index.config.unique ? "unique index" : "index"} ${index.config.name} (${index.config.columns.map((column) => (is(column, SQL) ? render(column as unknown as SQL) : (column as { name: string }).name)).join(", ")})${index.config.where ? ` where ${render(index.config.where)}` : ""}`)
  for (const unique of config.uniqueConstraints) lines.push(`unique ${unique.name ?? "?"} ${columns(unique.columns)}`)
  for (const check of config.checks) lines.push(`check ${check.name} ${render(check.value)}`)
  for (const key of config.foreignKeys) {
    const reference = key.reference()
    lines.push(`foreign key ${key.getName()} ${columns(reference.columns)} references ${foreignTableName(reference.foreignColumns[0]!.table)}${columns(reference.foreignColumns)} on delete ${key.onDelete ?? "no action"}`)
  }
  return lines
}

const pg = new PgDialect()
const mysql = new MySqlDialect()
const sqlite = new SQLiteSyncDialect()

export const describePgTable = (table: PgTable): string[] => describe(getPgTableConfig(table) as unknown as ConfigLike, (value) => pg.sqlToQuery(value).sql, (target) => getPgTableConfig(target as PgTable).name)
export const describeMySqlTable = (table: MySqlTable): string[] => describe(getMySqlTableConfig(table) as unknown as ConfigLike, (value) => mysql.sqlToQuery(value).sql, (target) => getMySqlTableConfig(target as MySqlTable).name)
export const describeSQLiteTable = (table: SQLiteTable): string[] => describe(getSQLiteTableConfig(table) as unknown as ConfigLike, (value) => sqlite.sqlToQuery(value).sql, (target) => getSQLiteTableConfig(target as SQLiteTable).name)
