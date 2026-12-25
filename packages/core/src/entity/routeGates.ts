import { ConfigurationError } from "../domain/errors"
import { MAX_FEATURE_FLAG_KEY_LENGTH } from "../feature-flags/evaluationContext"
import { isStorableQuotaKey, MAX_QUOTA_KEY_LENGTH } from "../quota/storage"

/** Serves a route only while a feature flag is on. The same setting on an entity, a read and a mutation. */
export interface RouteFlagSetting {
  /** The flag's key, as the feature-flag service knows it. Only the value `true` is on. */
  readonly key: string
  /** The status a caller gets while the flag is off. Default 404: the route looks as if it did not exist. */
  readonly offStatus?: 404 | 403
  /** What counts when the flag cannot be read. `fail-closed` (the default) is off, `fail-open` is on. */
  readonly failureMode?: "fail-closed" | "fail-open"
}

/** Counts the requests of a route against a named quota. The same setting on an entity, a read and a mutation. */
export interface RouteQuotaSetting {
  /** A name declared in `createQuota`. Its limit, window and failure mode are set there. */
  readonly name: string
  /** Units one request uses. Default 1. */
  readonly amount?: number
  /** Who shares the units: everyone in the scope, such as the tenant (`"scope"`, the default), or each principal alone. */
  readonly per?: "scope" | "principal"
}

export type EntityRouteName = "list" | "detail" | "create" | "update" | "delete"
/** One setting for every route of the entity, or one per route. */
export type EntityGateSetting<TSetting> = TSetting | { readonly [K in EntityRouteName]?: TSetting }

export const ENTITY_ROUTE_NAMES: readonly EntityRouteName[] = ["list", "detail", "create", "update", "delete"]

function assertKeys(where: string, value: unknown, known: readonly string[]): asserts value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ConfigurationError(`${where} must be an object. Fix: use only ${known.join(", ")}.`)
  const unknown = Object.keys(value).filter((key) => !known.includes(key))
  if (unknown.length > 0) throw new ConfigurationError(`${where} has the unknown setting "${unknown[0]!}", which would have no effect. Fix: use only ${known.join(", ")}.`)
}

function assertOneOf(where: string, value: unknown, allowed: readonly unknown[]): void {
  if (value !== undefined && !allowed.includes(value)) throw new ConfigurationError(`${where} is not recognised. Fix: use ${allowed.join(" or ")}.`)
}

/** Checks a `flag` setting. `subject` names who declares it, as in `Entity "order"`. */
export function assertRouteFlagSetting(subject: string, setting: unknown): asserts setting is RouteFlagSetting {
  assertKeys(`${subject}: flag`, setting, ["key", "offStatus", "failureMode"])
  const { key } = setting
  if (typeof key !== "string" || key.trim() === "" || key.length > MAX_FEATURE_FLAG_KEY_LENGTH) throw new ConfigurationError(`${subject}: flag.key must be 1 to ${MAX_FEATURE_FLAG_KEY_LENGTH} characters, so that a flag can be read. Fix: use the key of the flag, such as "new-orders".`)
  assertOneOf(`${subject}: flag.offStatus`, setting.offStatus, [404, 403])
  assertOneOf(`${subject}: flag.failureMode`, setting.failureMode, ["fail-closed", "fail-open"])
}

/** Checks a `quota` setting. `subject` names who declares it, as in `Entity "order"`. */
export function assertRouteQuotaSetting(subject: string, setting: unknown): asserts setting is RouteQuotaSetting {
  assertKeys(`${subject}: quota`, setting, ["name", "amount", "per"])
  const { name, amount } = setting
  if (!isStorableQuotaKey(name)) throw new ConfigurationError(`${subject}: quota.name must be 1 to ${MAX_QUOTA_KEY_LENGTH} characters of well-formed text. Fix: use a name declared in createQuota.`)
  if (amount !== undefined && (!Number.isSafeInteger(amount) || (amount as number) < 1)) throw new ConfigurationError(`${subject}: quota.amount must be a whole number from 1 to ${Number.MAX_SAFE_INTEGER}. Fix: leave it out to use 1 unit for each request.`)
  assertOneOf(`${subject}: quota.per`, setting.per, ["scope", "principal"])
}

/** Checks a setting an entity gives for all its routes or per route. `mainKey` is the key that only the setting itself has. */
export function assertEntityGateSetting(subject: string, name: string, mainKey: string, setting: unknown, assertSetting: (subject: string, setting: unknown) => void): void {
  if (typeof setting === "object" && setting !== null && !Object.hasOwn(setting, mainKey) && Object.keys(setting).some((key) => (ENTITY_ROUTE_NAMES as readonly string[]).includes(key))) {
    assertKeys(`${subject}: ${name}`, setting, ENTITY_ROUTE_NAMES)
    for (const [route, one] of Object.entries(setting)) if (one !== undefined) assertSetting(`${subject} route ${route}`, one)
    return
  }
  assertSetting(subject, setting)
}

/** The setting one route of an entity has: its own, the entity's, or none. */
export function entityGateFor<TSetting extends RouteFlagSetting | RouteQuotaSetting>(setting: EntityGateSetting<TSetting> | undefined, route: EntityRouteName): TSetting | undefined {
  if (setting === undefined) return undefined
  if ("key" in setting || "name" in setting) return setting as TSetting
  const perRoute: { readonly [K in EntityRouteName]?: TSetting } = setting
  return perRoute[route]
}
