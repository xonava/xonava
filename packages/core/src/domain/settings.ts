import { ConfigurationError } from "./errors"

/** Where a resolved setting came from. The nearest place wins: a call over a declaration, a declaration over the runtime. */
export type SettingOrigin = "default" | "runtime" | "declaration" | "call"

/** A whole number from `min` to `max`. Without `default` the setting is off until somebody sets it. */
export interface NumberSettingRule {
  readonly default?: number
  readonly min: number
  readonly max: number
}
/** One of a few words. */
export interface ChoiceSettingRule {
  readonly default?: string
  readonly oneOf: readonly string[]
}
export type SettingRule = NumberSettingRule | ChoiceSettingRule
export type SettingRules<T extends object> = { readonly [K in keyof T]-?: SettingRule }

export interface ResolvedSetting<V> {
  /** `undefined`: nobody set it and it has no default. */
  readonly value: V | undefined
  readonly origin: SettingOrigin
}
export type ResolvedSettings<T extends object> = { readonly [K in keyof T]-?: ResolvedSetting<NonNullable<T[K]>> }

/** The same settings as given in each place. The framework default comes from the rules. */
export interface SettingPlaces<T extends object> {
  readonly runtime?: Partial<T> | undefined
  readonly declaration?: Partial<T> | undefined
  readonly call?: Partial<T> | undefined
}

const NEAREST_LAST = ["runtime", "declaration", "call"] as const

function assertValue(name: string, rule: SettingRule, value: unknown): void {
  const standard = rule.default === undefined ? "" : ` (default ${rule.default})`
  if ("oneOf" in rule) {
    if (!rule.oneOf.includes(value as string)) throw new ConfigurationError(`${name} must be one of ${rule.oneOf.join(", ")}${standard}, got ${String(value)}. Fix: use one of them, or remove ${name}.`)
    return
  }
  if (!Number.isSafeInteger(value) || (value as number) < rule.min || (value as number) > rule.max) {
    throw new ConfigurationError(`${name} must be a whole number from ${rule.min} to ${rule.max}${standard}, got ${String(value)}. Fix: set ${name} inside that range, or remove it.`)
  }
}

/** Checks the settings given in one place: a plain object, only known names, every value in its range. `undefined` counts as not set. */
export function assertSettings<T extends object>(where: string, rules: SettingRules<T>, given: unknown): asserts given is Partial<T> | undefined {
  if (given === undefined) return
  if (typeof given !== "object" || given === null || Array.isArray(given)) throw new ConfigurationError(`${where} must be an object of settings. Fix: use ${Object.keys(rules).join(", ")}.`)
  for (const [name, value] of Object.entries(given)) {
    if (!Object.hasOwn(rules, name)) throw new ConfigurationError(`${where} has the unknown setting "${name}", which would have no effect. Fix: remove it, or use one of ${Object.keys(rules).join(", ")}.`)
    if (value !== undefined) assertValue(`${where}.${name}`, rules[name as keyof T], value)
  }
}

/** Refuses an option that does not exist: a misspelled or renamed one would silently leave the default in force. */
export function assertOptionNames<T extends object>(where: string, names: { readonly [K in keyof Required<T>]: true }, given: T): void {
  const unknown = Object.keys(given).find((name) => !Object.hasOwn(names, name))
  if (unknown !== undefined) throw new ConfigurationError(`${where} has the unknown setting "${unknown}", which would have no effect. Fix: remove it, or use one of ${Object.keys(names).join(", ")}.`)
}

/** Checks one number that is set in one place only, and returns it or its default. */
export function resolveNumberSetting(name: string, rule: NumberSettingRule & { readonly default: number }, value: number | undefined): number {
  if (value === undefined) return rule.default
  assertValue(name, rule, value)
  return value
}

/** Checks the settings of a group that is set in one place only, and returns them with the defaults filled in, frozen. */
export function settingsWithDefaults<T extends object>(where: string, rules: SettingRules<T>, given: { readonly [K in keyof T]?: T[K] | undefined } | undefined): Partial<T> {
  assertSettings(where, rules, given)
  return Object.freeze(Object.fromEntries(Object.entries<SettingRule>(rules)
    .map(([name, rule]) => [name, (given as Record<string, unknown> | undefined)?.[name] ?? rule.default] as const)
    .filter(([, value]) => value !== undefined))) as Partial<T>
}

/**
 * Resolves settings that can be given in more than one place. Every place is checked, also where a nearer one wins, so a wrong
 * value never waits for the day the nearer one is removed. The result says for each setting which place it came from.
 */
export function resolveSettings<T extends object>(where: string, rules: SettingRules<T>, places: SettingPlaces<T>): ResolvedSettings<T> {
  const resolved: Record<string, ResolvedSetting<unknown>> = {}
  for (const [name, rule] of Object.entries<SettingRule>(rules)) resolved[name] = { value: rule.default, origin: "default" }
  for (const origin of NEAREST_LAST) {
    const given: unknown = places[origin]
    assertSettings(`${where} (${origin})`, rules, given)
    for (const [name, value] of Object.entries(given ?? {})) if (value !== undefined) resolved[name] = { value, origin }
  }
  for (const setting of Object.values(resolved)) Object.freeze(setting)
  return Object.freeze(resolved) as ResolvedSettings<T>
}

/** The values alone, for the code that uses them. With `"given"`, only those somebody set. */
export function settingValues<T extends object>(settings: ResolvedSettings<T>, which: "all" | "given" = "all"): Partial<T> {
  return Object.freeze(Object.fromEntries(Object.entries<ResolvedSetting<unknown>>(settings)
    .filter(([, setting]) => setting.value !== undefined && (which === "all" || setting.origin !== "default"))
    .map(([name, setting]) => [name, setting.value]))) as Partial<T>
}
