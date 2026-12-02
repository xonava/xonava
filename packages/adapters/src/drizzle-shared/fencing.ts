import { fenceCovers, type FencingKind, type FencingToken } from "@xonava/core/domain"

/**
 * The fence a store may compare in SQL for `kind` + `parts`: the supplied fence when it was granted for exactly that resource,
 * otherwise null. A null result means the fence is foreign (another resource, another component kind, or not a fencing token
 * at all) and the store reports it as fenced out without touching the row. The SQL `WHERE` then compares `fence.owner` and
 * `fence.token` against the row's owner and token columns, atomically with the write.
 */
export function coveringFence(fence: FencingToken | null | undefined, kind: FencingKind, ...parts: readonly string[]): FencingToken | null {
  return fence !== null && fence !== undefined && fenceCovers(fence, kind, ...parts) ? fence : null
}
