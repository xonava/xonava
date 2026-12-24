import { ConfigurationError, ValidationError } from "../../domain/errors"
import { sanitizeAuditValue, type AuditSanitizer } from "./audit"

export const MAX_AUDIT_REASON_LENGTH = 1000
/** Control characters other than newline and tab, and surrogates without their pair. */
const REFUSED = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\p{Cs}]/u

export interface AuditReasonConfig<TInput> {
  /** Why the change was made, read from the operation input. `null` or `undefined` means none was given. */
  resolveReason?: (args: { input: TInput }) => string | null | undefined
  /** Refuse the operation when no reason is given. Needs `resolveReason`. */
  reasonRequired?: boolean
}

export function assertAuditReasonConfig(config: AuditReasonConfig<never>, owner: string): void {
  if (config.resolveReason !== undefined && typeof config.resolveReason !== "function") throw new ConfigurationError(`${owner} audit resolveReason is not a function. Fix: declare resolveReason as ({ input }) => string.`)
  if (config.reasonRequired !== undefined && typeof config.reasonRequired !== "boolean") throw new ConfigurationError(`${owner} audit reasonRequired is not a boolean. Fix: set it to true or false.`)
  if (config.reasonRequired === true && config.resolveReason === undefined) throw new ConfigurationError(`${owner} requires an audit reason but cannot read one. Fix: declare audit.resolveReason, or remove reasonRequired.`)
}

/**
 * The reason of one run: trimmed, bounded, and redacted by the operation's audit sanitizer like every other audit value.
 * Errors never repeat the text, which may be personal data.
 */
export function resolveAuditReason<TInput>(config: AuditReasonConfig<TInput> | undefined, input: TInput, sanitizer?: AuditSanitizer): string | undefined {
  if (!config?.resolveReason) return undefined
  const raw: unknown = config.resolveReason({ input })
  if (raw === null || raw === undefined) {
    if (config.reasonRequired) throw new ValidationError("This operation needs a reason for the audit record. Fix: send a reason of 1 to 1000 characters.")
    return undefined
  }
  const reason = typeof raw === "string" ? raw.trim() : ""
  if (reason.length === 0 || reason.length > MAX_AUDIT_REASON_LENGTH || REFUSED.test(reason)) {
    throw new ValidationError("The audit reason is not valid. Fix: send 1 to 1000 characters of text, with no control characters other than newline and tab.")
  }
  const sanitized = sanitizeAuditValue(reason, { sanitizer })
  if (typeof sanitized !== "string" || sanitized.length === 0) throw new ConfigurationError("The audit sanitizer did not return text for a reason. Fix: return a non-empty string for string values.")
  return sanitized
}
