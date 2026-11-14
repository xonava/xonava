import { describe, expect, it } from "vitest"
import { ConfigurationError, ForbiddenError, encodeExecutionScopeId, type ExecutionScope, type ExecutionScopeId } from "../../../domain"
import { createAuthorizedExecutionPlan, type AuthorizedExecutionPlan } from "../../../security/authorizedExecutionPlan"
import { assertReplayAuthorization, assertReplayGrant, issueReplayGrant } from "../replayGrant"
import type { InboxKey } from "../inbox"

const principal = { id: "op", kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: "2026-09-17T00:00:00Z" } } as const
const scopeA: ExecutionScope = { kind: "application", applicationKey: "app" }
const planOf = (operationKind: "read" | "mutation" = "mutation", scope: ExecutionScope = scopeA): AuthorizedExecutionPlan => createAuthorizedExecutionPlan({
  identity: { actor: principal, subject: principal }, scope, action: "replay", operationKind,
  readableFields: new Set(), writableFields: new Set(), obligations: [], dynamicFacts: [], policy: { key: "p", version: 1, digest: "d" },
})
const key: InboxKey = { consumerKey: "c", messageId: "m", scopeId: encodeExecutionScopeId(scopeA) }

describe("replay grant", () => {
  it("issues a frozen grant bound to a copy of the key and the plan", () => {
    const mutable = { ...key }
    const plan = planOf()
    const grant = issueReplayGrant(plan, mutable)
    expect(Object.isFrozen(grant)).toBe(true)
    expect(Object.isFrozen(grant.key)).toBe(true)
    expect(grant).toMatchObject({ kind: "framework.replay-grant", key })
    expect(grant.plan).toBe(plan)
    expect(grant.key).not.toBe(mutable)
    expect(() => assertReplayGrant(grant, key)).not.toThrow()
    expect(() => assertReplayGrant(grant, { ...key })).not.toThrow()
  })

  it("rejects a grant presented for another key, one field at a time", () => {
    const grant = issueReplayGrant(planOf(), key)
    for (const other of [{ ...key, consumerKey: "x" }, { ...key, messageId: "x" }, { ...key, scopeId: "x" as ExecutionScopeId }]) {
      expect(() => assertReplayGrant(grant, other)).toThrow("Replay grant is bound to a different inbox record")
    }
  })

  it("refuses to issue a grant for a key in another scope than the plan's", () => {
    const tenantB: ExecutionScope = { kind: "application", applicationKey: "other" }
    expect(() => issueReplayGrant(planOf("mutation", tenantB), key)).toThrow(ForbiddenError)
    expect(() => issueReplayGrant(planOf(), { ...key, scopeId: encodeExecutionScopeId(tenantB) })).toThrow("scope does not match")
    expect(() => issueReplayGrant(planOf("mutation", tenantB), { ...key, scopeId: encodeExecutionScopeId(tenantB) })).not.toThrow()
  })

  it("refuses to issue without a genuine mutation plan or a valid key", () => {
    expect(() => issueReplayGrant({ ...planOf() }, key)).toThrow("authorized execution plan")
    expect(() => issueReplayGrant(null as never, key)).toThrow(ConfigurationError)
    expect(() => issueReplayGrant(planOf("read"), key)).toThrow("mutation authorization plan")
    expect(() => issueReplayGrant(planOf(), null as never)).toThrow("inbox key")
    for (const field of ["consumerKey", "messageId", "scopeId"] as const) {
      expect(() => issueReplayGrant(planOf(), { ...key, [field]: 1 } as never)).toThrow("inbox key")
    }
  })

  it("rejects every forged shape; only the issued object verifies", () => {
    const grant = issueReplayGrant(planOf(), key)
    const forged: unknown[] = [
      { kind: "framework.replay-grant", key, plan: grant.plan },
      Object.freeze({ kind: "framework.replay-grant", key, plan: grant.plan }),
      { ...grant },
      Object.freeze({ ...grant }),
      JSON.parse(JSON.stringify(grant)),
      Object.create(grant),
      Object.freeze(Object.create(grant)),
      Object.assign(Object.create(null), grant),
      null, undefined, "grant", 1, true,
    ]
    for (const candidate of forged) {
      expect(() => assertReplayGrant(candidate, key)).toThrow("Replay requires a grant issued by issueReplayGrant")
      if (candidate !== undefined) expect(() => assertReplayAuthorization({ grant: candidate as never, authorized: true }, key)).toThrow(ForbiddenError)
    }
  })

  it("authorization gate: grant verified, deprecated boolean accepted, neither fails closed", () => {
    const grant = issueReplayGrant(planOf(), key)
    expect(() => assertReplayAuthorization({ grant }, key)).not.toThrow()
    expect(() => assertReplayAuthorization({ grant }, { ...key, messageId: "o" })).toThrow(ForbiddenError)
    expect(() => assertReplayAuthorization({ authorized: true }, key)).not.toThrow()
    expect(() => assertReplayAuthorization({}, key)).toThrow("Replay requires authorization")
    expect(() => assertReplayAuthorization({ authorized: false as never }, key)).toThrow("Replay requires authorization")
  })
})
