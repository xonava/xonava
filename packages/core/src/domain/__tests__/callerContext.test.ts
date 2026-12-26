import { describe, expect, it, vi } from "vitest"
import { catalog, human, setup, tenant } from "../../machine-identity/__tests__/harness"
import { createMachineIdentity } from "../../machine-identity/service"
import { assertRequestBoundToOperation, createOperationContext } from "../../operation/operationContext"
import { createDurableExecutionAuthority } from "../../security/durableExecutionAuthority"
import { createCallerContext } from "../callerContext"
import { ConfigurationError, ForbiddenError } from "../errors"
import type { Principal } from "../principal"

const now = new Date("2026-09-10T00:00:00.000Z")
const scope = tenant("t1")
const ada = human("ada")

describe("createCallerContext", () => {
  it("says who calls and where, frozen, and names no policy that admitted the call", () => {
    const context = createCallerContext({ scope, principal: ada }, now)
    expect([context, context.identity, context.authority.grant].every(Object.isFrozen)).toBe(true)
    expect(context).toMatchObject({
      identity: { actor: { id: "ada" }, subject: { id: "ada" } }, scope: { kind: "tenant", tenantId: "t1" },
      authority: { grant: {
        source: { kind: "authority", target: { scopeId: context.scopeId } }, target: { scopeId: context.scopeId }, purpose: "xonava.direct-call", reason: "called without a framework route", issuedAt: now.toISOString(),
        policy: { policyKey: "xonava.direct-call", policyVersion: 1, policyDigest: "xonava.direct-call", evaluatedAt: now.toISOString(), authorizationModel: "continuous" }, delegationChain: [], impersonation: { kind: "none" },
      } },
      route: { routeKey: "xonava.direct-call", definitionVersion: 1, operationKey: "xonava.direct-call" },
    })
    expect(context.signal.aborted).toBe(false)
    expect(context.authority.correlationId).toBe(context.correlationId)
    expect(createCallerContext({ scope, principal: ada }).correlationId).not.toBe(context.correlationId)
  })

  it("keeps the operation, correlation id and signal it is given", () => {
    const { signal } = new AbortController()
    const context = createCallerContext({ scope, principal: ada, operationKey: "invoice.void", correlationId: "work-1", signal }, now)
    expect([context.route.operationKey, context.correlationId, context.signal]).toEqual(["invoice.void", "work-1", signal])
    expect(() => assertRequestBoundToOperation({ request: context }, "invoice.void")).not.toThrow()
    expect(() => assertRequestBoundToOperation({ request: context }, "invoice.pay")).toThrow()
    expect(() => assertRequestBoundToOperation({ request: createCallerContext({ scope, principal: ada }) }, "invoice.void")).toThrow()
  })

  it("refuses a field it does not know, a principal that nobody verified and a broken scope", () => {
    expect(() => createCallerContext({ scope, principal: ada, tenantId: "t2", admin: true } as never)).toThrow(new ConfigurationError("Unknown caller field: tenantId, admin. Fix: pass scope and principal, and optionally operationKey, correlationId, signal."))
    expect(() => createCallerContext({ scope } as never)).toThrow()
    expect(() => createCallerContext({ principal: ada } as never)).toThrow()
    expect(() => createCallerContext({ scope: { kind: "tenant", tenantId: "" }, principal: ada })).toThrow()
  })

  it("accepts an API key only as the principal that authenticate() issued", async () => {
    const { identity, issue } = setup()
    const { text } = await issue()
    const { actor: principal } = (await identity.authenticate(text)).identity
    expect(createCallerContext({ scope, principal }).identity.actor.id).toBe(principal.id)
    for (const forged of [{ ...principal }, JSON.parse(JSON.stringify(principal)) as Principal, Object.freeze({ ...principal })]) {
      expect(() => createCallerContext({ scope, principal: forged })).toThrow(ForbiddenError)
    }
  })

  it("is enough for work that is stored and runs later", () => {
    const authority = createDurableExecutionAuthority({ from: { request: createCallerContext({ scope, principal: ada }, now) }, definitionVersion: 1, causation: { kind: "operation", operationId: "setup" }, basis: { kind: "grant" } })
    expect(JSON.stringify(authority)).toContain("ada")
  })
})

describe("a domain built from its store and plain values", () => {
  it("manages service accounts without an application environment, and still asks authorize", async () => {
    const { memory } = setup()
    const authorize = vi.fn(({ request }: { request: { identity: { subject: Principal } } }) => request.identity.subject.id === "ada")
    const identity = createMachineIdentity({ store: memory.store, authorize, scopes: catalog })
    const account = await identity.createAccount(createCallerContext({ scope, principal: ada }), { name: "export", owner: "finance" })
    const issued = await identity.createKey(createCallerContext({ scope, principal: ada }), { accountId: account.id, scopes: ["entity:invoice:read"] })
    expect((await identity.authenticate(issued.secret!.reveal())).account.name).toBe("export")
    expect(memory.audit).toHaveLength(2)
    await expect(identity.createAccount(createCallerContext({ scope, principal: human("eve") }), { name: "x", owner: "y" })).rejects.toThrow()
    await expect(identity.createKey(createCallerContext({ scope: tenant("t2"), principal: ada }), { accountId: account.id, scopes: ["entity:invoice:read"] })).rejects.toThrow()
    expect(memory.audit).toHaveLength(2)
  })

  it("offers no platform capability unless told", () => {
    const operation = createOperationContext({ persistence: setup().memory.store.provider })
    expect(operation.runtimeCapabilities).toEqual({ deferredExecution: false, cache: false })
    expect(Object.isFrozen(operation.runtimeCapabilities)).toBe(true)
  })
})
