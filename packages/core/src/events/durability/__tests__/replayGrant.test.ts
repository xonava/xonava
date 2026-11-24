import { describe, expect, it } from "vitest"
import { ConfigurationError, ForbiddenError, encodeExecutionScopeId, type DurableAuthorityProvenanceV1, type ExecutionScope, type ExecutionScopeId } from "../../../domain"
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

const requestedBy = { format: "framework.authority-provenance", formatVersion: 1, actor: principal, subject: principal } as unknown as DurableAuthorityProvenanceV1

describe("replay grant", () => {
  it("authorizes one replay: presenting it consumes it, and a failed check does not", () => {
    const grant = issueReplayGrant(planOf(), key)
    // Wrong key and wrong requester are refused without spending the grant.
    expect(() => assertReplayAuthorization({ grant, requestedBy }, { ...key, messageId: "other" })).toThrow("Replay grant is bound to a different inbox record")
    expect(() => assertReplayAuthorization({ grant }, key)).toThrow("Replay grant was issued for a different requester")
    expect(() => assertReplayAuthorization({ grant, requestedBy }, key)).not.toThrow()
    expect(() => assertReplayAuthorization({ grant, requestedBy }, key)).toThrow("Replay grant was already used")
    expect(() => assertReplayGrant(grant, key)).toThrow("Replay grant was already used")
  })

  it("binds the replay to the identity the plan was authorized for", () => {
    const other = { ...principal, id: "someone-else" }
    const service = { ...principal, kind: "service" }
    for (const [actor, subject] of [[other, principal], [principal, other], [service, principal], [undefined, principal], [principal, undefined]] as const) {
      const grant = issueReplayGrant(planOf(), key)
      expect(() => assertReplayAuthorization({ grant, requestedBy: { ...requestedBy, actor, subject } as never }, key)).toThrow(new ForbiddenError("Replay grant was issued for a different requester"))
      // Still unspent: the right requester can use it.
      expect(() => assertReplayAuthorization({ grant, requestedBy }, key)).not.toThrow()
    }
  })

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
      if (candidate !== undefined) expect(() => assertReplayAuthorization({ grant: candidate as never, authorized: true } as never, key)).toThrow(ForbiddenError)
    }
  })

  it("authorization gate: only an issued grant is accepted; anything else fails closed", () => {
    const grant = issueReplayGrant(planOf(), key)
    expect(() => assertReplayAuthorization({ grant, requestedBy }, { ...key, messageId: "o" })).toThrow(ForbiddenError)
    expect(() => assertReplayAuthorization({ grant, requestedBy }, key)).not.toThrow()
    expect(() => assertReplayAuthorization({}, key)).toThrow(ConfigurationError)
    expect(() => assertReplayAuthorization({}, key)).toThrow("Replay requires a grant issued by issueReplayGrant")
    expect(() => assertReplayAuthorization({ requestedBy }, key)).toThrow("Replay requires a grant issued by issueReplayGrant")
  })

  it("refuses a request carrying the removed authorized: true boolean when it has no grant", () => {
    const removed = { authorized: true } as never
    expect(() => assertReplayAuthorization(removed, key)).toThrow(ConfigurationError)
    expect(() => assertReplayAuthorization({ requestedBy, authorized: true } as never, key)).toThrow("Replay requires a grant issued by issueReplayGrant")
    expect(() => assertReplayAuthorization({ grant: undefined, authorized: true } as never, key)).toThrow(ConfigurationError)
  })

  it("refuses forged grants: plain object, spread copy and JSON round trip, even with the boolean", () => {
    const grant = issueReplayGrant(planOf(), key)
    const forged = [{ kind: grant.kind, key, plan: grant.plan }, { ...grant }, JSON.parse(JSON.stringify(grant))]
    for (const candidate of forged) {
      expect(() => assertReplayAuthorization({ grant: candidate as never, requestedBy }, key)).toThrow(ForbiddenError)
      expect(() => assertReplayAuthorization({ grant: candidate as never, requestedBy, authorized: true } as never, key)).toThrow(ForbiddenError)
    }
    // The issued grant itself still works, and is not affected by the forged attempts.
    expect(() => assertReplayAuthorization({ grant, requestedBy }, key)).not.toThrow()
  })

  it("refuses a request whose requester is missing, on either side, and keeps the grant unspent", () => {
    const grant = issueReplayGrant(planOf(), key)
    const missing: unknown[] = [undefined, { format: "framework.authority-provenance", formatVersion: 1 }, { actor: undefined, subject: undefined }]
    for (const requestedByCandidate of missing) {
      expect(() => assertReplayAuthorization({ grant, requestedBy: requestedByCandidate as never }, key)).toThrow(new ForbiddenError("Replay grant was issued for a different requester"))
    }
    expect(() => assertReplayAuthorization({ grant, requestedBy }, key)).not.toThrow()
  })

  it("compares principal id and kind together: a matching id with another kind, or a matching kind with another id, is refused", () => {
    const sameIdOtherKind = { ...principal, kind: "service" } as const
    const otherIdSameKind = { ...principal, id: "someone-else" } as const
    for (const [actor, subject] of [[sameIdOtherKind, principal], [principal, sameIdOtherKind], [otherIdSameKind, principal], [principal, otherIdSameKind]] as const) {
      const grant = issueReplayGrant(planOf(), key)
      expect(() => assertReplayAuthorization({ grant, requestedBy: { ...requestedBy, actor, subject } as never }, key)).toThrow(new ForbiddenError("Replay grant was issued for a different requester"))
      expect(() => assertReplayAuthorization({ grant, requestedBy }, key)).not.toThrow()
    }
  })

  it("refuses a request whose actor or subject is absent while the plan's is present, and does not throw a TypeError", () => {
    const grant = issueReplayGrant(planOf(), key)
    const noSubject = { ...requestedBy, subject: undefined } as never
    const noActor = { ...requestedBy, actor: undefined } as never
    expect(() => assertReplayAuthorization({ grant, requestedBy: noSubject }, key)).toThrow(ForbiddenError)
    expect(() => assertReplayAuthorization({ grant, requestedBy: noActor }, key)).toThrow(ForbiddenError)
    expect(() => assertReplayAuthorization({ grant, requestedBy }, key)).not.toThrow()
  })

  it("issuing a grant needs a plan whose identity is present; a copy without it is not an authorized plan", () => {
    const plan = planOf()
    expect(() => issueReplayGrant({ ...plan, identity: undefined } as never, key)).toThrow("authorized execution plan")
    expect(() => issueReplayGrant({ ...plan, identity: { actor: principal } } as never, key)).toThrow("authorized execution plan")
  })

  it("accepts an issued grant for its own key and requester", () => {
    const grant = issueReplayGrant(planOf(), key)
    expect(() => assertReplayAuthorization({ grant, requestedBy }, key)).not.toThrow()
  })
})
