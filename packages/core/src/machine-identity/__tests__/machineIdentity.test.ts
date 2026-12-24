import { inspect } from "node:util"
import { describe, expect, it, vi } from "vitest"
import { assertIssuedApiKeyIdentity } from "../../domain/issuedApiKeyPrincipal"
import { principalRestriction } from "../../domain/principalRestriction"
import { assertPrincipal, type Principal } from "../../domain/principal"
import { createOperationInvoker } from "../../operation/operationInvoker"
import { runOperation } from "../../operation/operationPipeline"
import type { OperationDefinition } from "../../operation/operationDefinition"
import { createOperationServices } from "../../operation/operationServices"
import { createDurableExecutionAuthority, decodeDurableExecutionAuthority, encodeDurableExecutionAuthority, resolveRunAuthority, requiresExecutionAuthorityRevalidation, revalidateStoredExecutionAuthority } from "../../security/durableExecutionAuthority"
import { ApiKeySecret, hashesEqual, hashSecret, parseKey } from "../credential"
import { createMachineIdentity } from "../service"
import { expandScopes, validateScopes } from "../scopes"
import { catalog, clockAt, requestFor, setup, tenant, human } from "./harness"

const unauthenticated = { code: "UNAUTHORIZED", message: "Unauthenticated." }

describe("API key format", () => {
  it("is prefix, public key id and 32 secret bytes, stored only as a hash and last four", async () => {
    const t = setup()
    const { text, keyId, issued } = await t.issue()
    expect(text).toMatch(/^sk_[0-9a-f]{24}_[A-Za-z0-9_-]{43}$/)
    const secret = text.slice("sk_".length + 25)
    const [row] = t.memory.rows("xonavaApiKey")
    expect(row).toMatchObject({ id: keyId, secretHash: hashSecret(secret, undefined), lastFour: secret.slice(-4), createdBy: "admin", revokedAt: null, lastUsedAt: null })
    expect(issued.key.lastFour).toBe(secret.slice(-4))
    expect(issued.secretAlreadyShown).toBe(false)
  })

  it("never prints, serialises or inspects the secret", async () => {
    const t = setup()
    const { issued, text } = await t.issue()
    const secret = issued.secret!
    for (const shown of [String(secret), `${secret.toString()}`, JSON.stringify(issued), inspect(issued, { depth: 5 }), JSON.stringify({ ...secret })]) expect(shown).not.toContain(text.slice(-43))
    expect(JSON.stringify(secret)).toBe('"[REDACTED]"')
    expect(inspect(secret)).toBe("[REDACTED]")
    expect(new ApiKeySecret("abc").reveal()).toBe("abc")
  })

  it("leaves no trace of the secret in stored rows, audit records or errors", async () => {
    const t = setup()
    const { text, account } = await t.issue()
    const rotated = await t.identity.rotateKey(t.admin(), { keyId: t.memory.rows("xonavaApiKey")[0]!.id as string, idempotencyKey: "rot-1" })
    const replayed = await t.identity.createKey(t.admin(), { accountId: account.id, scopes: [], idempotencyKey: "c-1" })
    const secrets = [text.slice(-43), rotated.secret!.reveal().slice(-43), replayed.secret!.reveal().slice(-43)]
    const failure = await t.identity.authenticate(`${text.slice(0, -1)}${text.endsWith("A") ? "B" : "A"}`).catch((error: unknown) => error)
    const stored = JSON.stringify([t.memory.rows("xonavaApiKey"), t.memory.rows("xonavaServiceAccount"), t.memory.rows("xonavaMachineClaim"), t.memory.audit, failure, String(failure), (failure as Error).stack])
    expect(t.memory.audit.length).toBeGreaterThan(2)
    for (const secret of secrets) expect(stored).not.toContain(secret)
  })

  it("rejects malformed and oversized input without a database lookup", async () => {
    const t = setup()
    const { text } = await t.issue()
    const before = t.memory.lookups()
    for (const bad of [undefined, null, 7, {}, "", "sk_", text.slice(1), `${text}x`, text.slice(0, -1), `pk${text.slice(2)}`, text.replace("sk_", "sk-"), "a".repeat(text.length), "x".repeat(1_000_000), ` ${text}`, new ApiKeySecret(text), `sk_${"G".repeat(24)}_${"A".repeat(43)}`, `sk_${"a".repeat(24)}_${"!".repeat(43)}`]) {
      await expect(t.identity.authenticate(bad)).rejects.toMatchObject(unauthenticated)
    }
    expect(t.memory.lookups()).toBe(before)
    expect(parseKey("sk", text)).toMatchObject({ keyId: text.slice(3, 27) })
  })

  it("answers unknown, wrong, expired, revoked and disabled the same way", async () => {
    const t = setup()
    const { text, keyId, account } = await t.issue()
    const unknown = `sk_${"0".repeat(24)}_${text.slice(-43)}`
    const wrong = `sk_${keyId}_${"A".repeat(43)}`
    await expect(t.identity.authenticate(unknown)).rejects.toMatchObject(unauthenticated)
    await expect(t.identity.authenticate(wrong)).rejects.toMatchObject(unauthenticated)
    await t.identity.setAccountStatus(t.admin(), { accountId: account.id, status: "disabled" })
    await expect(t.identity.authenticate(text)).rejects.toMatchObject(unauthenticated)
    await t.identity.setAccountStatus(t.admin(), { accountId: account.id, status: "active" })
    await expect(t.identity.authenticate(text)).resolves.toMatchObject({ keyId })
    await t.identity.revokeKey(t.admin(), { keyId })
    await expect(t.identity.authenticate(text)).rejects.toMatchObject(unauthenticated)
  })

  it("refuses a key row whose account belongs to another scope", async () => {
    const t = setup()
    const { text, account } = await t.issue()
    t.memory.patch("xonavaServiceAccount", account.id, { scopeId: "other" })
    await expect(t.identity.authenticate(text)).rejects.toMatchObject(unauthenticated)
  })

  it("expires a key exactly at expiresAt", async () => {
    const t = setup()
    const account = await t.identity.createAccount(t.admin(), { name: "a", owner: "o" })
    const issued = await t.identity.createKey(t.admin(), { accountId: account.id, scopes: [], expiresAt: new Date(t.clock.now().getTime() + 1000) })
    t.clock.advance(999)
    await expect(t.identity.authenticate(issued.secret!.reveal())).resolves.toBeDefined()
    t.clock.advance(1)
    await expect(t.identity.authenticate(issued.secret!.reveal())).rejects.toMatchObject(unauthenticated)
  })

  it("applies a pepper from the secrets contract and refuses a short one", async () => {
    let value: string | Uint8Array = "p".repeat(32)
    const dispose = vi.fn()
    const pepper = { secrets: { resolve: async () => ({ value, dispose }) }, reference: { provider: "env", key: "PEPPER" } as never }
    const t = setup({ pepper })
    const { text } = await t.issue()
    expect(t.memory.rows("xonavaApiKey")[0]!.secretHash).toBe(hashSecret(text.slice(-43), new TextEncoder().encode("p".repeat(32))))
    await expect(t.identity.authenticate(text)).resolves.toBeDefined()
    expect(dispose).toHaveBeenCalled()
    value = new TextEncoder().encode("q".repeat(32))
    await expect(t.identity.authenticate(text)).rejects.toMatchObject(unauthenticated)
    value = "short"
    await expect(t.identity.authenticate(text)).rejects.toMatchObject({ code: "CONFIGURATION_ERROR" })
  })

  it("compares hashes without short cuts", () => {
    expect(hashesEqual("abc", "abc")).toBe(true)
    for (const other of ["abd", "xbc", "ab", "abcd", ""]) expect(hashesEqual("abc", other)).toBe(false)
  })
})

describe("scopes", () => {
  it("expands only what the catalog registers", () => {
    expect(expandScopes(catalog, ["entity:invoice:read", "entity:invoice:approve", "operation:invoice.void", "operation:nope", "entity:nope:read", "junk"]))
      .toEqual({ operations: ["invoice.approve", "invoice.detail", "invoice.list", "invoice.void"], actions: ["invoice:approve", "invoice:read"] })
    expect(expandScopes(catalog, [])).toEqual({ operations: [], actions: [] })
  })

  it("refuses unknown or malformed scopes at creation", () => {
    for (const scope of ["operation:nope", "entity:invoice:nope", "entity:toString:read", "entity:invoice", "invoice.read", "entity:invoice:read:x"]) {
      expect(() => validateScopes(catalog, [scope])).toThrow(/Unknown scope/)
    }
    expect(() => validateScopes(catalog, "entity:invoice:read")).toThrow(/array/)
    expect(() => validateScopes(catalog, [1])).toThrow(/array/)
    expect(validateScopes(catalog, ["entity:order:read", "entity:order:read"])).toEqual(["entity:order:read"])
    const many = { operations: Array.from({ length: 129 }, (_, index) => `op.${index}`), entities: {} }
    expect(() => validateScopes(many, many.operations.map((key) => `operation:${key}`))).toThrow(/at most 128/)
  })

  it("asks an explicit authorization action for every grant", async () => {
    const t = setup()
    const account = await t.identity.createAccount(t.admin(), { name: "a", owner: "o" })
    t.denied.add("scope.grant")
    await expect(t.identity.createKey(t.admin(), { accountId: account.id, scopes: ["entity:invoice:read"] })).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(t.requests.at(-1)).toMatchObject({ action: "scope.grant", scopes: ["entity:invoice:read"] })
    expect(t.memory.rows("xonavaApiKey")).toHaveLength(0)
  })

  it("lets a key issue no scope it does not hold", async () => {
    const t = setup()
    const { account, text } = await t.issue(["operation:xonava.machine-identity.key.create", "entity:invoice:read"])
    const caller = await t.identity.authenticate(text)
    const asKey = requestFor(caller.identity, caller.scope, "xonava.machine-identity.key.create", t.clock)
    await expect(t.identity.createKey(asKey, { accountId: account.id, scopes: ["entity:invoice:delete"] })).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(t.identity.createKey(asKey, { accountId: account.id, scopes: ["operation:invoice.void"] })).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(t.identity.createKey(asKey, { accountId: account.id, scopes: ["entity:invoice:read"] })).resolves.toMatchObject({ secretAlreadyShown: false })
    // And a key without the operation scope cannot manage keys at all.
    await expect(t.identity.listKeys(asKey, { accountId: account.id })).rejects.toMatchObject({ code: "CAPABILITY_REQUIRED" })
  })
})

describe("management", () => {
  it("requires the application to admit each action", async () => {
    const t = setup()
    const { account, keyId } = await t.issue()
    const calls: [string, () => Promise<unknown>][] = [
      ["account.create", () => t.identity.createAccount(t.admin(), { name: "z", owner: "o" })],
      ["account.disable", () => t.identity.setAccountStatus(t.admin(), { accountId: account.id, status: "disabled" })],
      ["account.enable", () => t.identity.setAccountStatus(t.admin(), { accountId: account.id, status: "active" })],
      ["account.list", () => t.identity.listAccounts(t.admin())],
      ["key.create", () => t.identity.createKey(t.admin(), { accountId: account.id, scopes: [] })],
      ["key.rotate", () => t.identity.rotateKey(t.admin(), { keyId })],
      ["key.revoke", () => t.identity.revokeKey(t.admin(), { keyId })],
      ["key.list", () => t.identity.listKeys(t.admin(), { accountId: account.id })],
    ]
    for (const [action, call] of calls) {
      t.denied.add(action)
      await expect(call()).rejects.toMatchObject({ code: "FORBIDDEN" })
      t.denied.delete(action)
    }
    expect(t.memory.rows("xonavaServiceAccount")).toHaveLength(1)
    expect(t.memory.rows("xonavaApiKey")[0]).toMatchObject({ revokedAt: null, successorKeyId: null })
  })

  it("treats another tenant's account and key as absent", async () => {
    const t = setup()
    const { account, keyId } = await t.issue()
    const other = t.admin(tenant("t2"))
    const absent = { code: "NOT_FOUND" }
    await expect(t.identity.createKey(other, { accountId: account.id, scopes: [] })).rejects.toMatchObject(absent)
    await expect(t.identity.setAccountStatus(other, { accountId: account.id, status: "disabled" })).rejects.toMatchObject(absent)
    await expect(t.identity.listKeys(other, { accountId: account.id })).rejects.toMatchObject(absent)
    await expect(t.identity.rotateKey(other, { keyId })).rejects.toMatchObject(absent)
    await expect(t.identity.revokeKey(other, { keyId })).rejects.toMatchObject(absent)
    await expect(t.identity.listAccounts(other)).resolves.toEqual({ items: [], nextCursor: null })
    await expect(t.identity.createAccount(t.admin({ kind: "system", systemKey: "sys" }), { name: "s", owner: "o" })).rejects.toThrow()
  })

  it("replays a create without the secret and refuses a reused key for another request", async () => {
    const t = setup()
    const account = await t.identity.createAccount(t.admin(), { name: "a", owner: "o", idempotencyKey: "acc-1", attributes: { team: "x" } })
    await expect(t.identity.createAccount(t.admin(), { name: "a", owner: "o", idempotencyKey: "acc-1", attributes: { team: "x" } })).resolves.toEqual(account)
    await expect(t.identity.createAccount(t.admin(), { name: "b", owner: "o", idempotencyKey: "acc-1" })).rejects.toMatchObject({ code: "CONFLICT" })
    await expect(t.identity.createAccount(t.admin(), { name: "a", owner: "o" })).rejects.toThrow(/already exists/)
    const first = await t.identity.createKey(t.admin(), { accountId: account.id, scopes: [], idempotencyKey: "k-1" })
    const again = await t.identity.createKey(t.admin(), { accountId: account.id, scopes: [], idempotencyKey: "k-1" })
    expect(again).toEqual({ key: first.key, secret: null, secretAlreadyShown: true })
    await expect(t.identity.createKey(t.admin(), { accountId: account.id, scopes: ["entity:invoice:read"], idempotencyKey: "k-1" })).rejects.toMatchObject({ code: "CONFLICT" })
    expect(t.memory.rows("xonavaApiKey")).toHaveLength(1)
  })

  it("validates names, attributes, expiry, page limits and overlap", async () => {
    const t = setup({ maxKeyTtlMs: 10_000 })
    const account = await t.identity.createAccount(t.admin(), { name: "a", owner: "o" })
    for (const bad of [{ name: "", owner: "o" }, { name: "n", owner: " " }, { name: "n".repeat(201), owner: "o" }, { name: "n", owner: "o", attributes: [] as never }, { name: "n", owner: "o", attributes: { big: "x".repeat(9000) } }]) {
      await expect(t.identity.createAccount(t.admin(), bad)).rejects.toThrow()
    }
    const key = await t.identity.createKey(t.admin(), { accountId: account.id, scopes: [] })
    expect(key.key.expiresAt).toEqual(new Date(t.clock.now().getTime() + 10_000))
    await expect(t.identity.createKey(t.admin(), { accountId: account.id, scopes: [], expiresAt: t.clock.now() })).rejects.toThrow(/future/)
    await expect(t.identity.createKey(t.admin(), { accountId: account.id, scopes: [], expiresAt: new Date(t.clock.now().getTime() + 10_001) })).rejects.toThrow(/at most/)
    await expect(t.identity.listAccounts(t.admin(), { limit: 101 })).rejects.toThrow()
    await expect(t.identity.listAccounts(t.admin(), { limit: 0 })).rejects.toThrow()
    await expect(t.identity.rotateKey(t.admin(), { keyId: key.key.keyId, overlapMs: 86_400_001 })).rejects.toThrow()
    await expect(t.identity.setAccountStatus(t.admin(), { accountId: account.id, status: "gone" as never })).rejects.toThrow()
  })

  it("pages accounts and keys by id", async () => {
    const t = setup()
    const { account } = await t.issue()
    await t.identity.createKey(t.admin(), { accountId: account.id, scopes: [] })
    await t.identity.createAccount(t.admin(), { name: "second", owner: "o" })
    for (const page of [(cursor?: string) => t.identity.listKeys(t.admin(), { accountId: account.id, limit: 1, ...(cursor ? { cursor } : {}) }), (cursor?: string) => t.identity.listAccounts(t.admin(), { limit: 1, ...(cursor ? { cursor } : {}) })]) {
      const first = await page()
      const second = await page(first.nextCursor!)
      expect(first.items).toHaveLength(1)
      expect(second.nextCursor).toBeNull()
      expect(second.items[0]).not.toEqual(first.items[0])
    }
  })

  it("rotates with an overlap after which the old key expires", async () => {
    const t = setup()
    const { text, keyId } = await t.issue()
    const rotated = await t.identity.rotateKey(t.admin(), { keyId, overlapMs: 5000, idempotencyKey: "r" })
    await expect(t.identity.rotateKey(t.admin(), { keyId, overlapMs: 5000, idempotencyKey: "r" })).resolves.toMatchObject({ secret: null, secretAlreadyShown: true, key: { keyId: rotated.key.keyId } })
    await expect(t.identity.rotateKey(t.admin(), { keyId })).rejects.toMatchObject({ code: "CONFLICT" })
    await expect(t.identity.authenticate(rotated.secret!.reveal())).resolves.toBeDefined()
    t.clock.advance(4999)
    await expect(t.identity.authenticate(text)).resolves.toBeDefined()
    t.clock.advance(1)
    await expect(t.identity.authenticate(text)).rejects.toMatchObject(unauthenticated)
    await expect(t.identity.rotateKey(t.admin(), { keyId })).rejects.toMatchObject({ code: "CONFLICT" })
    const expired = await t.identity.createKey(t.admin(), { accountId: rotated.key.accountId, scopes: [], expiresAt: new Date(t.clock.now().getTime() + 1) })
    t.clock.advance(1)
    await expect(t.identity.rotateKey(t.admin(), { keyId: expired.key.keyId })).rejects.toThrow(/cannot be rotated/)
  })

  it("never extends the old key, and keeps the lifetime for the successor", async () => {
    const t = setup()
    const account = await t.identity.createAccount(t.admin(), { name: "a", owner: "o" })
    const start = t.clock.now().getTime()
    const issued = await t.identity.createKey(t.admin(), { accountId: account.id, scopes: [], expiresAt: new Date(start + 1000) })
    const rotated = await t.identity.rotateKey(t.admin(), { keyId: issued.key.keyId, overlapMs: 60_000 })
    expect(t.memory.rows("xonavaApiKey").find((row) => row.id === issued.key.keyId)!.expiresAt).toEqual(new Date(start + 1000))
    expect(rotated.key.expiresAt).toEqual(new Date(start + 1000))
    await t.identity.setAccountStatus(t.admin(), { accountId: account.id, status: "disabled" })
    await expect(t.identity.rotateKey(t.admin(), { keyId: rotated.key.keyId })).rejects.toThrow(/disabled/)
    await expect(t.identity.createKey(t.admin(), { accountId: account.id, scopes: [] })).rejects.toThrow(/disabled/)
  })

  it("revokes at once, and successors too when asked", async () => {
    const t = setup()
    const { keyId, text } = await t.issue()
    const second = await t.identity.rotateKey(t.admin(), { keyId, overlapMs: 1000 })
    const third = await t.identity.rotateKey(t.admin(), { keyId: second.key.keyId, overlapMs: 1000 })
    await expect(t.identity.revokeKey(t.admin(), { keyId })).resolves.toHaveLength(1)
    await expect(t.identity.authenticate(text)).rejects.toMatchObject(unauthenticated)
    await expect(t.identity.authenticate(third.secret!.reveal())).resolves.toBeDefined()
    const all = await t.identity.revokeKey(t.admin(), { keyId, includeSuccessors: true })
    expect(all.map((key) => key.keyId)).toEqual([keyId, second.key.keyId, third.key.keyId])
    expect(all.every((key) => key.revokedAt !== null && key.revokedBy === "admin")).toBe(true)
    await expect(t.identity.authenticate(third.secret!.reveal())).rejects.toMatchObject(unauthenticated)
    await expect(t.identity.rotateKey(t.admin(), { keyId: third.key.keyId })).rejects.toThrow(/cannot be rotated/)
  })

  it("writes lastUsedAt at most once per interval and never fails a request over it", async () => {
    const work: Promise<unknown>[] = []
    const t = setup({ waitUntil: (promise) => { work.push(promise) } })
    const { text } = await t.issue()
    const lastUsed = () => t.memory.rows("xonavaApiKey")[0]!.lastUsedAt
    const first = t.clock.now()
    await t.identity.authenticate(text)
    await Promise.all(work)
    expect(lastUsed()).toEqual(first)
    t.clock.advance(59_999)
    await t.identity.authenticate(text)
    expect(work).toHaveLength(1)
    t.clock.advance(1)
    t.memory.failWith(new Error("database down"))
    await expect(t.identity.authenticate(text)).resolves.toBeDefined()
    await expect(Promise.all(work)).resolves.toBeDefined()
    expect(lastUsed()).toEqual(first)
  })

  it("prunes long-expired and revoked keys with their claims", async () => {
    const t = setup()
    const { keyId, account } = await t.issue()
    const live = await t.identity.createKey(t.admin(), { accountId: account.id, scopes: [] })
    await t.identity.revokeKey(t.admin(), { keyId })
    await expect(t.identity.pruneKeys({ olderThanMs: 1 })).resolves.toEqual({ deleted: 0 })
    t.clock.advance(1)
    await expect(t.identity.pruneKeys({ olderThanMs: 1 })).resolves.toEqual({ deleted: 1 })
    expect(t.memory.rows("xonavaApiKey").map((row) => row.id)).toEqual([live.key.keyId])
    expect(t.memory.rows("xonavaMachineClaim").some((row) => row.targetId === keyId)).toBe(false)
    await expect(t.identity.pruneKeys({ olderThanMs: -1 })).rejects.toThrow()
  })

  it("refuses a configuration with no authorizer, a bad prefix or an unbounded overlap", () => {
    const t = setup()
    const base = { store: t.memory.store, environment: {} as never, authorize: () => true, scopes: catalog }
    for (const bad of [{ prefix: "S_" }, { prefix: "a" }, { maxRotationOverlapMs: 31 * 86_400_000 }, { maxRotationOverlapMs: -1 }, { lastUsedIntervalMs: -1 }, { authorize: undefined as never }, { scopes: {} as never }]) {
      expect(() => createMachineIdentity({ ...base, environment: { services: { clock: clockAt() } } as never, ...bad })).toThrow()
    }
  })
})

describe("enforcement", () => {
  const environment = (request: ReturnType<typeof requestFor>) => ({
    persistence: { dialect: "memory", capabilities: { atomicBatch: true, semanticAtomicBatch: true }, executeAtomicBatch: () => { throw new Error("unused") }, executeSemanticAtomicBatch: () => { throw new Error("unused") }, repository: () => { throw new Error("unused") } } as never,
    runtimeCapabilities: { deferredExecution: true, cache: false }, request, services: createOperationServices(), requireMutationPlan: true, strictEffectTyping: true,
  })
  const read = (key: string, execute: OperationDefinition<object, unknown>["execute" & keyof OperationDefinition<object, unknown>] = (() => "ran") as never): OperationDefinition<object, unknown> =>
    ({ key, kind: "read", exposure: "internal", authorization: { authorize: async () => ({ allowed: true }) }, execute } as OperationDefinition<object, unknown>)

  async function caller(scopes: string[]) {
    const t = setup()
    const { text, keyId } = await t.issue(scopes)
    const key = await t.identity.authenticate(text)
    return { t, keyId, key, request: requestFor(key.identity, key.scope, "invoice.list", t.clock) }
  }

  it("runs only listed operations, nested and composed ones too", async () => {
    const { request } = await caller(["entity:invoice:read"])
    await expect(runOperation({ operation: environment(request), definition: read("invoice.list"), input: {} })).resolves.toBe("ran")
    await expect(createOperationInvoker(environment(request)).invoke(read("invoice.void"), {})).rejects.toMatchObject({ code: "CAPABILITY_REQUIRED" })
    const nested = read("invoice.list", (async ({ operation }: { operation: { invoke: (definition: unknown, input: unknown) => Promise<unknown> } }) => operation.invoke(read("order.list"), {})) as never)
    await expect(runOperation({ operation: environment(request), definition: nested, input: {} })).rejects.toMatchObject({ code: "CAPABILITY_REQUIRED" })
    await expect(createOperationInvoker(environment(request)).invoke(read("order.list"), {})).rejects.toMatchObject({ code: "CAPABILITY_REQUIRED" })
  })

  it("refuses an unlisted atomic batch operation before it builds commands", async () => {
    const { request } = await caller(["entity:invoice:read"])
    const build = vi.fn()
    const definition = { key: "order.settle", kind: "mutation", atomicity: { kind: "atomic-batch" }, commands: "semantic", idempotency: { mode: "forbidden" }, authorization: { authorize: async () => ({ allowed: true }) }, prepare: build } as never
await expect(createOperationInvoker(environment(request)).invoke(definition, {})).rejects.toMatchObject({ code: "CAPABILITY_REQUIRED" })
    expect(build).not.toHaveBeenCalled()
    expect(build).not.toHaveBeenCalled()
  })

  it("grants nothing with no scopes, even to an operation without an authorizer", async () => {
    const { request } = await caller([])
    const bare = { key: "invoice.list", kind: "read", exposure: "internal", execute: () => "ran" } as never
    await expect(runOperation({ operation: environment(request), definition: bare, input: {} })).rejects.toMatchObject({ code: "CAPABILITY_REQUIRED" })
  })

  it("is a service principal that cannot be copied into something wider", async () => {
    const { key, t } = await caller(["entity:invoice:read"])
    const principal = key.identity.actor
    expect(principal.kind).toBe("service")
    expect(Object.isFrozen(principalRestriction(principal))).toBe(true)
    expect(() => assertIssuedApiKeyIdentity(key.identity)).not.toThrow()
    const widened = { ...principal, authentication: { ...principal.authentication, restriction: { ...principalRestriction(principal)!, operations: ["invoice.void"] } } } as Principal
    for (const forged of [{ ...principal }, widened, JSON.parse(JSON.stringify(principal)) as Principal]) {
      expect(() => assertIssuedApiKeyIdentity({ actor: forged, subject: forged })).toThrow(/not issued/)
      expect(() => assertIssuedApiKeyIdentity({ actor: principal, subject: forged })).toThrow(/not issued/)
    }
    // Dropping the restriction, or posing as a human, is not a valid principal at all.
    const { restriction: _dropped, ...authentication } = principal.authentication as Extract<Principal["authentication"], { kind: "authenticated" }>
    expect(() => assertPrincipal({ ...principal, authentication })).toThrow(/restriction/)
    expect(() => assertPrincipal({ ...principal, kind: "human" })).toThrow(/service principal/)
    expect(() => assertPrincipal({ ...principal, authentication: { ...principal.authentication, method: "session" } as never })).toThrow()
    for (const restriction of [null, {}, { keyId: "", operations: [], actions: [] }, { keyId: "k", operations: "x", actions: [] }, { keyId: "k", operations: [""], actions: [] }, { keyId: "k", operations: [], actions: [], extra: 1 }]) {
      expect(() => assertPrincipal({ ...principal, authentication: { ...principal.authentication, restriction } as never })).toThrow()
    }
    // It cannot act for another principal, or carry two restrictions.
    expect(() => requestFor({ actor: principal, subject: human("u1") }, key.scope, "o", t.clock)).toThrow(/only as itself/)
    expect(() => requestFor({ actor: human("u1"), subject: principal }, key.scope, "o", t.clock)).toThrow(/only as itself/)
    expect(() => requestFor({ actor: principal, subject: widened }, key.scope, "o", t.clock)).toThrow(/only as itself/)
  })

  async function enqueued() {
    const setupResult = await caller(["entity:invoice:read"])
    const { request, t } = setupResult
    const authority = createDurableExecutionAuthority({ from: { request }, causation: { kind: "operation", operationId: "op-1" }, basis: { kind: "grant" }, definitionVersion: 1, now: t.clock.now() })
    const stored = decodeDurableExecutionAuthority(encodeDurableExecutionAuthority(authority))
    const context = resolveRunAuthority({ stored, recordScope: setupResult.key.scope, runDefinitionVersion: 1 })
    const run = (revalidator = t.identity.authorityRevalidator()) => revalidateStoredExecutionAuthority(context, { kind: "job", id: "j", type: "x", version: 1 }, revalidator)
    return { ...setupResult, context, stored, run }
  }
  const denied = { code: "AUTHORITY_REVALIDATION_DENIED" }

  it("keeps the restriction in stored authority and rechecks the key even when the authority asks for no revalidation", async () => {
    const { context, run, key, t } = await enqueued()
    expect(context.authority.revalidation).toEqual({ kind: "none" })
    expect(principalRestriction(context.identity.actor)).toEqual(principalRestriction(key.identity.actor))
    expect(requiresExecutionAuthorityRevalidation(context)).toBe(true)
    await expect(run()).resolves.toBeUndefined()
    await expect(revalidateStoredExecutionAuthority(context, { kind: "job", id: "j", type: "x", version: 1 }, undefined)).rejects.toMatchObject({ code: "AUTHORITY_REVALIDATOR_MISSING" })
    await expect(run({ revalidate: async () => true })).rejects.toMatchObject({ code: "AUTHORITY_REVALIDATOR_MISSING" })
    await expect(run(t.identity.authorityRevalidator({ revalidate: async () => true, verifyApiKey: async () => false }))).rejects.toMatchObject(denied)
    await expect(t.identity.authorityRevalidator().revalidate({} as never)).resolves.toBe(false)
    await expect(t.identity.authorityRevalidator({ revalidate: async () => true }).revalidate({} as never)).resolves.toBe(true)
  })

  it("stops authorising queued work once the key is revoked, expired, pruned or the account disabled", async () => {
    for (const end of ["revoke", "expire", "disable", "prune"] as const) {
      const { run, t, keyId, key } = await enqueued()
      if (end === "revoke" || end === "prune") await t.identity.revokeKey(t.admin(), { keyId })
      if (end === "expire") await t.identity.rotateKey(t.admin(), { keyId })
      if (end === "disable") await t.identity.setAccountStatus(t.admin(), { accountId: key.account.id, status: "disabled" })
      if (end === "prune") await t.identity.pruneKeys({ olderThanMs: 0 })
      await expect(run()).rejects.toMatchObject(denied)
    }
  })

  it("denies stored authority that claims more than the key holds, or another identity or scope", async () => {
    const { context, t } = await enqueued()
    const verify = t.identity.authorityRevalidator().verifyApiKey!
    const authority = context.authority
    const restriction = principalRestriction(context.identity.actor)!
    await expect(verify({ authority, restriction })).resolves.toBe(true)
    await expect(verify({ authority, restriction: { ...restriction, operations: ["invoice.void"] } })).resolves.toBe(false)
    await expect(verify({ authority, restriction: { ...restriction, actions: ["invoice:delete"] } })).resolves.toBe(false)
    const provenance = authority.provenance
    const other = { ...provenance.actor, id: "someone-else" }
    await expect(verify({ authority: { ...authority, provenance: { ...provenance, actor: other } }, restriction })).resolves.toBe(false)
    await expect(verify({ authority: { ...authority, provenance: { ...provenance, subject: other } }, restriction })).resolves.toBe(false)
    await expect(verify({ authority: { ...authority, provenance: { ...provenance, target: { ...provenance.target, scopeId: "x" as never } } }, restriction })).resolves.toBe(false)
    await expect(verify({ authority: { ...authority, scope: { kind: "tenant", tenantId: "t2" } }, restriction })).resolves.toBe(false)
  })
})
