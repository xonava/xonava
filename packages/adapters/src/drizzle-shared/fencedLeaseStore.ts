import { ConfigurationError, FencedOutError, createFencingToken, fencingResource, fencingTokensEqual, isFencingToken, type FencingToken } from "@xonava/core/domain"
import type { FencedLease, LeasePort, LeaseResourceKey } from "@xonava/core/events"
import { validateLeaseDuration, validateLeaseOwner } from "./lease"

/**
 * The lease as persisted in the backend's row (a JSON value): `claimToken` is the opaque value behind the public `fence`.
 * The persisted shape is unchanged since 0.5; the public `FencedLease` carries the derived `fence` instead of the raw token.
 */
export interface StoredLease {
  readonly resource: LeaseResourceKey
  readonly owner: string
  readonly claimToken: string
  readonly fencingToken: number
  readonly acquiredAt: string
  readonly expiresAt: string
}

export interface AtomicLeaseBackend {
  transition<T>(resource: LeaseResourceKey, change: (current: StoredLease | null, backendNow: Date, freshToken: () => string) => { lease: StoredLease | null; result: T }): Promise<T>
  read(resource: LeaseResourceKey): Promise<{ lease: StoredLease | null; backendNow: Date }>
}

/** The fence resource of a lease key. */
export const leaseFenceResource = (resource: LeaseResourceKey): string => fencingResource("lease", resource.scopeId, resource.namespace, resource.resourceId)

const publicLease = (lease: StoredLease): FencedLease => ({ resource: lease.resource, owner: lease.owner, fence: createFencingToken(leaseFenceResource(lease.resource), lease.owner, lease.claimToken), fencingToken: lease.fencingToken, acquiredAt: lease.acquiredAt, expiresAt: lease.expiresAt })
/** Whether `fence` is the live grant: this resource, this owner, this token, and not expired by the backend's clock. */
const holdsFence = (current: StoredLease | null, resource: LeaseResourceKey, fence: FencingToken, now: Date): boolean =>
  current !== null && isFencingToken(fence) && fencingTokensEqual(fence, createFencingToken(leaseFenceResource(resource), current.owner, current.claimToken)) && now.getTime() < Date.parse(current.expiresAt)
const refuse = (resource: LeaseResourceKey): never => { throw new FencedOutError(undefined, leaseFenceResource(resource)) }

export class FencedLeaseStore implements LeasePort {
  constructor(private readonly backend: AtomicLeaseBackend) {}
  async acquire(resource: LeaseResourceKey, owner: string, durationMs: number): Promise<FencedLease | null> {
    validateLeaseOwner(owner); const duration = validateLeaseDuration(durationMs)
    return this.backend.transition(resource, (current, now, freshToken) => {
      if (current && now.getTime() < Date.parse(current.expiresAt)) return { lease: current, result: null }
      const next: StoredLease = { resource, owner, claimToken: freshToken(), fencingToken: (current?.fencingToken ?? 0) + 1, acquiredAt: now.toISOString(), expiresAt: new Date(now.getTime() + duration).toISOString() }
      return { lease: next, result: publicLease(next) }
    })
  }
  async renew(resource: LeaseResourceKey, fence: FencingToken, durationMs: number): Promise<FencedLease> {
    const duration = validateLeaseDuration(durationMs)
    return this.backend.transition(resource, (current, now) => { if (!holdsFence(current, resource, fence, now)) return refuse(resource); const next = { ...current!, expiresAt: new Date(now.getTime() + duration).toISOString() }; return { lease: next, result: publicLease(next) } })
  }
  /** Ends the lease by expiring it now rather than deleting the row, so the next grant still continues the fencing counter. */
  release(resource: LeaseResourceKey, fence: FencingToken): Promise<void> { return this.backend.transition(resource, (current, now) => { if (!holdsFence(current, resource, fence, now)) return refuse(resource); return { lease: { ...current!, expiresAt: now.toISOString() }, result: undefined } }) }
  async assertCurrent(resource: LeaseResourceKey, fence: FencingToken): Promise<void> { const { lease: current, backendNow } = await this.backend.read(resource); if (!holdsFence(current, resource, fence, backendNow)) refuse(resource) }
}

export function assertLeaseBackendTime(now: unknown): asserts now is Date { if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new ConfigurationError("Lease backend must provide authoritative time") }
