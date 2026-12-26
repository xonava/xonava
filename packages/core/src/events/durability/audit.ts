import type { IoContext } from "../../operation/deadline"
import type { Principal } from "../../domain/principal"
import type { PersistenceProvider } from "../../persistence/provider"
import { redactSensitiveText } from "./auditRedaction"
import { ConfigurationError } from "../../domain/errors"

/** What an erased text field holds; erased JSON fields hold null. */
export const AUDIT_ERASED_TEXT = "[erased]"
export type AuditSanitizer = (value: unknown) => unknown
/**
 * How one audited field is kept: `omit` drops it, `mask` replaces its value, `include` leaves it to the sanitizer, and
 * `reveal` keeps the value of that top-level field readable (business configuration such as a legal name or an effective
 * date). Under `reveal` nested keys that look like credentials are still redacted and the size limits still apply.
 */
export type AuditFieldClassification = "include" | "mask" | "omit" | "reveal"
export type AuditFieldClassifications = Record<string, AuditFieldClassification>

const SENSITIVE_AUDIT_KEYS = /(?:address|api.?key|auth|birth|card|clinical|diagnos|email|name|note|password|patient|phone|secret|ssn|symptom|token|medical|\bmrn\b)/i
const CREDENTIAL_AUDIT_KEYS = /(?:api.?key|auth|card|credential|pass(?:word|wd|phrase)|private.?key|secret|ssn|token)/i
export const MAX_AUDIT_VALUE_DEPTH = 64
export const MAX_AUDIT_VALUE_NODES = 10_000
/** Safety ceilings for `valueLimits`: past these the transform's own cost is no longer bounded in practice. */
export const MAX_AUDIT_VALUE_NODES_CEILING = 100_000
export const MAX_AUDIT_VALUE_DEPTH_CEILING = 256

/** How much of a before/after value one audit record keeps; the rest becomes `"[truncated]"`. Both default to today's limits. */
export interface AuditValueLimits {
  /** Values, objects and lists kept of one audited value; the rest is written as "[truncated]". */
  maxNodes?: number
  /** How deep an audited value is kept; deeper parts are written as "[truncated]". */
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

/** Refuses, at definition time, `reveal` on a field whose name looks like a credential. */
export function assertRevealableAuditFields(classifications: AuditFieldClassifications | undefined, owner: string): void {
  for (const [field, classification] of Object.entries(classifications ?? {})) {
    if (classification === "reveal" && CREDENTIAL_AUDIT_KEYS.test(field)) throw new ConfigurationError(`${owner} declares audit classification "reveal" for "${field}", whose name looks like a credential. Fix: leave the field redacted.`)
  }
}

const revealedFields = (classifications: AuditFieldClassifications | undefined): string[] =>
  Object.keys(classifications ?? {}).filter((field) => classifications![field] === "reveal" && !CREDENTIAL_AUDIT_KEYS.test(field))

const restoringSanitizers = new WeakSet<AuditSanitizer>()

/**
 * Marks a framework sanitizer (one the framework installs itself) as honouring `reveal`: after it runs, the revealed fields
 * are restored. A sanitizer an application supplies is not marked, so it runs over everything, last.
 */
export function revealingAuditSanitizer(sanitizer: AuditSanitizer): AuditSanitizer {
  const marked: AuditSanitizer = (value) => sanitizer(value)
  restoringSanitizers.add(marked)
  return marked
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
  const reveals = new Set(revealedFields(classifications))
  const ancestors = new WeakSet<object>()

  const transform = (current: unknown, depth: number, revealed: boolean): unknown => {
    if (depth > maxDepth || ++nodes > maxNodes) return "[truncated]"
    if (typeof current === "string") return mode === "sanitize" && !revealed ? redactSensitiveText(current) : current
    if (current === null || typeof current !== "object") return current
    // A date has no own properties: without this a revealed effective date would be recorded as {}.
    if (revealed && current instanceof Date) return Number.isNaN(Date.prototype.getTime.call(current)) ? "[unavailable]" : Date.prototype.toISOString.call(current)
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
          result.push(!descriptor || !("value" in descriptor) ? "[unavailable]" : transform(descriptor.value, depth + 1, revealed))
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
        const reveal = depth === 0 && reveals.has(key)
        if (mode === "sanitize" && !reveal && (revealed ? CREDENTIAL_AUDIT_KEYS : SENSITIVE_AUDIT_KEYS).test(key)) {
          result[key] = "[redacted]"
          continue
        }
        if (mode === "classify" && classification === "mask") {
          result[key] = "[masked]"
          continue
        }
        const descriptor = Object.getOwnPropertyDescriptor(current, key)
        result[key] = !descriptor || !("value" in descriptor) ? "[unavailable]" : transform(descriptor.value, depth + 1, revealed || reveal)
      }
      return result
    } finally {
      ancestors.delete(current)
    }
  }

  return transform(value, 0, false)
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
  const { sanitizer } = args
  if (sanitizer === undefined || sanitizer === defaultAuditSanitizer) return boundedAuditTransform(classified, "sanitize", args.classifications, args.limits)
  const sanitized = sanitizer(classified)
  const reveals = revealedFields(args.classifications)
  if (!restoringSanitizers.has(sanitizer) || reveals.length === 0 || !classified || typeof classified !== "object" || Array.isArray(classified)) return sanitized
  const kept = boundedAuditTransform(classified, "sanitize", args.classifications, args.limits) as Record<string, unknown>
  const restored = { ...sanitized as Record<string, unknown> }
  for (const field of reveals) if (Object.hasOwn(kept, field)) restored[field] = kept[field]
  return restored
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
  /** Set by the framework for `audit.link: "transaction"`: the sink or batch links the record into its chain with the write. Not a column. */
  link?: "transaction"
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
  /** True when `write` links a record with `link: "transaction"` in the same transaction. A sink without it is refused for such records. */
  readonly linksInTransaction?: boolean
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

/** Whether any key anywhere in the value looks like a credential (password, token, secret, card, ...). */
export function hasCredentialKey(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false
  return Object.entries(value).some(([key, nested]) => (!Array.isArray(value) && CREDENTIAL_AUDIT_KEYS.test(key)) || hasCredentialKey(nested))
}
