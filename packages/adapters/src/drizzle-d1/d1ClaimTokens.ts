import { sql, type SQL, type SQLWrapper } from "drizzle-orm"

/**
 * A batch claim's ids and their tokens as one bound JSON object: D1 allows 100 bound parameters in one statement, so a claim
 * may not bind a value per claimed row.
 */
export function d1ClaimTokens(tokens: ReadonlyMap<string, string>): { readonly claimed: (id: SQLWrapper) => SQL; readonly tokenOf: (id: SQLWrapper) => SQL } {
  const json = JSON.stringify(Object.fromEntries(tokens))
  return {
    claimed: (id) => sql`${id} IN (SELECT key FROM json_each(${json}))`,
    tokenOf: (id) => sql`(SELECT value FROM json_each(${json}) WHERE key = ${id})`,
  }
}
