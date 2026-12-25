import { ConfigurationError } from "@xonava/core/domain"
import type { CrudRuntime } from "./crud"
import type { EndpointRateLimit } from "./requestAdmission"

// What a route needs from the runtime, refused at startup: without it every request would fail, or a limit would count nothing.

export function assertRateLimitStore(where: string, rateLimit: EndpointRateLimit | undefined, runtime: CrudRuntime): void {
  if (rateLimit?.consistency === "atomic" && !runtime.adapterDeps.getRateLimitStore) throw new ConfigurationError(`${where} declares an atomic rate limit, but the runtime has no rate-limit store, so requests could not be counted. Fix: pass adapterDeps.getRateLimitStore, or use consistency "best-effort".`)
}

export function assertIdempotencyPort(where: string, { adapterDeps }: Pick<CrudRuntime, "adapterDeps">): void {
  if (!adapterDeps.createIdempotencyPort) throw new ConfigurationError(`${where} is idempotent, but the runtime has no idempotency store, so every request would be refused. Fix: pass adapterDeps.createIdempotencyPort, or turn the route off.`)
}
