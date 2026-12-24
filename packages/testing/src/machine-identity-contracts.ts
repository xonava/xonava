import { beforeEach, describe, expect, it } from "vitest"
import { encodeExecutionScopeId, freezeRequestContext, type ExecutionIdentity, type ExecutionScope, type Principal, type RequestContext } from "@xonava/core/domain"
import { createMachineIdentity, type MachineIdentity, type MachineIdentityStore } from "@xonava/core/machine-identity"
import { createOperationServices } from "@xonava/core/operation"

export interface MachineIdentityContractHarness {
  /** A store over empty tables. */
  store(): MachineIdentityStore
  /** Empties the accounts, keys, claims and audit tables. */
  reset(): Promise<void>
  /** Every row of every table the module or its audit writes, as stored. */
  dump(): Promise<readonly unknown[]>
}

const instant = () => new Date().toISOString()
const human = (id: string): Principal => ({ id, kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: instant() } })

/** A request context for management calls in contract tests. */
export function machineIdentityRequest(identity: ExecutionIdentity, scope: ExecutionScope, operationKey = "contract.manage"): RequestContext {
  const scopeId = encodeExecutionScopeId(scope)
  const now = instant()
  return freezeRequestContext({
    requestId: "request-1", correlationId: "correlation-1", identity, scope, scopeId,
    authority: {
      identity, correlationId: "correlation-1",
      grant: {
        grantId: "grant-1", source: { kind: "route", routeKey: "r" }, target: { scope, scopeId }, purpose: "contract", reason: "contract", issuedAt: now,
        policy: { policyKey: "p", policyVersion: 1, policyDigest: "sha256:abc", evaluatedAt: now, authorizationModel: "snapshot" },
        delegationChain: [], impersonation: { kind: "none" },
      },
    },
    route: { routeKey: "r", definitionVersion: 1, operationKey },
    signal: new AbortController().signal,
  })
}

/** The behaviour every machine-identity store must give, on in-memory, PostgreSQL, MySQL and D1. */
export function runMachineIdentityContractTests(name: string, harness: MachineIdentityContractHarness): void {
  describe(`${name} machine identity contract`, () => {
    let identity: MachineIdentity
    let ids = 0
    const admin = (tenantId = "t1") => machineIdentityRequest({ actor: human("admin"), subject: human("admin") }, { kind: "tenant", tenantId })
    const create = async (scopes: string[] = ["entity:invoice:read"], name = `svc-${++ids}`) => {
      const account = await identity.createAccount(admin(), { name, owner: "team-a", attributes: { region: "eu" } })
      const issued = await identity.createKey(admin(), { accountId: account.id, scopes })
      return { account, issued, text: issued.secret!.reveal(), keyId: issued.key.keyId }
    }
    const refused = { code: "UNAUTHORIZED", message: "Unauthenticated." }

    beforeEach(async () => {
      await harness.reset()
      identity = createMachineIdentity({
        store: harness.store(),
        environment: { runtimeCapabilities: { deferredExecution: true, cache: false }, services: createOperationServices() },
        authorize: () => true,
        scopes: { operations: [], entities: { invoice: ["read", "delete"] } },
      })
    })

    it("stores and reads an account and a key, and authenticates it", async () => {
      const { account, text, keyId } = await create()
      const caller = await identity.authenticate(text)
      expect(caller).toMatchObject({ keyId, scope: { kind: "tenant", tenantId: "t1" }, account: { id: account.id, attributes: { region: "eu" } }, identity: { actor: { kind: "service", id: account.id } } })
      await expect(identity.listAccounts(admin())).resolves.toMatchObject({ items: [{ id: account.id, name: account.name, status: "active", owner: "team-a" }], nextCursor: null })
      await expect(identity.listKeys(admin(), { accountId: account.id })).resolves.toMatchObject({ items: [{ keyId, scopes: ["entity:invoice:read"], revokedAt: null, expiresAt: null }] })
      await expect(identity.listAccounts(admin("t2"))).resolves.toMatchObject({ items: [] })
      await expect(identity.revokeKey(admin("t2"), { keyId })).rejects.toMatchObject({ code: "NOT_FOUND" })
    })

    it("never stores the secret, in any table, and audits each change with the key as a service actor", async () => {
      const first = await create()
      const rotated = await identity.rotateKey(admin(), { keyId: first.keyId, overlapMs: 60_000 })
      const caller = await identity.authenticate(rotated.secret!.reveal())
      await identity.revokeKey(admin(), { keyId: first.keyId, includeSuccessors: true })
      expect(caller.identity.actor.kind).toBe("service")
      const dump = JSON.stringify(await harness.dump())
      expect(dump).toContain("machineIdentity.key.rotate")
      expect(dump).toContain(first.keyId)
      for (const text of [first.text, rotated.secret!.reveal()]) expect(dump).not.toContain(text.slice(-43))
    })

    it("replays creation without the secret, and keeps names unique under concurrency", async () => {
      const account = await identity.createAccount(admin(), { name: "a", owner: "o" })
      const request = { accountId: account.id, scopes: [], idempotencyKey: "k-1" }
      const [one, two] = await Promise.all([identity.createKey(admin(), request), identity.createKey(admin(), request)])
      expect([one.secretAlreadyShown, two.secretAlreadyShown].sort()).toEqual([false, true])
      expect(one.key.keyId).toBe(two.key.keyId)
      await expect(identity.listKeys(admin(), { accountId: account.id })).resolves.toMatchObject({ items: [{ keyId: one.key.keyId }] })
      const same = await Promise.allSettled([identity.createAccount(admin(), { name: "same", owner: "o" }), identity.createAccount(admin(), { name: "same", owner: "o" })])
      expect(same.filter((result) => result.status === "fulfilled")).toHaveLength(1)
    })

    it("expires, revokes and disables with one uniform answer", async () => {
      const { account, text, keyId } = await create()
      const short = await identity.createKey(admin(), { accountId: account.id, scopes: [], expiresAt: new Date(Date.now() + 1500) })
      await expect(identity.authenticate(short.secret!.reveal())).resolves.toBeDefined()
      await new Promise((resolve) => setTimeout(resolve, 1600))
      await expect(identity.authenticate(short.secret!.reveal())).rejects.toMatchObject(refused)
      await identity.setAccountStatus(admin(), { accountId: account.id, status: "disabled" })
      await expect(identity.authenticate(text)).rejects.toMatchObject(refused)
      await identity.setAccountStatus(admin(), { accountId: account.id, status: "active" })
      await identity.revokeKey(admin(), { keyId })
      await expect(identity.authenticate(text)).rejects.toMatchObject(refused)
    })

    it("lets exactly one of two concurrent rotations win", async () => {
      for (let round = 0; round < 5; round++) {
        const { account, keyId } = await create()
        const results = await Promise.allSettled([identity.rotateKey(admin(), { keyId }), identity.rotateKey(admin(), { keyId })])
        const won = results.filter((result) => result.status === "fulfilled")
        expect(won).toHaveLength(1)
        expect(results.find((result) => result.status === "rejected")).toMatchObject({ reason: { code: "CONFLICT" } })
        await expect(identity.listKeys(admin(), { accountId: account.id })).resolves.toMatchObject({ items: { length: 2 } })
      }
    })

    it("never loses a revocation to a concurrent rotation", async () => {
      for (let round = 0; round < 5; round++) {
        const { account, text, keyId } = await create()
        const [rotation, revocation] = await Promise.allSettled([identity.rotateKey(admin(), { keyId, overlapMs: 60_000 }), identity.revokeKey(admin(), { keyId, includeSuccessors: true })])
        expect(revocation.status).toBe("fulfilled")
        await expect(identity.authenticate(text)).rejects.toMatchObject(refused)
        // Whichever committed first, no successor survives a compromise revocation.
        if (rotation.status === "fulfilled") await expect(identity.authenticate(rotation.value.secret!.reveal())).rejects.toMatchObject(refused)
        const keys = await identity.listKeys(admin(), { accountId: account.id })
        expect(keys.items.every((key) => key.revokedAt !== null)).toBe(true)
      }
    })

    it("prunes revoked keys and their claims", async () => {
      const { account, keyId } = await create()
      await identity.revokeKey(admin(), { keyId })
      await expect(identity.pruneKeys({ olderThanMs: 60_000 })).resolves.toEqual({ deleted: 0 })
      await new Promise((resolve) => setTimeout(resolve, 20))
      await expect(identity.pruneKeys({ olderThanMs: 1 })).resolves.toEqual({ deleted: 1 })
      await expect(identity.listKeys(admin(), { accountId: account.id })).resolves.toMatchObject({ items: [] })
    })
  })
}
