import { ConfigurationError, type RequestContext } from "@xonava/core/domain"
import type { CompiledRouteBinding } from "@xonava/core/bootstrap"
import { assertRateLimitSetting, assertRouteFlagSetting, assertRouteQuotaSetting, type CapabilityCheckConfig, type EntityRateLimitSetting, type RouteFlagSetting, type RouteQuotaSetting } from "@xonava/core/entity"
import { assertContractBinding } from "../openapi/operationRoutes"
import { isRouteContract, type RouteContract } from "../openapi/routeContract"
import type { CrudRuntime } from "./crud"
import { entityRateLimit } from "./crudHandlers/shared"
import type { EndpointRateLimit } from "./requestAdmission"
import { compileRouteGates, type RouteGates } from "./routeGates"

/** What a read and a mutation declare in the same words. */
export type RouteDeclaration<TContract extends RouteContract = RouteContract> = {
  /** The route. Its `operationId` names the route everywhere: its binding, its rate-limit counter and its audit records. */
  readonly contract: TContract
  readonly moduleKey: string
  /** The module action the caller must hold, for example `read`. */
  readonly action: string
  /** Limits requests. The contract must then say `rateLimited: true`. */
  readonly rateLimit?: EntityRateLimitSetting & { readonly key?: (request: Request, context: RequestContext) => string }
  /** Serves the route only while a feature flag is on. While it is off the route answers 404, which the contract must declare. */
  readonly flag?: RouteFlagSetting
  /** Counts the requests against a named quota. The contract must then say `rateLimited: true`. */
  readonly quota?: RouteQuotaSetting
} & CapabilityCheckConfig

export const ROUTE_DECLARATION_KEYS = ["contract", "moduleKey", "action", "rateLimit", "flag", "quota", "skipCapabilityCheck", "customCapabilityKey"] as const
const RATE_LIMIT_KEYS: ReadonlySet<string> = new Set(["max", "timeWindow", "algorithm", "cost", "consistency", "failureMode", "key"])

export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

export function assertKeys(where: string, value: object, allowed: ReadonlySet<string>): void {
  for (const key of Object.keys(value)) if (!allowed.has(key)) throw new ConfigurationError(`${where} has the unknown setting "${key}", which would have no effect. Fix: remove it, or use one of ${[...allowed].join(", ")}.`)
}

export function assertWholeNumber(where: string, value: unknown, max = Number.MAX_SAFE_INTEGER): void {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > max) throw new ConfigurationError(`${where} is ${String(value)}, which is out of range. Fix: use a whole number from 1 to ${max}.`)
}

/** The checked contract of a declaration, and how messages name the declaration. */
export function declaredContract(maker: string, noun: string, declaration: unknown, keys: ReadonlySet<string>): { readonly contract: RouteContract; readonly where: string } {
  if (!isObject(declaration)) throw new ConfigurationError(`${maker}() needs a declaration object. Fix: pass { contract, moduleKey, action, ... }.`)
  const { contract } = declaration
  if (!isRouteContract(contract)) throw new ConfigurationError(`${maker}() needs a contract made by defineRouteContract(), because a copy or a cast was never checked. Fix: pass the object defineRouteContract() returned.`)
  const where = `${noun} "${contract.operationId}"`
  assertKeys(where, declaration, keys)
  return { contract, where }
}

/** Checks what every declared route has in common: who may call it, how often, and that its contract says so. */
export function assertRouteDeclaration(where: string, declaration: RouteDeclaration): void {
  const { contract, rateLimit, flag, quota } = declaration
  for (const name of ["moduleKey", "action"] as const) {
    if (typeof declaration[name] !== "string" || declaration[name].trim() === "") throw new ConfigurationError(`${where} has no ${name}, so it could not be reached or permitted. Fix: set ${name} to a non-empty string.`)
  }
  if ((declaration.skipCapabilityCheck === true) === (typeof declaration.customCapabilityKey === "string" && declaration.customCapabilityKey !== "")) {
    throw new ConfigurationError(`${where} must say whether it needs a capability, so that none is skipped by accident. Fix: set either customCapabilityKey, or skipCapabilityCheck: true.`)
  }
  if (rateLimit !== undefined) {
    if (!isObject(rateLimit)) throw new ConfigurationError(`${where}: rateLimit must be an object. Fix: use { max, timeWindow, consistency }.`)
    assertKeys(`${where}: rateLimit`, rateLimit, RATE_LIMIT_KEYS)
    assertRateLimitSetting(where, contract.operationId, rateLimit)
    if (rateLimit.key !== undefined && typeof rateLimit.key !== "function") throw new ConfigurationError(`${where}: rateLimit.key must be a function. Fix: use key: (request, context) => "text", or leave it out to count each caller.`)
  }
  if (flag !== undefined) assertRouteFlagSetting(where, flag)
  if (quota !== undefined) assertRouteQuotaSetting(where, quota)
  if ((rateLimit !== undefined || quota !== undefined) !== contract.rateLimited) {
    throw new ConfigurationError(`${where} and its contract disagree about whether requests are limited, so the API document would be wrong. Fix: set rateLimited: true on the contract when the route has a rateLimit or a quota, and leave it out when it has neither.`)
  }
  if (flag !== undefined && flag.offStatus !== 403 && contract.errors["404"]?.includes("NOT_FOUND") !== true) {
    throw new ConfigurationError(`${where} answers 404 while its flag is off, but its contract does not say so, so the API document would be wrong. Fix: add errors: { 404: ["NOT_FOUND"] } to the contract, or set flag.offStatus to 403.`)
  }
}

/** A frozen copy of the shared settings, so that nothing changes them after they were checked. */
export function frozenRouteSettings({ rateLimit, flag, quota }: Pick<RouteDeclaration, "rateLimit" | "flag" | "quota">): Pick<RouteDeclaration, "rateLimit" | "flag" | "quota"> {
  return {
    ...(rateLimit === undefined ? {} : { rateLimit: Object.freeze({ ...rateLimit }) }),
    ...(flag === undefined ? {} : { flag: Object.freeze({ ...flag }) }),
    ...(quota === undefined ? {} : { quota: Object.freeze({ ...quota }) }),
  }
}

export interface CompiledRouteDeclaration {
  readonly binding: CompiledRouteBinding
  readonly rateLimit: EndpointRateLimit | undefined
  readonly rateLimitName: string
  readonly gates: RouteGates
}

/** Binds a declaration to a runtime. Refuses, at startup, a route no request can reach and a setting whose service is missing. */
export function compileRouteDeclaration(where: string, declaration: RouteDeclaration, runtime: CrudRuntime): CompiledRouteDeclaration {
  const { contract, moduleKey } = declaration
  const { operationId } = contract
  const bindings = runtime.requestNormalization.routeBindings
  const binding = Object.hasOwn(bindings, operationId) ? bindings[operationId] : undefined
  if (binding === undefined) throw new ConfigurationError(`${where} has no route binding "${operationId}", so no request can reach it. Fix: build the handler with bindRoute(runtime, declaration) as its runtime, or use createApplication().`)
  assertContractBinding(contract, binding)
  const rateLimit = entityRateLimit(declaration.rateLimit)
  assertRateLimitStore(where, rateLimit, runtime)
  return { binding, rateLimit, rateLimitName: `${moduleKey}:route:${operationId}`, gates: compileRouteGates(where, declaration, runtime, runtime.adapterDeps.telemetry) }
}

export function assertRateLimitStore(where: string, rateLimit: EndpointRateLimit | undefined, runtime: CrudRuntime): void {
  if (rateLimit?.consistency === "atomic" && !runtime.adapterDeps.getRateLimitStore) throw new ConfigurationError(`${where} declares an atomic rate limit, but the runtime has no rate-limit store, so requests could not be counted. Fix: pass adapterDeps.getRateLimitStore, or use consistency "best-effort".`)
}
