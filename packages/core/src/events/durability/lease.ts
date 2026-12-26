import type { IoContext } from "../../operation/deadline"
import type { ExecutionScopeId } from "../../domain/executionScope"
import type { FencingToken } from "../../domain/fencing"

export interface LeaseResourceKey { readonly namespace: string; readonly resourceId: string; readonly scopeId: ExecutionScopeId }
export interface FencedLease {
  readonly resource: LeaseResourceKey
  readonly owner: string
  /** The fence (resource `lease:<scope>:<namespace>:<id>`) the store created for this grant; pass it back to `renew`, `release` and `assertCurrent`. */
  readonly fence: FencingToken
  /** Monotonic counter, one higher for every grant of the resource, for downstream systems that order writers by number. */
  readonly fencingToken: number
  readonly acquiredAt: string
  readonly expiresAt: string
}
/**
 * `renew`, `release` and `assertCurrent` take the resource and the `fence` of the grant and throw `FencedOutError` unless the
 * fence is the live, unexpired grant of exactly that resource: a stale token, another owner's token, a lapsed lease, or a fence
 * granted for another resource are all refused.
 */
export interface LeasePort {
  acquire(resource: LeaseResourceKey, owner: string, durationMs: number, io?: IoContext): Promise<FencedLease | null>
  renew(resource: LeaseResourceKey, fence: FencingToken, durationMs: number, io?: IoContext): Promise<FencedLease>
  release(resource: LeaseResourceKey, fence: FencingToken, io?: IoContext): Promise<void>
  assertCurrent(resource: LeaseResourceKey, fence: FencingToken, io?: IoContext): Promise<void>
}
