import { sql, type SQL, type SQLWrapper } from "drizzle-orm"

/**
 * The value of a claim-token column for a batch claimed by one UPDATE: each row gets its own token, so a fence names exactly one
 * claim and the rows can be read back by (id, token). `tokens` maps each row id to the token it is given; ids absent from it keep
 * their NULL token (the CASE has no ELSE), which the UPDATE's WHERE never lets through.
 */
export function perRowClaimToken(id: SQLWrapper, tokens: ReadonlyMap<string, string>): SQL {
  return sql`CASE ${id} ${sql.join([...tokens].map(([key, token]) => sql`WHEN ${key} THEN ${token}`), sql` `)} END`
}
