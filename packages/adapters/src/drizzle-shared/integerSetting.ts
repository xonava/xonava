import { ConfigurationError } from "@xonava/core/domain"

/**
 * Validates one numeric performance setting when the store or adapter is built and returns the value to use: the default
 * when the setting is absent, otherwise a whole number inside `[min, max]`. Anything else fails at startup with a `Fix:`.
 */
export function resolveIntegerSetting(args: { readonly name: string; readonly value: number | undefined; readonly defaultValue: number; readonly min: number; readonly max: number }): number {
  const { name, value, defaultValue, min, max } = args
  if (value === undefined) return defaultValue
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new ConfigurationError(`${name} must be a whole number from ${min} to ${max} (default ${defaultValue}), got ${String(value)}. Fix: set ${name} inside that range, or remove it to use the default.`)
  }
  return value
}
