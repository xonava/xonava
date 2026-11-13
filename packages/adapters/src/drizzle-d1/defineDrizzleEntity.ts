import type { InferSelectModel } from "drizzle-orm"
import type { AnySQLiteTable } from "drizzle-orm/sqlite-core"
import { defineDrizzleEntityFromTable, type DefineDrizzleEntityOptions, type DrizzleEntity } from "../drizzle-shared/defineDrizzleEntity"
import type { DrizzleEntityRegistry } from "./drizzlePersistenceProvider"

export type { DefineDrizzleEntityOptions, DrizzleEntity, DrizzleEntityDescriptorOptions } from "../drizzle-shared/defineDrizzleEntity"

/**
 * Declares an entity once, from its D1 (SQLite) Drizzle table: the entity descriptor (fields, primary key, tenant and
 * version fields), the registry column map and, when `validation` is omitted, conservative create and update
 * schemas are derived from the columns, and the result goes through `defineEntity`. Pass `registry` to also
 * register it there.
 */
export function defineDrizzleEntity<
  TTable extends AnySQLiteTable,
  TCreateBody = Partial<InferSelectModel<TTable>>,
  TUpdateBody = Partial<InferSelectModel<TTable>>,
  TListRow = InferSelectModel<TTable>,
  TDetailRow = InferSelectModel<TTable>,
  TIdParams = unknown,
  TListQuery = unknown,
>(
  table: TTable,
  options: DefineDrizzleEntityOptions<InferSelectModel<TTable>, TCreateBody, TUpdateBody, TListRow, TDetailRow, TIdParams, TListQuery> & { registry?: DrizzleEntityRegistry },
): DrizzleEntity<TTable, TCreateBody, TUpdateBody, TListRow, TDetailRow, TIdParams, TListQuery> {
  return defineDrizzleEntityFromTable(table, options)
}
