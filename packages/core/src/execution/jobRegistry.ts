import { assertTimerDelayWithinLimit, type JobDefinition } from "./types"
import { ConfigurationError, ValidationError } from "../domain/errors"
import { cloneAndFreezeDefinition } from "../kernel/definitionIntegrity"

export interface JobRegistryEntry {
  definition: JobDefinition
  registeredAt: Date
}
export interface JobRegistry {
  register(definition: JobDefinition): void
  get(type: string, version: number): JobDefinition | undefined
  has(type: string, version: number): boolean
  list(): readonly JobRegistryEntry[]
  decode(type: string, version: number, payload: unknown, targetVersion?: number): { readonly definition: JobDefinition; readonly payload: unknown }
}

/**
 * The registry cannot produce a runnable definition for a stored job: its type
 * is unknown, its version is newer than any registered one, or an upcaster on
 * the path to the target version is missing. Another worker may still run it.
 */
export class JobDefinitionUnavailableError extends ValidationError {
  constructor(message: string) {
    super(message)
  }
}

export interface JobPayloadUpcaster { readonly type: string; readonly from: number; readonly to: number; readonly upcast: (payload: unknown) => unknown }

export function createJobRegistry(options?: { now?: () => Date; upcasters?: readonly JobPayloadUpcaster[] }): JobRegistry {
  const entries = new Map<string, { definition: JobDefinition; registeredAt: Date }>()

  function key(type: string, version: number): string {
    return `${type}@${version}`
  }

  return {
    register(definition: JobDefinition): void {
      validateJobDefinition(definition)
      const k = key(definition.type, definition.version)
      if (entries.has(k)) {
        throw new ConfigurationError(
          `Job definition ${definition.type}@${definition.version} is registered twice. Fix: register each job type and version once, or raise the version for a changed definition.`,
        )
      }
      entries.set(k, { definition: cloneAndFreezeDefinition(definition), registeredAt: options?.now?.() ?? new Date() })
    },

    get(type: string, version: number): JobDefinition | undefined {
      return entries.get(key(type, version))?.definition
    },

    has(type: string, version: number): boolean {
      return entries.has(key(type, version))
    },

    list(): readonly JobRegistryEntry[] {
      return Array.from(entries.values()).map((entry) => ({
        definition: entry.definition,
        registeredAt: entry.registeredAt,
      }))
    },
    decode(type, version, payload, targetVersion) {
      const available = Array.from(entries.values()).filter(entry => entry.definition.type === type).map(entry => entry.definition.version)
      const target = targetVersion ?? Math.max(...available)
      if (!Number.isFinite(target)) throw new JobDefinitionUnavailableError(`Unknown job type: ${type}`)
      let current = version; let value = payload
      while (current < target) {
        const step = options?.upcasters?.find(candidate => candidate.type === type && candidate.from === current && candidate.to === current + 1)
        if (!step) throw new JobDefinitionUnavailableError(`Missing job payload upcaster: ${type}@${current}->${current + 1}`)
        value = step.upcast(value); current += 1
      }
      if (current !== target) throw new JobDefinitionUnavailableError(`Job payload cannot be downcast: ${type}@${version}->${target}`)
      const definition = entries.get(key(type, target))?.definition
      if (!definition) throw new JobDefinitionUnavailableError(`Unknown job definition: ${type}@${target}`)
      return { definition, payload: definition.decodePayload(value) }
    },
  }
}

function validateJobDefinition(definition: JobDefinition): void {
  if (!definition || typeof definition !== "object") throw new ConfigurationError("Job definition must be an object.")
  if (typeof definition.type !== "string" || definition.type.trim().length === 0) throw new ConfigurationError("Job type must be non-empty.")
  if (!Number.isInteger(definition.version) || definition.version < 1) throw new ConfigurationError("Job version must be a positive integer.")
  if (!Number.isInteger(definition.maxAttempts) || definition.maxAttempts < 1) throw new ConfigurationError("maxAttempts must be a positive integer.")
  if (!Number.isFinite(definition.retryDelayMs) || definition.retryDelayMs < 0) throw new ConfigurationError("retryDelayMs must be finite and non-negative.")
  if (!Number.isFinite(definition.retryBackoffMultiplier) || definition.retryBackoffMultiplier <= 0) throw new ConfigurationError("retryBackoffMultiplier must be finite and greater than zero.")
  if (definition.timeoutMs !== undefined && (!Number.isFinite(definition.timeoutMs) || definition.timeoutMs <= 0)) throw new ConfigurationError("timeoutMs must be finite and greater than zero.")
  if (definition.timeoutMs !== undefined) assertTimerDelayWithinLimit("timeoutMs", definition.timeoutMs)
  if (typeof definition.decodePayload !== "function") throw new ConfigurationError("Job definition must provide decodePayload.")
  if (typeof definition.execute !== "function") throw new ConfigurationError("Job definition must provide execute.")
}
