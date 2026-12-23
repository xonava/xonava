import type { IoContext } from "../../operation/deadline"
import type { Principal } from "../../domain/principal"
import type { PersistenceProvider } from "../../persistence/provider"
import { redactSensitiveText } from "./auditRedaction"
import { ConfigurationError } from "../../domain/errors"

export type AuditSanitizer = (value: unknown) => unknown
export type AuditFieldClassification = "include" | "mask" | "omit"
export type AuditFieldClassifications = Record<string, AuditFieldClassification>

const SENSITIVE_AUDIT_KEYS = /(?:address|api.?key|auth|birth|card|clinical|diagnos|email|name|note|password|patient|phone|secret|ssn|symptom|token|medical|\bmrn\b)/i
export const MAX_AUDIT_VALUE_DEPTH = 64
export const MAX_AUDIT_VALUE_NODES = 10_000
/** Safety ceilings for `valueLimits`: past these the transform's own cost is no longer bounded in practice. */
export const MAX_AUDIT_VALUE_NODES_CEILING = 100_000
export const MAX_AUDIT_VALUE_DEPTH_CEILING = 256

/** How much of a before/after value one audit record keeps; the rest becomes `"[truncated]"`. Both default to today's limits. */
export interface AuditValueLimits {
  maxNodes?: number
  maxDepth?: number
}

export interface ResolvedAuditValueLimits {
  readonly maxNodes: number
  readonly maxDepth: number
}

const DEFAULT_AUDIT_VALUE_LIMITS: ResolvedAuditValueLimits = Object.freeze({ maxNodes: MAX_AUDIT_VALUE_NODES, maxDepth: MAX_AUDIT_VALUE_DEPTH })

/** Validates `valueLimits` once (at definition time) and returns frozen limits with the defaults filled in. */
export function resolveAuditValueLimits(limits: AuditValueLimits | undefined, owner: string): ResolvedAuditValueLimits {
  if (limits === undefined) return DEFAULT_AUDIT_VALUE_LIMITS
  if (limits === null || typeof limits !== "object" || Array.isArray(limits)) throw new ConfigurationError(`${owner} has an audit valueLimits value that is not an object. Fix: declare valueLimits as { maxNodes, maxDepth }.`)
  const checks = [["maxNodes", MAX_AUDIT_VALUE_NODES_CEILING], ["maxDepth", MAX_AUDIT_VALUE_DEPTH_CEILING]] as const
  for (const key of Object.keys(limits)) if (!checks.some(([name]) => name === key)) throw new ConfigurationError(`${owner} declares unknown audit value limit "${key}". Fix: use maxNodes and maxDepth only.`)
  const resolved = { ...DEFAULT_AUDIT_VALUE_LIMITS } as { maxNodes: number; maxDepth: number }
  for (const [key, ceiling] of checks) {
    const value = limits[key]
    if (value === undefined) continue
    if (!Number.isSafeInteger(value) || value < 1 || value > ceiling) throw new ConfigurationError(`${owner} audit value limit ${key} must be a whole number from 1 to ${ceiling}. Fix: set valueLimits.${key} inside that range.`)
    resolved[key] = value
  }
  return Object.freeze(resolved)
}

type AuditTransformMode = "sanitize" | "classify"

function boundedAuditTransform(
  value: unknown,
  mode: AuditTransformMode,
  classifications?: AuditFieldClassifications,
  limits: ResolvedAuditValueLimits = DEFAULT_AUDIT_VALUE_LIMITS,
): unknown {
  const { maxNodes, maxDepth } = limits
  let nodes = 0
  const ancestors = new WeakSet<object>()

  const transform = (current: unknown, depth: number): unknown => {
    if (depth > maxDepth || ++nodes > maxNodes) return "[truncated]"
    if (typeof current === "string") return mode === "sanitize" ? redactSensitiveText(current) : current
    if (current === null || typeof current !== "object") return current
    if (ancestors.has(current)) return "[circular]"

    ancestors.add(current)
    try {
      if (Array.isArray(current)) {
        const result: unknown[] = []
        for (let index = 0; index < current.length; index += 1) {
          if (nodes >= maxNodes) {
            result.push("[truncated]")
            break
          }
          const descriptor = Object.getOwnPropertyDescriptor(current, String(index))
          result.push(!descriptor || !("value" in descriptor) ? "[unavailable]" : transform(descriptor.value, depth + 1))
        }
        return result
      }

      const result: Record<string, unknown> = Object.create(null)
      for (const key in current) {
        if (!Object.hasOwn(current, key)) continue
        if (nodes >= maxNodes) {
          result.__truncated__ = "[truncated]"
          break
        }
        const classification = classifications?.[key]
        if (mode === "classify" && classification === "omit") continue
        if (mode === "sanitize" && SENSITIVE_AUDIT_KEYS.test(key)) {
          result[key] = "[redacted]"
          continue
        }
        if (mode === "classify" && classification === "mask") {
          result[key] = "[masked]"
          continue
        }
        const descriptor = Object.getOwnPropertyDescriptor(current, key)
        result[key] = !descriptor || !("value" in descriptor) ? "[unavailable]" : transform(descriptor.value, depth + 1)
      }
      return result
    } finally {
      ancestors.delete(current)
    }
  }

  return transform(value, 0)
}

/** Conservative fallback used when an operation has not supplied an app policy. */
export function defaultAuditSanitizer(value: unknown, limits?: ResolvedAuditValueLimits): unknown {
  return boundedAuditTransform(value, "sanitize", undefined, limits)
}

/** Applies explicit schema policy before heuristic redaction. Omission is structural and wins. */
export function classifyAuditValue(value: unknown, classifications?: AuditFieldClassifications, limits?: ResolvedAuditValueLimits): unknown {
  if (!classifications || !value || typeof value !== "object") return value
  return boundedAuditTransform(value, "classify", classifications, limits)
}

/**
 * The one path both operation pipelines use: schema classification, then the operation's sanitizer. The framework's default
 * sanitizer honours `valueLimits`; an app-supplied sanitizer receives the classified value and owns its own bounds.
 */
export function sanitizeAuditValue(value: unknown, args: { sanitizer?: AuditSanitizer | undefined; classifications?: AuditFieldClassifications | undefined; limits?: ResolvedAuditValueLimits | undefined }): unknown {
  const classified = classifyAuditValue(value, args.classifications, args.limits)
  return args.sanitizer === undefined || args.sanitizer === defaultAuditSanitizer ? defaultAuditSanitizer(classified, args.limits) : args.sanitizer(classified)
}

export interface AuditRecord {
  id: string
  occurredAt: Date
  action: string
  resourceType: string
  resourceId: string
  actor: Principal
  tenantId: string | null
  oldValue: Record<string, unknown> | null
  newValue: Record<string, unknown> | null
  metadata?: Record<string, unknown>
  /** Why the change was made. May hold personal data; erasable like `actorId`. */
  reason?: string
}

export function buildAuditRecord(args: {
  id: string
  occurredAt: Date
  actor: Principal
  action: string
  resourceType: string
  resourceId: string
  tenantId: string | null
  oldValue?: Record<string, unknown> | null
  newValue?: Record<string, unknown> | null
  metadata?: Record<string, unknown>
}): AuditRecord {
  return {
    id: args.id,
    occurredAt: args.occurredAt,
    actor: args.actor,
    action: args.action,
    resourceType: args.resourceType,
    resourceId: args.resourceId,
    tenantId: args.tenantId,
    oldValue: args.oldValue ?? null,
    newValue: args.newValue ?? null,
    ...(args.metadata !== undefined ? { metadata: args.metadata } : {}),
  }
}

export interface AuditSink {
  write(record: AuditRecord, io?: IoContext): Promise<void>
}

export interface AuditSinkFactory {
  create(persistence: PersistenceProvider): AuditSink
}

/** Adapts a persistence-aware sink constructor to the common composition port. */
export function createAuditSinkFactory(create: (persistence: PersistenceProvider) => AuditSink): AuditSinkFactory {
  return { create }
}

export const DEFAULT_AUDIT_PRUNE_LIMIT = 1000
export const MAX_AUDIT_PRUNE_LIMIT = 10_000

/**
 * Deletes audit records whose `createdAt` is older than `olderThanMs` by the store's database clock. Audit records are
 * evidence: choose the retention your compliance obligations require. Nothing is deleted unless you call `prune`.
 */
export interface AuditPruneRequest {
  readonly olderThanMs: number
  /** Records deleted at most by this call; defaults to `DEFAULT_AUDIT_PRUNE_LIMIT`. */
  readonly limit?: number
}

export interface AuditPruneResult {
  /** Records deleted. Fewer than the limit means nothing else was prunable when the call ran. */
  readonly deleted: number
}

/** A store that can delete old audit records. Calls are safe to repeat and to overlap. */
export interface AuditRetentionPort {
  prune(request: AuditPruneRequest, io?: IoContext): Promise<AuditPruneResult>
}

/**
 * A store that deletes the guard rows of D1 atomic batches (the mutation-assertion and idempotency-commit rows of
 * `idempotency_assertions`). Guard rows are not evidence, so the window is an operational choice; the request, the result and
 * the limits are the audit prune's, so the same validation and batch rules apply.
 */
export type AssertionRetentionPort = AuditRetentionPort

export interface ValidatedAuditPrune {
  readonly olderThanMs: number
  readonly limit: number
}

export function validateAuditPrune(request: AuditPruneRequest): ValidatedAuditPrune {
  const { olderThanMs } = request
  if (!Number.isSafeInteger(olderThanMs) || olderThanMs < 1) throw new ConfigurationError("Audit prune olderThanMs must be a positive safe integer")
  const limit = request.limit ?? DEFAULT_AUDIT_PRUNE_LIMIT
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_AUDIT_PRUNE_LIMIT) throw new ConfigurationError(`Audit prune limit must be an integer from 1 to ${MAX_AUDIT_PRUNE_LIMIT}`)
  return Object.freeze({ olderThanMs, limit })
}
