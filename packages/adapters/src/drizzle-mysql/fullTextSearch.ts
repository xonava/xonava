import type { SQL } from "drizzle-orm"
import type { SearchPort } from "@xonava/core/query"
import { createFullTextSearchPort, fullTextSearchIndexSql, prefixSearchIndexSql, type FullTextIndexOptions, type FullTextPortOptions, type FullTextSearchEntity } from "../drizzle-shared/fullTextSearch"

export type { FullTextIndexOptions, FullTextPortOptions, FullTextSearchEntity }

/** The rows of a driver result: an array, the `rows` of a node-postgres result, or the first element of a mysql2 `[rows, fields]` pair. */
function rowsOf(result: unknown): Record<string, unknown>[] {
  const outer = Array.isArray(result) && Array.isArray(result[0]) ? result[0] : Array.isArray(result) ? result : (result as { rows?: unknown } | null)?.rows
  return Array.isArray(outer) ? outer as Record<string, unknown>[] : []
}

/**
 * A `SearchPort` over the full-text index that {@link mySqlFullTextIndexSql} creates, for an entity with
 * `searchStrategy: { kind: "fullText", portKey }`. Pass it to CRUD() as `searchPorts`. It returns the keys of the matching rows only:
 * the list reads those rows under its own structural, ABAC and caller filters, so the port widens nothing.
 */
export function createMySqlFullTextSearchPort(db: { execute(query: SQL): Promise<unknown> }, entity: FullTextSearchEntity, options: FullTextPortOptions): SearchPort {
  return createFullTextSearchPort("mysql", entity, async (query) => rowsOf(await db.execute(query)), options)
}

/** The statements that create the full-text index the port reads (see `fullTextSearchIndexSql`). */
export const mySqlFullTextIndexSql = (entity: FullTextSearchEntity, options: FullTextIndexOptions): string[] => fullTextSearchIndexSql("mysql", entity, options)

/** The statements that create the index a prefix search (`term%`) over `fields` needs. */
export const mySqlPrefixSearchIndexSql = (entity: FullTextSearchEntity, options: Pick<FullTextIndexOptions, "fields" | "schema">): string[] => prefixSearchIndexSql("mysql", entity, options)
