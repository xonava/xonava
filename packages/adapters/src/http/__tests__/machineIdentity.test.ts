import { describe, expect, it } from "vitest"
import { createOperationServices, runOperation, type OperationDefinition } from "@xonava/core/operation"
import { createMachineIdentity } from "@xonava/core/machine-identity"
import { createPlanIncludeReader } from "@xonava/core/operation"
import { createOperationClient } from "../../client/createOperationClient"
import { createMachineIdentityRouteContracts } from "../../openapi"
import { createCrudHandlersInternal as createCrudHandlers } from "../createCrudHandlers"
import { API_KEY_SECURITY_SCHEME, createApiKeySessionResolver, createMachineIdentityHandlers } from "../machineIdentity"
import { resolveEndpointRequestContext } from "../customEndpoint"
import { baseOptions, fakeRepo, persistenceOf, MODULE_KEY } from "../crudHandlers/__tests__/crudUnitHarness"
import { canonicalRequestNormalization, trustedSession } from "./canonicalRequest"
import { memoryStore } from "../../../../core/src/machine-identity/__tests__/harness"

const human = trustedSession({ kind: "tenant", tenantId: "tenant-1" })
const catalog = { operations: ["xonava.machine-identity.key.create"], entities: { [MODULE_KEY]: ["read", "create", "update", "delete"] } }
const row = { id: "w1", tenantId: "tenant-1", version: 1, name: "one" }

function setup() {
  const memory = memoryStore()
  const machineIdentity = createMachineIdentity({
    store: memory.store,
    environment: { runtimeCapabilities: { deferredExecution: true, cache: false }, services: createOperationServices() },
    authorize: () => true,
    scopes: catalog,
  })
  const base = canonicalRequestNormalization(human, MODULE_KEY)
  const normalization = { ...base, resolveTrustedSession: createApiKeySessionResolver(machineIdentity, { fallback: async () => human }) }
  const handlers = createMachineIdentityHandlers({
    machineIdentity,
    resolveContext: (request) => resolveEndpointRequestContext({ request, routeKey: "create", normalization }),
    assertValidCsrf: (request) => { if (request.headers.get("x-csrf") === "bad") throw new Error("csrf") },
  })
  const post = (body: unknown, headers: Record<string, string> = {}, path = "/x") => new Request(`https://example.test${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) })
  async function issue(scopes: string[]) {
    const account = await (await handlers.createAccount(post({ name: `svc-${scopes.join("+")}`, owner: "o" }))).json() as { id: string }
    const response = await handlers.createKey(post({ scopes }, { "idempotency-key": "k-1" }), { accountId: account.id })
    const body = await response.json() as { secret: string; key: { keyId: string } }
    return { accountId: account.id, response, ...body }
  }
  const bearer = (key: string) => ({ authorization: `Bearer ${key}` })
  return { memory, machineIdentity, normalization, handlers, post, issue, bearer }
}

const route = (normalization: ReturnType<typeof setup>["normalization"]) => ({ routeKey: "list", normalization })
const get = (headers: Record<string, string> = {}, path = "/widgets") => new Request(`https://example.test${path}`, { headers })

describe("API key session resolver", () => {
  it("authenticates a bearer key and nothing else", async () => {
    const t = setup()
    const { secret } = await t.issue([])
    const resolve = createApiKeySessionResolver(t.machineIdentity)
    const run = (request: Request) => resolve({ request, route: {} as never })
    await expect(run(get(t.bearer(secret)))).resolves.toMatchObject({ scope: { kind: "tenant", tenantId: "tenant-1" }, identity: { actor: { kind: "service" } } })
    await expect(run(get({ authorization: `bEaReR ${secret}` }))).resolves.toBeDefined()
    // Query string, cookie, other headers and other schemes are never read.
    await expect(run(get({}, `/widgets?access_token=${secret}&api_key=${secret}`))).resolves.toBeUndefined()
    await expect(run(get({ "x-api-key": secret, cookie: `key=${secret}` }))).resolves.toBeUndefined()
    await expect(run(get({ authorization: `Basic ${secret}` }))).resolves.toBeUndefined()
    await expect(run(get({ authorization: "Bearer a.session.token" }))).resolves.toBeUndefined()
  })

  it("answers a bad or oversized key with 401 and never falls back", async () => {
    const t = setup()
    const { secret } = await t.issue([])
    const fallback = createApiKeySessionResolver(t.machineIdentity, { fallback: async () => human })
    const before = t.memory.lookups()
    for (const value of [`Bearer ${secret}x`, `Bearer ${secret}, Bearer ${secret}`, `Bearer sk_${"a".repeat(100_000)}`, `Bearer ${" ".repeat(400)}${secret}`]) {
      await expect(fallback({ request: get({ authorization: value }), route: {} as never })).rejects.toMatchObject({ code: "UNAUTHORIZED" })
    }
    expect(t.memory.lookups()).toBe(before)
    await expect(fallback({ request: get(), route: {} as never })).resolves.toBe(human)
  })

  it("refuses a copied principal at the request boundary", async () => {
    const t = setup()
    const { secret } = await t.issue([])
    const { identity, scope } = await t.machineIdentity.authenticate(secret)
    const actor = JSON.parse(JSON.stringify(identity.actor)) as typeof identity.actor
    const normalization = { ...t.normalization, resolveTrustedSession: async () => ({ identity: { actor, subject: actor }, scope }) }
    await expect(resolveEndpointRequestContext({ request: get(), ...route(normalization) })).rejects.toMatchObject({ code: "FORBIDDEN" })
  })

  it("is described to OpenAPI as a bearer scheme", () => {
    expect(API_KEY_SECURITY_SCHEME).toMatchObject({ type: "http", scheme: "bearer" })
  })
})

describe("scopes over CRUD handlers", () => {
  async function calls(scopes: string[]) {
    const t = setup()
    const { secret } = await t.issue(scopes)
    const repo = fakeRepo({ findMany: async () => ({ rows: [row], rowCount: 1, page: 1, pageSize: 20 }), findById: async () => row, findOneWhere: async () => row })
    const handlers = createCrudHandlers(baseOptions({ requestNormalization: t.normalization, createPersistence: () => persistenceOf(repo) }) as never)
    const request = (method: string, body?: unknown) => new Request("https://example.test/widgets/w1", { method, headers: { ...t.bearer(secret), ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return {
      repo,
      list: () => handlers.list!(request("GET")),
      detail: () => handlers.detail!(request("GET"), { id: "w1" } as never),
      create: () => handlers.create!(request("POST", { name: "n" })),
      update: () => handlers.update!(request("PATCH", { name: "n" }), { params: Promise.resolve({ id: "w1" }) } as never),
      remove: () => handlers.delete!(request("DELETE"), { params: Promise.resolve({ id: "w1" }) } as never),
    }
  }

  it("lets a read key list and read, and nothing else", async () => {
    const t = await calls([`entity:${MODULE_KEY}:read`])
    const listed = await t.list()
    expect(listed.status, await listed.clone().text()).toBe(200)
    expect((await t.detail()).status).toBe(200)
    for (const write of [t.create, t.update, t.remove]) expect((await write()).status).toBe(403)
    expect(t.repo.insert).not.toHaveBeenCalled()
    expect(t.repo.update).not.toHaveBeenCalled()
    expect(t.repo.deleteWhere).not.toHaveBeenCalled()
  })

  it("lets a key with no scopes do nothing", async () => {
    const t = await calls([])
    for (const call of [t.list, t.detail, t.create, t.update, t.remove]) { const response = await call(); expect(response.status, await response.text()).toBe(403) }
  })

  it("does not widen through an atomic batch", async () => {
    const t = setup()
    const { secret } = await t.issue([`entity:${MODULE_KEY}:read`])
    const context = await resolveEndpointRequestContext({ request: get(t.bearer(secret)), ...route(t.normalization) })
    let prepared = false
    const definition = {
      key: `${MODULE_KEY}.delete`, kind: "mutation", idempotency: { mode: "forbidden" }, atomicity: { kind: "atomic-batch" }, commands: "semantic",
      authorization: { authorize: async () => ({ allowed: true }) }, prepare: async () => { prepared = true; return { commands: [], result: null } },
    } as unknown as OperationDefinition<object, unknown>
    const operation = { persistence: t.memory.store.provider, runtimeCapabilities: { deferredExecution: true, cache: false }, request: { ...context, route: { ...context.route, operationKey: `${MODULE_KEY}.delete` } }, services: createOperationServices(), requireMutationPlan: false, strictEffectTyping: true }
    await expect(runOperation({ operation: operation as never, definition, input: {} })).rejects.toThrow()
    expect(prepared).toBe(false)
  })

  it("does not widen through an include of another module", async () => {
    const t = setup()
    const { secret } = await t.issue([`entity:${MODULE_KEY}:read`])
    const { identity } = await t.machineIdentity.authenticate(secret)
    const reader = createPlanIncludeReader({ persistence: {} as never, planFor: async () => (await import("@xonava/core/security")).createUnrestrictedMutationPlan({ identity, scope: { kind: "tenant", tenantId: "tenant-1" }, writableFields: new Set() }) })
    await expect(reader.authorize({ entity: { name: "other" }, moduleKey: "other" } as never)).rejects.toMatchObject({ code: "CAPABILITY_REQUIRED" })
  })
})

describe("management handlers", () => {
  it("issues the secret once, rotates and revokes, and never caches", async () => {
    const t = setup()
    const issued = await t.issue([])
    expect(issued.response.status).toBe(201)
    expect(issued.response.headers.get("cache-control")).toBe("no-store")
    expect(issued.secret).toMatch(/^sk_/)
    const replay = await (await t.handlers.createKey(t.post({ scopes: [] }, { "idempotency-key": "k-1" }), { accountId: issued.accountId })).json()
    expect(replay).toMatchObject({ secret: null, secretAlreadyShown: true, key: { keyId: issued.key.keyId } })
    const rotated = await (await t.handlers.rotateKey(t.post({ overlapMs: 1000 }, { "idempotency-key": "r-1" }), { keyId: issued.key.keyId })).json() as { key: { keyId: string }; secret: string }
    expect(rotated.secret).toMatch(/^sk_/)
    const revoked = await (await t.handlers.revokeKey(t.post({ includeSuccessors: true }), { keyId: issued.key.keyId })).json() as { items: unknown[] }
    expect(revoked.items).toHaveLength(2)
    const listed = await (await t.handlers.listKeys(get({}, "/keys?limit=1"), { accountId: issued.accountId })).text()
    expect(listed).toContain("nextCursor")
    expect(listed).not.toContain(rotated.secret.slice(-43))
    expect((await t.handlers.listAccounts(get())).status).toBe(200)
    await expect((await t.handlers.setAccountStatus(t.post({ status: "disabled" }), { accountId: issued.accountId })).json()).resolves.toMatchObject({ status: "disabled" })
    const expiring = await (await t.handlers.createAccount(t.post({ name: "e", owner: "o", attributes: { a: 1 } }, { "idempotency-key": "a-1" }))).json() as { id: string }
    const withExpiry = await (await t.handlers.createKey(t.post({ scopes: [], expiresAt: "2999-01-01T00:00:00Z" }, { "idempotency-key": "k-2" }), { accountId: expiring.id })).json()
    expect(withExpiry).toMatchObject({ key: { expiresAt: "2999-01-01T00:00:00.000Z" } })
  })

  it("refuses bad bodies, missing keys, unknown query fields and a failed CSRF check", async () => {
    const t = setup()
    const { accountId } = await t.issue([])
    const status = async (response: Promise<Response>) => (await response).status
    expect(await status(t.handlers.createAccount(t.post([1])))).toBe(400)
    expect(await status(t.handlers.createAccount(t.post({ name: "n", owner: "o", extra: 1 })))).toBe(400)
    expect(await status(t.handlers.createKey(t.post({ scopes: [] }), { accountId }))).toBe(400)
    expect(await status(t.handlers.createKey(t.post({ scopes: ["nope"] }, { "idempotency-key": "x" }), { accountId }))).toBe(400)
    expect(await status(t.handlers.createKey(t.post({ scopes: [], expiresAt: "soon" }, { "idempotency-key": "x" }), { accountId }))).toBe(400)
    expect(await status(t.handlers.createKey(t.post({ scopes: [], expiresAt: 5 }, { "idempotency-key": "x" }), { accountId }))).toBe(400)
    expect(await status(t.handlers.listAccounts(get({}, "/a?tenantId=t2")))).toBe(400)
    expect(await status(t.handlers.createAccount(t.post({ name: "n", owner: "o" }, { "x-csrf": "bad" })))).toBe(500)
    // A bad key is refused before its body is judged.
    expect(await status(t.handlers.createAccount(t.post("{not json", t.bearer(`sk_${"a".repeat(24)}_${"A".repeat(43)}`))))).toBe(401)
    expect(() => createMachineIdentityHandlers({ machineIdentity: t.machineIdentity } as never)).toThrow()
  })
})

describe("the typed client over the handlers", () => {
  it("creates, lists, rotates and revokes through the route contracts", async () => {
    const t = setup()
    const contracts = createMachineIdentityRouteContracts()
    const client = createOperationClient(contracts, {
      baseUrl: "https://example.test",
      fetch: async (input, init) => {
        const request = new Request(input as string, init)
        const [, , first, firstId, second] = new URL(request.url).pathname.split("/")
        if (first === "accounts" && firstId === undefined) return request.method === "GET" ? t.handlers.listAccounts(request) : t.handlers.createAccount(request)
        if (first === "accounts" && second === "keys") return request.method === "GET" ? t.handlers.listKeys(request, { accountId: firstId! }) : t.handlers.createKey(request, { accountId: firstId! })
        if (first === "accounts") return t.handlers.setAccountStatus(request, { accountId: firstId! })
        return second === "rotate" ? t.handlers.rotateKey(request, { keyId: firstId! }) : t.handlers.revokeKey(request, { keyId: firstId! })
      },
    })
    const account = await client.createAccount({ body: { name: "typed", owner: "o" } })
    if (!account.ok) throw new Error(account.error.code)
    const params = { accountId: account.data.id }
    const created = await client.createKey({ params, body: { scopes: [] } })
    if (!created.ok) throw new Error(created.error.code)
    const rotated = await client.rotateKey({ params: { keyId: created.data.key.keyId }, body: {} })
    if (!rotated.ok) throw new Error(rotated.error.code)
    const revoked = await client.revokeKey({ params: { keyId: rotated.data.key.keyId }, body: { includeSuccessors: true } })
    expect(revoked.ok).toBe(true)
    expect((await client.listKeys({ params })).ok).toBe(true)
    expect((await client.listAccounts()).ok).toBe(true)
    expect((await client.setAccountStatus({ params, body: { status: "disabled" } })).ok).toBe(true)
  })
})
