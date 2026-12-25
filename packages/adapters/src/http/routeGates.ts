import { CancelledError, ConfigurationError, ForbiddenError, NotFoundError, type RequestContext } from "@xonava/core/domain"
import { createGuardedFeatureFlagProvider, featureFlagContextFromOperation, type FeatureFlagProvider } from "@xonava/core/feature-flags"
import type { RouteFlagSetting, RouteQuotaSetting } from "@xonava/core/entity"
import { assertIoActive } from "@xonava/core/operation"
import type { Quota } from "@xonava/core/quota"
import { waitForBestEffort } from "@xonava/core/resilience"
import type { TelemetryPort } from "@xonava/core/telemetry"
import { requestIo, systemIoClock } from "./requestIo"

/** The services behind the `flag` and `quota` settings. An application passes them once, on its runtime. */
export interface RouteGateServices {
  /** Answers the `flag` setting of entities, reads and mutations. */
  readonly featureFlags?: FeatureFlagProvider
  /** Counts the `quota` setting of entities, reads and mutations: what `createQuota()` returned. */
  readonly quota?: Quota<string>
}

/** The `flag` and `quota` of one route, bound to their services. Both throw to refuse. */
export interface RouteGates {
  readonly checkFlag?: (context: RequestContext) => Promise<void>
  /** `idempotencyKey` names the request, so that a retry with the same key counts once. */
  readonly useQuota?: (context: RequestContext, idempotencyKey: string | undefined) => Promise<void>
}

function flagGate(provider: FeatureFlagProvider, setting: RouteFlagSetting): NonNullable<RouteGates["checkFlag"]> {
  return async (context) => {
    let on: boolean
    try {
      // A provider that hangs is one that cannot be read.
      const fact = await waitForBestEffort(provider.evaluate(setting.key, featureFlagContextFromOperation({ request: context })))
      on = fact.value === true
    } catch (error) {
      // The caller gave up: that says nothing about the flag.
      if (error instanceof CancelledError) throw error
      assertIoActive(requestIo(context), systemIoClock)
      on = setting.failureMode === "fail-open"
    }
    if (on) return
    throw setting.offStatus === 403 ? new ForbiddenError("This feature is not available") : new NotFoundError("Not found")
  }
}

function quotaGate(quota: Quota<string>, { name, amount = 1, per = "scope" }: RouteQuotaSetting): NonNullable<RouteGates["useQuota"]> {
  return async (context, idempotencyKey) => {
    const { id, kind } = context.identity.subject
    await quota.consume(name, { scope: context.scope, ...(per === "principal" ? { principal: { id, kind } } : {}) }, {
      amount, io: requestIo(context), ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    })
  }
}

/** Binds the settings of a route to the services of the runtime. A setting without its service is refused here, at startup. */
export function compileRouteGates(where: string, settings: { readonly flag?: RouteFlagSetting | undefined; readonly quota?: RouteQuotaSetting | undefined }, services: RouteGateServices, telemetry: TelemetryPort | undefined): RouteGates {
  const { flag, quota } = settings
  if (flag && typeof services.featureFlags?.evaluate !== "function") throw new ConfigurationError(`${where} declares the flag "${flag.key}", but the runtime has no featureFlags, so nothing could say whether it is on. Fix: pass featureFlags on the runtime, or remove flag.`)
  if (quota && typeof services.quota?.consume !== "function") throw new ConfigurationError(`${where} declares the quota "${quota.name}", but the runtime has no quota, so nothing could be counted. Fix: pass quota: createQuota({ ... }) on the runtime, or remove quota.`)
  if (quota && !services.quota!.has(quota.name)) throw new ConfigurationError(`${where} uses the quota "${quota.name}", which the runtime's quota does not declare, so every request would fail. Fix: add it to the quotas of createQuota, or correct the name.`)
  return {
    ...(flag ? { checkFlag: flagGate(createGuardedFeatureFlagProvider(services.featureFlags!, telemetry ? { telemetry } : {}), flag) } : {}),
    ...(quota ? { useQuota: quotaGate(services.quota!, quota) } : {}),
  }
}
