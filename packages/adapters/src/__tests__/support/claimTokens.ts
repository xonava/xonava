import { renderSql, type Dialect } from "./scriptedDb"

/**
 * A batch claim sets `claim_token` with one `CASE id WHEN ? THEN ? ... END` (`perRowClaimToken`). This resolves the value the
 * statement gives the row `rowId`, so a fake session can apply the UPDATE to its rows the way a database would.
 */
export function claimValuesFor(values: Record<string, unknown>, rowId: unknown, dialect: Dialect): Record<string, unknown> {
  if (values.claimToken === undefined || typeof values.claimToken === "string" || values.claimToken === null) return values
  const params = pairsOf(values.claimToken, dialect)
  for (let index = 0; index + 1 < params.length; index += 2) if (params[index] === rowId) return { ...values, claimToken: params[index + 1] }
  const { claimToken: _unassigned, ...rest } = values
  return rest
}

/** The `CASE` params of a statement, or the pairs of the one JSON object D1 binds instead (`d1ClaimTokens`). */
function pairsOf(value: unknown, dialect: Dialect): unknown[] {
  const params = renderSql(dialect, value)?.params ?? []
  return params.length === 1 ? Object.entries(JSON.parse(params[0] as string) as Record<string, string>).flat() : [...params]
}

/** The token a batch claim statement gives each row id, in the statement's order. */
export function claimTokensOf(values: Record<string, unknown>, dialect: Dialect): Map<string, string> {
  const params = pairsOf(values.claimToken, dialect)
  const tokens = new Map<string, string>()
  for (let index = 0; index + 1 < params.length; index += 2) tokens.set(String(params[index]), String(params[index + 1]))
  return tokens
}
