import { integer, pgSchema, pgTable, text, uuid } from "drizzle-orm/pg-core"
import { int, mysqlTable, varchar } from "drizzle-orm/mysql-core"
import { describe, expect, it } from "vitest"
import { mysqlCursorSortIndexSql, pgCursorSortIndexSql, type CursorSortIndexEntity } from "../cursorSortIndexes"

const pgItems = pgTable("items", { id: text("id").primaryKey(), name: text("name").notNull(), rank: integer("rank").notNull(), ref: uuid("ref").notNull() })
const entityOf = (table: CursorSortIndexEntity["table"], columnMap: CursorSortIndexEntity["columnMap"], pagination: CursorSortIndexEntity["definition"]["pagination"]): CursorSortIndexEntity => ({ definition: { name: "Item", pagination }, table, columnMap })
const pgColumns = { id: pgItems.id, name: pgItems.name, rank: pgItems.rank, ref: pgItems.ref }

describe("cursorSortIndexSql", () => {
  it("creates a code-point expression index for each character unique field and none for native keys", () => {
    const entity = entityOf(pgItems, pgColumns, { strategy: "cursor", uniqueFields: ["id", "name", "rank", "ref"] })
    expect(pgCursorSortIndexSql(entity)).toEqual([
      'CREATE INDEX IF NOT EXISTS "items_id_cursor_idx" ON "items" (("id" COLLATE "C"));',
      'CREATE INDEX IF NOT EXISTS "items_name_cursor_idx" ON "items" (("name" COLLATE "C"));',
    ])
  })

  it("qualifies the table with its schema, or the one passed", () => {
    const table = pgSchema("app").table("items", { id: text("id").primaryKey() })
    const entity = entityOf(table, { id: table.id }, { strategy: "cursor", uniqueFields: ["id"] })
    expect(pgCursorSortIndexSql(entity)[0]).toContain('ON "app"."items"')
    expect(pgCursorSortIndexSql(entity, { schema: "other" })[0]).toContain('ON "other"."items"')
  })

  it("returns nothing for offset pagination or no pagination", () => {
    expect(pgCursorSortIndexSql(entityOf(pgItems, pgColumns, { strategy: "offset" }))).toEqual([])
    expect(pgCursorSortIndexSql(entityOf(pgItems, pgColumns, undefined))).toEqual([])
  })

  it("fails closed on a unique field that is not a column, and on a name too long for the database", () => {
    expect(() => pgCursorSortIndexSql(entityOf(pgItems, pgColumns, { strategy: "cursor", uniqueFields: ["missing"] }))).toThrow(/not a column/)
    const long = pgTable("a_table_with_a_rather_long_name_for_the_index", { a_column_with_a_rather_long_name: text("a_column_with_a_rather_long_name").primaryKey() })
    expect(() => pgCursorSortIndexSql(entityOf(long, { id: long.a_column_with_a_rather_long_name }, { strategy: "cursor", uniqueFields: ["id"] }))).toThrow(/longer than 63/)
  })

  it("quotes identifiers that contain quote characters", () => {
    const odd = pgTable('we"ird', { id: text('i"d').primaryKey() })
    expect(pgCursorSortIndexSql(entityOf(odd, { id: odd.id }, { strategy: "cursor", uniqueFields: ["id"] }))[0]).toBe('CREATE INDEX IF NOT EXISTS "we""ird_i""d_cursor_idx" ON "we""ird" (("i""d" COLLATE "C"));')
  })

  it("builds the MySQL functional index from the expression the repository sorts by", () => {
    const items = mysqlTable("items", { id: varchar("id", { length: 100 }).primaryKey(), rank: int("rank").notNull() })
    const entity = entityOf(items, { id: items.id, rank: items.rank }, { strategy: "cursor", uniqueFields: ["id", "rank"] })
    expect(mysqlCursorSortIndexSql(entity)).toEqual(["CREATE INDEX `items_id_cursor_idx` ON `items` ((CONVERT(`id` USING utf8mb4) COLLATE utf8mb4_0900_bin));"])
    expect(mysqlCursorSortIndexSql(entity, { mysqlBinaryCollation: true })).toEqual(["CREATE INDEX `items_id_cursor_idx` ON `items` (`id`);"])
  })
})
