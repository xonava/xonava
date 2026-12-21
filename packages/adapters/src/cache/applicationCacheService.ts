import { CacheService, type CacheAdapter } from "@xonava/core/cache"

const services = new WeakMap<CacheAdapter, { critical?: CacheService; bestEffort?: CacheService }>()

/**
 * The one `CacheService` an adapter instance serves, per correctness mode. A service is process-scoped on purpose: its
 * single-flight map and `maxInFlight` bound only work when concurrent requests share it. Entries are keyed by the
 * adapter, so two applications (or tests) with their own adapters never share state, and the service is collected with
 * its adapter.
 */
export function applicationCacheService(adapter: CacheAdapter, correctnessCritical: boolean): CacheService {
  let entry = services.get(adapter)
  if (!entry) services.set(adapter, entry = {})
  const slot = correctnessCritical ? "critical" : "bestEffort"
  return entry[slot] ??= new CacheService({ adapter, correctnessCritical })
}
