import type { InferSelectModel } from "drizzle-orm"
import type { AnyMySqlTable } from "drizzle-orm/mysql-core"
import { defineDrizzleEntityFromTable, type DefineDrizzleEntityOptions, type DrizzleEntity } from "../drizzle-shared/defineDrizzleEntity"
import type { DrizzleMySqlEntityRegistry } from "./drizzlePersistenceProvider"

export type { DefineDrizzleEntityOptions, DrizzleEntity, DrizzleEntityDescriptorOptions } from "../drizzle-shared/defineDrizzleEntity"

/**
 * Declares an entity once, from its MySQL Drizzle table: the entity descriptor (fields, primary key, tenant and
 * version fields), the registry column map and, when `validation` is omitted, conservative create and update
 * schemas are derived from the columns, and the result goes through `defineEntity`. Pass `registry` to also
 * register it there.
 */
export function defineDrizzleEntity<
  TTable extends AnyMySqlTable,
  TCreateBody = Partial<InferSelectModel<TTable>>,
  TUpdateBody = Partial<InferSelectModel<TTable>>,
  TListRow = InferSelectModel<TTable>,
  TDetailRow = InferSelectModel<TTable>,
  TIdParams = unknown,
  TListQuery = unknown,
>(
  table: TTable,
  options: DefineDrizzleEntityOptions<InferSelectModel<TTable>, TCreateBody, TUpdateBody, TListRow, TDetailRow, TIdParams, TListQuery> & { registry?: DrizzleMySqlEntityRegistry },
): DrizzleEntity<TTable, TCreateBody, TUpdateBody, TListRow, TDetailRow, TIdParams, TListQuery> {
  return defineDrizzleEntityFromTable(table, options)
}
