/**
 * The most rows a dry run counts. A count stops here so it stays cheap on a large table; a result at the cap means "this many or more".
 */
export const PRUNE_COUNT_CAP = 10_000

/** A dry run's question to a retention port: how many rows would the real prune select, counting at most `cap`. */
export interface PruneCountRequest {
  readonly cap: number
}

/** `count` is at most the cap; `capped` is true when the real selection holds at least `cap` rows. */
export interface PruneCount {
  readonly count: number
  readonly capped: boolean
}

/** Turns the number a bounded `count(*)` returned into the report: at the cap the selection is `cap` or more. */
export function pruneCountOf(counted: number, cap: number): PruneCount {
  const count = Math.min(Math.max(0, Math.trunc(Number.isFinite(counted) ? counted : 0)), cap)
  return { count, capped: count >= cap }
}
