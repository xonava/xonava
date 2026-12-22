import { resolveAbacReadSet } from "@xonava/core/domain"
import type { NormalizedAbacPolicy } from "@xonava/core/domain"
import type { EntityListReadConfig } from "@xonava/core/entity"

export interface ListAbacProjectionArgs {
  /** The entity's `list` declaration; an absent declaration or exactly `abacProjection: "pushdown"` pushes down, anything else (`"full"`, or a value only a cast can produce) reads full rows. */
  readonly config: EntityListReadConfig | undefined
  /** The caller's ABAC bundle policies; absent when the route runs without a bundle (that path already pushes `fields` down). */
  readonly policies: readonly NormalizedAbacPolicy[] | undefined
  readonly moduleKey: string
  /** The entity's declared fields: the only names that resolve to a column. */
  readonly columns: Readonly<Record<string, unknown>>
  readonly primaryKey: string
  readonly versionField: string | undefined
  /** The requested `fields`, validated and de-duplicated; undefined when the request has none or they are malformed (the read then reports its own error). */
  readonly requested: readonly string[] | undefined
  /** The sort fields of a cursor route (a page's cursors are built from them); empty on an offset route; undefined when they could not be resolved. */
  readonly cursorSortFields: readonly string[] | undefined
  /** The key fields of the requested includes. */
  readonly includeKeys: readonly string[]
  /** True when `crud.list.projectResult` is declared: its rows come from the read, so it must declare what it reads. */
  readonly hasProjectResult: boolean
}

/**
 * The columns an ABAC list read must fetch for this request, or undefined for a full read.
 *
 * The default since 0.10 (`list.abacProjection` absent or `"pushdown"`; `"full"` restores the 0.9 read) and fail closed: a `projectResult` hook that does not declare the columns
 * it reads, a request without `fields`, and every name the core cannot prove to be a column leave the full-row read as it
 * is. The proof that the narrowed read answers identically is in `resolveAbacReadSet`.
 */
export function resolveListAbacProjection(args: ListAbacProjectionArgs): readonly string[] | undefined {
  const mode = args.config?.abacProjection
  if (mode !== undefined && mode !== "pushdown") return undefined
  if (args.policies === undefined || args.requested === undefined || args.cursorSortFields === undefined) return undefined
  let hookReads: readonly string[] = []
  if (args.hasProjectResult) {
    if (args.config?.projectResultReads === undefined) return undefined
    hookReads = args.config.projectResultReads
  }
  const result = resolveAbacReadSet({
    policies: args.policies,
    moduleKey: args.moduleKey,
    columns: args.columns,
    requested: args.requested,
    required: [args.primaryKey, ...(args.versionField === undefined ? [] : [args.versionField]), ...args.cursorSortFields, ...args.includeKeys, ...hookReads],
  })
  return result.kind === "pushdown" ? result.fields : undefined
}
