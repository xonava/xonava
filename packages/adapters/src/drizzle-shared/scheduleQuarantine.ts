import { ValidationError } from "@xonava/core/domain"
import type { ClaimDueSchedulesArgs, JobExecutionScope, ScheduleQuarantineReason, ScheduleScope } from "@xonava/core/execution"
import { decodePersistedJobScope, readPersistedScopeKey } from "./jobScope"

/**
 * Errors raised for a schedule row whose `scope`, `tenant_id` and `scope_key` do not decode to an execution scope. They are plain
 * `ValidationError`s (the error a store without quarantine columns still throws); this set only marks them so a store that has the
 * columns can tell a corrupt row from any other failure and set the row aside.
 */
const invalidScopeErrors = new WeakSet<Error>()

/** True for an error `decodeScheduleScope` raised: the row is corrupt, not the database unavailable. */
export function isInvalidScheduleScope(error: unknown): error is ValidationError {
  return error instanceof Error && invalidScopeErrors.has(error)
}

function invalidScope(message: string): ValidationError {
  const error = new ValidationError(message)
  invalidScopeErrors.add(error)
  return error
}

/**
 * Decodes a schedule row's scope. Throws a marked `ValidationError` for a missing or unknown scope and for an identity that does not
 * fit the scope (a tenant schedule without a tenant, a platform or system schedule with one, a blank scope key).
 */
export function decodeScheduleScope(scheduleId: unknown, scope: unknown, tenantId: string | null, scopeKey: unknown): { scope: ScheduleScope; executionScope: JobExecutionScope } {
  if (scope !== "tenant" && scope !== "platform" && scope !== "system") throw invalidScope(`Schedule ${String(scheduleId)} has a missing or invalid scope`)
  try {
    return { scope, executionScope: decodePersistedJobScope(scope, tenantId, readPersistedScopeKey(scopeKey)) }
  } catch {
    // The decoder words the problem in job terms; the row id and the code are what an operator needs.
    throw invalidScope(`Schedule ${String(scheduleId)} has an invalid scope identity`)
  }
}

/** The one reason a store quarantines a row today. */
export const INVALID_SCOPE_QUARANTINE: ScheduleQuarantineReason = "invalid_scope"

/** Reports a quarantine to the claim's observer; the observer is observational, so what it throws never fails the claim. */
export function reportScheduleQuarantine(args: Pick<ClaimDueSchedulesArgs, "onQuarantined">, scheduleId: string, reason: ScheduleQuarantineReason): void {
  try { args.onQuarantined?.({ scheduleId, reason }) } catch { /* observational */ }
}
