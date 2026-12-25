import { describe, expect, it } from "vitest"
import { isPolicyActive, policyScopeProblem, scopeMatchesContext, validPolicyWindow } from "../abacPolicyScope"
import type { AbacPolicySource, AbacScopeType } from "../abacTypes"

const source = (scopeType: AbacScopeType, scopeRefId?: string | null, window: Partial<AbacPolicySource> = {}): AbacPolicySource => ({ policyId: "p", scopeType, ...(scopeRefId !== undefined ? { scopeRefId } : {}), ...window })
const early = "2026-01-01T00:00:00Z"
const late = "2026-02-01T00:00:00Z"

describe("policy windows", () => {
  it("are valid when open on a side, or when they do not end before they start", () => {
    for (const window of [{}, { startsAt: late }, { endsAt: early }, { startsAt: early, endsAt: late }, { startsAt: early, endsAt: early }]) expect(validPolicyWindow(source("role", "r", window)), JSON.stringify(window)).toBe(true)
    for (const window of [{ startsAt: late, endsAt: early }, { startsAt: "soon" }, { endsAt: "later" }, { startsAt: early, endsAt: new Date(Number.NaN) }]) expect(validPolicyWindow(source("role", "r", window)), JSON.stringify(window)).toBe(false)
  })

  it("include both of their ends", () => {
    const window = source("role", "r", { startsAt: early, endsAt: new Date(late) })
    expect(["2025-12-31T23:59:59.999Z", early, late, "2026-02-01T00:00:00.001Z"].map((at) => isPolicyActive(window, new Date(at)))).toEqual([false, true, true, false])
  })
})

describe("policy scopes", () => {
  const context = { userId: "u", roleId: "r", branchId: "b", departmentId: "d" }

  it("match the subject's own value in the modes that know the scope", () => {
    const cases: Array<[AbacScopeType, string | undefined, boolean, boolean]> = [
      ["tenant_default", undefined, true, false], ["platform_default", undefined, false, true],
      ["role", "r", true, true], ["user", "u", true, true], ["branch", "b", true, false], ["department", "d", true, false],
      ["role", "x", false, false], ["user", "x", false, false], ["branch", "x", false, false], ["department", "x", false, false],
      ["tenant_default", "t", false, false], ["platform_default", "p", false, false],
    ]
    for (const [type, ref, tenant, platform] of cases) {
      expect(scopeMatchesContext(source(type, ref), { mode: "tenant", context }), `${type} ${ref} tenant`).toBe(tenant)
      expect(scopeMatchesContext(source(type, ref), { mode: "platform", context }), `${type} ${ref} platform`).toBe(platform)
    }
  })

  it("never match on a missing reference, even when the subject has none either", () => {
    for (const type of ["role", "branch", "department", "user"] as const) for (const ref of [undefined, null, ""]) {
      expect(scopeMatchesContext(source(type, ref), { mode: "tenant", context: {} })).toBe(false)
      expect(scopeMatchesContext(source(type, ref), { mode: "tenant", context: { roleId: "", branchId: "", departmentId: "", userId: "" } })).toBe(false)
      expect(policyScopeProblem(source(type, ref), "tenant")).toBe(`scope type "${type}" needs a scopeRefId`)
    }
  })

  it("say which scope types a mode uses", () => {
    expect(policyScopeProblem(source("platform_default"), "tenant")).toBe('scope type "platform_default" is not used in tenant mode (use tenant_default, role, branch, department, user)')
    expect(policyScopeProblem(source("branch", "b"), "platform")).toBe('scope type "branch" is not used in platform mode (use platform_default, role, user)')
    for (const type of ["role", "user"] as const) for (const mode of ["tenant", "platform"] as const) expect(policyScopeProblem(source(type, "x"), mode)).toBeUndefined()
    expect(policyScopeProblem(source("tenant_default", null), "tenant")).toBeUndefined()
  })
})
