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

type AuditTransformMode = "sanitize" | "classify"

function boundedAuditTransform(
  value: unknown,
  mode: AuditTransformMode,
  classifications?: AuditFieldClassifications,
): unknown {
  let nodes = 0
  const ancestors = new WeakSet<object>()

  const transform = (current: unknown, depth: number): unknown => {
    if (depth > MAX_AUDIT_VALUE_DEPTH || ++nodes > MAX_AUDIT_VALUE_NODES) return "[truncated]"
    if (typeof current === "string") return mode === "sanitize" ? redactSensitiveText(current) : current
    if (current === null || typeof current !== "object") return current
    if (ancestors.has(current)) return "[circular]"

    ancestors.add(current)
    try {
      if (Array.isArray(current)) {
        const result: unknown[] = []
        for (let index = 0; index < current.length; index += 1) {
          if (nodes >= MAX_AUDIT_VALUE_NODES) {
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
        if (nodes >= MAX_AUDIT_VALUE_NODES) {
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
export function defaultAuditSanitizer(value: unknown): unknown {
  return boundedAuditTransform(value, "sanitize")
}

/** Applies explicit schema policy before heuristic redaction. Omission is structural and wins. */
export function classifyAuditValue(value: unknown, classifications?: AuditFieldClassifications): unknown {
  if (!classifications || !value || typeof value !== "object") return value
  return boundedAuditTransform(value, "classify", classifications)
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
