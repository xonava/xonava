import { ConfigurationError, ValidationError, type PredicateNode } from "@xonava/core/domain"
import { DEFAULT_LIST_MAX_OFFSET, DEFAULT_LIST_TOTAL_CAP, isListTotalMode, type EntityListTotalMode } from "@xonava/core/entity"

/**
 * What a list route does about its total and its depth. The settings come from the entity's offset `pagination`, may be
 * overridden per route through `CRUD()`, and a request may lower the cost of its own page (`?total=none`), never raise it.
 */
export interface ListTotalsSettings {
  readonly total?: EntityListTotalMode
  readonly totalCap?: number
  readonly maxOffset?: number
}

export interface ResolvedListTotals {
  readonly mode: EntityListTotalMode
  readonly cap: number
  readonly maxOffset: number
}

/** The query parameter a request names its total with. */
export const TOTAL_PARAMETER = "total"

const COST: Readonly<Record<EntityListTotalMode, number>> = { exact: 2, bounded: 1, none: 0 }

/**
 * The settings of a route. The depth limit is the tightest one declared (the `pagination` setting, the entity's
 * `queryLimits.maxOffset`, a public route's limit); when none is declared the default applies, so a deep page is never
 * unbounded by accident.
 */
export function resolveListTotals(declared: ListTotalsSettings | undefined, queryLimitMaxOffset: number | undefined): ResolvedListTotals {
  const limits = [declared?.maxOffset, queryLimitMaxOffset].filter((limit): limit is number => limit !== undefined)
  return {
    mode: declared?.total ?? "bounded",
    cap: declared?.totalCap ?? DEFAULT_LIST_TOTAL_CAP,
    maxOffset: limits.length > 0 ? Math.min(...limits) : DEFAULT_LIST_MAX_OFFSET,
  }
}

/** The total a request asks for (`?total=`), or `undefined` when it names none. An unknown value is refused. */
export function parseRequestedTotal(raw: string | undefined): EntityListTotalMode | undefined {
  if (raw === undefined) return undefined
  if (!isListTotalMode(raw)) throw new ValidationError(`total must be "exact", "bounded" or "none", got ${JSON.stringify(raw.length > 40 ? `${raw.slice(0, 40)}…` : raw)}. Fix: send total=none to skip the count, or leave total out.`)
  return raw
}

/** A request can only lower the cost of the configured mode (exact, then bounded, then none); asking for more is ignored. */
export function effectiveTotalMode(configured: EntityListTotalMode, requested: EntityListTotalMode | undefined): EntityListTotalMode {
  return requested !== undefined && COST[requested] < COST[configured] ? requested : configured
}

/** Refuses an offset page that starts deeper than `maxOffset` rows; the Fix names cursor paging. */
export function assertOffsetDepth(page: number, pageSize: number, maxOffset: number): void {
  if ((page - 1) * pageSize > maxOffset) {
    throw new ValidationError(`pagination offset exceeds the configured maximum of ${maxOffset}. Fix: page deeper with cursor pagination (declare pagination: { strategy: "cursor" } on the entity), narrow the filters, or raise pagination.maxOffset.`)
  }
}

export interface ListTotalsPlan {
  /** Run `countUpTo(filter, countLimit)`; absent when no count runs through it. */
  readonly countLimit: number | undefined
  /** Ask the repository to count every match with the page (`includeTotal`). */
  readonly repositoryTotal: boolean
  /** Ask the repository to read one row past the page (`probeNextPage`). */
  readonly probeNextPage: boolean
}

/**
 * The statements one list needs. A list runs at most one count: the bounded count of `totalCap`, the `maxCount` guard
 * folded into it, or none. `maxCount` is a guard on the size of the result whatever the mode, so it still probes when
 * the total is `none`.
 */
export function planListTotals(args: { readonly mode: EntityListTotalMode; readonly cap: number; readonly maxCount: number | undefined; readonly offsetPage: boolean }): ListTotalsPlan {
  const { mode, cap, maxCount } = args
  const guardLimit = maxCount === undefined ? undefined : maxCount + 1
  if (!args.offsetPage) return { countLimit: guardLimit, repositoryTotal: false, probeNextPage: false }
  if (mode === "none") return { countLimit: guardLimit, repositoryTotal: false, probeNextPage: true }
  // bounded: a count that reaches maxCount + 1 refuses the request, so one that does not is below the cap or exactly known.
  if (mode === "bounded") return { countLimit: guardLimit ?? cap + 1, repositoryTotal: false, probeNextPage: false }
  // exact: a probe that stays within maxCount is the exact total, so no second count runs.
  return { countLimit: guardLimit, repositoryTotal: guardLimit === undefined, probeNextPage: false }
}

export interface SettledTotals {
  readonly rowCount?: number
  readonly rowCountCapped?: boolean
}

/** Applies the `maxCount` guard to the matching rows a count read, and derives the total the response reports from it. */
export function settleListTotals(args: { readonly mode: EntityListTotalMode; readonly cap: number; readonly maxCount: number | undefined; readonly offsetPage: boolean }, matching: number): SettledTotals {
  if (args.maxCount !== undefined && matching > args.maxCount) {
    throw new ValidationError(`query result count exceeds the configured maximum of ${args.maxCount}`)
  }
  if (!args.offsetPage || args.mode === "none") return {}
  if (args.mode === "bounded") return { rowCount: Math.min(matching, args.cap), rowCountCapped: matching > args.cap }
  return { rowCount: matching }
}

/**
 * The repository's bounded count, or a refusal: a repository that cannot count a bounded number of rows is never asked to
 * count in full. Resolved before any statement runs, so a refused list reads nothing.
 */
export function boundedCounter(
  repository: { countUpTo?(filter: PredicateNode | undefined, limit: number): Promise<number> },
  entityName: string,
): (filter: PredicateNode | undefined, limit: number) => Promise<number> {
  if (typeof repository.countUpTo !== "function") {
    throw new ConfigurationError(`The repository for ${entityName} does not implement countUpTo, which a bounded total and queryLimits.maxCount need so that no list runs an unbounded COUNT. Fix: implement countUpTo(filter, limit) in the repository, or set pagination total to "none" and drop queryLimits.maxCount.`)
  }
  return (filter, limit) => repository.countUpTo!(filter, limit)
}
