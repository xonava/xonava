import type { AbacContext, AbacPolicySource } from "./abacTypes"

/** Internal: which policies apply to a caller, and when. The bundle factory and `createAccessControl` share it. */

function asDate(value: Date | string | null | undefined): Date | undefined {
  if (value == null) return undefined
  return typeof value === "string" ? new Date(value) : value
}

export function isPolicyActive(source: AbacPolicySource, at: Date): boolean {
  const startsAt = asDate(source.startsAt)
  const endsAt = asDate(source.endsAt)
  if (startsAt && at < startsAt) return false
  if (endsAt && at > endsAt) return false
  return true
}

export function validPolicyWindow(source: AbacPolicySource): boolean {
  const startsAt = asDate(source.startsAt)
  const endsAt = asDate(source.endsAt)
  if (startsAt && Number.isNaN(startsAt.getTime())) return false
  if (endsAt && Number.isNaN(endsAt.getTime())) return false
  return !(startsAt && endsAt && startsAt > endsAt)
}

function scopeRequiresRef(scopeType: string): boolean {
  return scopeType === "role" || scopeType === "branch" || scopeType === "department" || scopeType === "user"
}

export function scopeRefMissing(scopeType: string, scopeRefId?: string | null): boolean {
  return scopeRequiresRef(scopeType) && (scopeRefId == null || scopeRefId === "")
}

export type AbacMode = "tenant" | "platform"

const MODE_SCOPES: Readonly<Record<AbacMode, readonly string[]>> = {
  tenant: ["tenant_default", "role", "branch", "department", "user"],
  platform: ["platform_default", "role", "user"],
}

/** Why a policy source can never match any caller in `mode`; undefined when it can. */
export function policyScopeProblem(source: AbacPolicySource, mode: AbacMode): string | undefined {
  if (!MODE_SCOPES[mode].includes(source.scopeType)) return `scope type "${String(source.scopeType)}" is not used in ${mode} mode (use ${MODE_SCOPES[mode].join(", ")})`
  if (scopeRefMissing(source.scopeType, source.scopeRefId)) return `scope type "${source.scopeType}" needs a scopeRefId`
  if (!scopeRequiresRef(source.scopeType) && source.scopeRefId != null) return `scope type "${source.scopeType}" applies to everyone and takes no scopeRefId`
  return undefined
}

export function scopeMatchesContext(source: AbacPolicySource, input: { mode: AbacMode; context: AbacContext }): boolean {
  const { scopeType, scopeRefId } = source
  if (!MODE_SCOPES[input.mode].includes(scopeType)) return false

  // A scope type that requires a ref must always have one; a missing ref is
  // never a match (surface it as POLICY_SCOPE_INVALID in the factory).
  if (scopeRefMissing(scopeType, scopeRefId)) return false

  const expectedRef = scopeType === "role" ? input.context.roleId
    : scopeType === "branch" ? input.context.branchId
      : scopeType === "department" ? input.context.departmentId
        : scopeType === "user" ? input.context.userId
          : undefined
  return scopeRefId == null ? expectedRef == null : scopeRefId === expectedRef
}
