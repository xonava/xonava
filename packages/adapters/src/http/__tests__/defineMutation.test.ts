import { beforeEach, describe, expect, it, vi } from "vitest"
import { contractSchema as s } from "../../openapi/contractSchema"
import { defineRouteContract } from "../../openapi/routeContract"
import type { CrudRuntime } from "../crud"
import { createMutationHandler } from "../createMutationHandler"
import { createReadHandler } from "../createReadHandler"
import { defineMutation, isDefinedMutation } from "../defineMutation"
import { MAX_MUTATION_BODY_BYTES } from "../requestBody"
import { bindRoute } from "../routeBindings"
import { applicationWorld, LIMIT, mutationOf, ordersWith, readOf, send, type ApplicationWorld } from "./applicationFixture"
import { reported } from "./customReadFixture"

type Over = Record<string, unknown>
const orders = ordersWith()
const op = (over: Over) => ({ ...(mutationOf(orders).operation as object), ...over })
const reason = () => reported.at(-1)?.message ?? ""
let world: ApplicationWorld
beforeEach(() => { world = applicationWorld(); reported.length = 0 })

describe("defineMutation", () => {
  it("freezes what it returns, without touching what it was given", () => {
    const changes = [orders]
    const mutation = mutationOf(orders, { changes, rateLimit: { ...LIMIT }, quota: { name: "calls" }, flag: { key: "on", offStatus: 403 } }, { rateLimited: true })
    expect(isDefinedMutation(mutation)).toBe(true)
    for (const part of [mutation, mutation.changes, mutation.rateLimit, mutation.quota, mutation.flag]) expect(Object.isFrozen(part)).toBe(true)
    changes.length = 0
    expect(mutation.changes).toEqual([orders])
    for (const forged of [{ ...mutation }, JSON.parse(JSON.stringify(mutation)), Object.create(mutation), readOf(orders), null]) expect(isDefinedMutation(forged)).toBe(false)
  })

  const contract = (over: Over) => () => mutationOf(orders, {}, over)
  const refusals: readonly (readonly [string, () => unknown, RegExp])[] = [
    ["no object", () => defineMutation(undefined as never), /needs a declaration object/],
    ["a copied contract", () => mutationOf(orders, { contract: { ...mutationOf(orders).contract } }), /defineMutation\(\) needs a contract made by defineRouteContract/],
    ["an unknown setting", () => mutationOf(orders, { execute: () => undefined }), /Mutation "renameOrder" has the unknown setting "execute"/],
    ["a GET", contract({ method: "GET", body: undefined, successStatus: 200, idempotency: undefined }), /has a GET contract/],
    ["a public contract", contract({ exposure: "public" }), /public/],
    ["a text body", contract({ body: s.text({ mediaTypes: ["text/csv"], maxBytes: 10 }) }), /takes a text body/],
    ["a text answer", contract({ output: s.text({ mediaTypes: ["text/csv"], maxBytes: 10 }) }), /answers with text content/],
    ["response headers", contract({ responseHeaders: { "x-total": s.integer() } }), /declares responseHeaders/],
    ["no module", () => mutationOf(orders, { moduleKey: "" }), /has no moduleKey/],
    ["a read action", () => mutationOf(orders, { action: "read" }), /read/],
    ["no word on capabilities", () => mutationOf(orders, { skipCapabilityCheck: undefined }), /whether it needs a capability/],
    ["no operation", () => mutationOf(orders, { operation: undefined }), /has no operation/],
    ["an operation without a key", () => mutationOf(orders, { operation: op({ key: " " }) }), /has no operation/],
    ["a read operation", () => mutationOf(orders, { operation: op({ kind: "read", idempotency: undefined }) }), /not a mutation|idempotency/],
    ["two idempotency modes", () => mutationOf(orders, { operation: op({ idempotency: { mode: "forbidden" } }) }), /disagree about idempotency \("required" and "forbidden"\)/],
    ["no toInput", () => mutationOf(orders, { toInput: undefined }), /has no toInput/],
    ["a loadExisting that is no function", () => mutationOf(orders, { loadExisting: true }), /loadExisting must be a function/],
    ["no resource", () => mutationOf(orders, { resource: undefined }), /has no resource and recover/],
    ["no recover", () => mutationOf(orders, { recover: undefined }), /has no resource and recover/],
    ["a derived key with loadExisting", () => mutationOf(orders, { loadExisting: async () => undefined }, {}, "derived"), /derives its idempotency key/],
    ["changes that are only on", () => mutationOf(orders, { changes: true }), /changes must be a list/],
    ["an empty body limit", () => mutationOf(orders, { maxBodyBytes: 0 }), /maxBodyBytes must be a whole number from 1 to 67108864.*Fix:/],
    ["a body limit above the ceiling", () => mutationOf(orders, { maxBodyBytes: MAX_MUTATION_BODY_BYTES + 1 }), /maxBodyBytes must be a whole number from 1 to 67108864/],
    ["a hidden rate limit", () => mutationOf(orders, { rateLimit: LIMIT }), /disagree about whether requests are limited/],
    ["a hidden flag", () => mutationOf(orders, { flag: { key: "on" } }), /answers 404 while its flag is off/],
  ]
  it.each(refusals)("refuses %s", (_name, build, message) => { expect(build).toThrow(message) })

  it("accepts the ceiling of the body limit", () => { expect(mutationOf(orders, { maxBodyBytes: MAX_MUTATION_BODY_BYTES }).maxBodyBytes).toBe(MAX_MUTATION_BODY_BYTES) })
})

describe("createMutationHandler refuses what cannot work, when it is built", () => {
  const mutation = mutationOf(orders)
  it("takes only what defineMutation returned", () => {
    const bound = bindRoute(world.runtime, mutation)
    for (const forged of [{ ...mutation }, JSON.parse(JSON.stringify(mutation)), Object.create(mutation), undefined]) {
      expect(() => createMutationHandler(bound, forged as never)).toThrow(/made by defineMutation\(\)/)
      expect(() => bindRoute(world.runtime, forged as never)).toThrow(/what defineRead\(\) or defineMutation\(\) returned/)
    }
    expect(() => createMutationHandler(bound, readOf(orders) as never)).toThrow(/made by defineMutation\(\)/)
  })
  it("needs its own binding, on its own operation", () => {
    const bound = bindRoute(world.runtime, mutation)
    expect(() => createMutationHandler({ ...world.runtime, requestNormalization: { ...world.runtime.requestNormalization, routeBindings: {} } } as never, mutation)).toThrow(/has no route binding "renameOrder"/)
    const forged = { ...bound, requestNormalization: { ...bound.requestNormalization, routeBindings: { renameOrder: { ...bound.requestNormalization.routeBindings.renameOrder!, operationKey: "sales.other" } } } }
    expect(() => createMutationHandler(forged, mutation)).toThrow(/bound to the operation "sales.other"/)
  })
  it("needs the CSRF check the contract states", () => {
    const loose = { ...world.runtime, scope: { scope: "tenant", csrfRequired: false } } as never
    expect(() => createMutationHandler(bindRoute(loose, mutation), mutation)).toThrow(/disagree about the CSRF check/)
  })
  it("needs a cache for changes to cached entities", () => {
    const bare = { ...world.runtime, getCacheAdapter: undefined } as never
    expect(() => createMutationHandler(bindRoute(bare, mutation), mutation)).toThrow(/without a cache adapter provider/)
  })
})

describe("a mutation", () => {
  const serve = (mutation: ReturnType<typeof mutationOf>, change: (runtime: CrudRuntime) => CrudRuntime = (runtime) => runtime) => {
    const handler = createMutationHandler(change(bindRoute(world.runtime, mutation)), mutation)
    return async (body: unknown = { title: "new" }, options: Parameters<typeof send>[2] = {}, id = "1") => {
      const response = await handler(send("POST", `/orders/${id}/rename`, { body, ...options }), { params: Promise.resolve({ id }) })
      const text = await response.text()
      return { status: response.status, body: text === "" ? "" : JSON.parse(text) as Over }
    }
  }

  it("answers only what the output declares, with the declared status", async () => {
    expect(await serve(mutationOf(orders))()).toEqual({ status: 202, body: { id: "1", title: "new", version: 2 } })
  })

  it("needs the capability it names, and a read does too", async () => {
    const capability = { skipCapabilityCheck: undefined, customCapabilityKey: "sales.rename" }
    const mutation = mutationOf(orders, capability), read = readOf(orders, capability)
    const rename = () => createMutationHandler(bindRoute(world.runtime, mutation), mutation)(send("POST", "/orders/1/rename", { body: { title: "n" } }), { params: Promise.resolve({ id: "1" }) })
    const titled = () => createReadHandler(bindRoute(world.runtime, read), read)(send("GET", "/orders/titled/a"), { params: Promise.resolve({ title: "a" }) })
    expect([(await rename()).status, (await titled()).status]).toEqual([403, 403])
    expect(world.rows().get("1")!.title).toBe("a")
  })

  it("refuses input the contract does not declare", async () => {
    const post = serve(mutationOf(orders))
    for (const body of [{}, { title: 1 }, { title: "n", owner: "me" }, { title: "x".repeat(21) }]) expect((await post(body)).status).toBe(400)
    expect(world.rows().get("1")!.title).toBe("a")
  })

  it("holds the body to maxBodyBytes", async () => {
    const post = serve(mutationOf(orders, { maxBodyBytes: 13 }))
    expect((await post({ title: "n" })).status).toBe(202)
    expect((await post({ title: "nn" }, {}, "1")).status).toBe(413)
  })

  it("answers an empty output without a body, on a replay too", async () => {
    const execute = mutationOf(orders).operation as { execute: (args: never) => Promise<unknown> }
    const post = serve(mutationOf(orders, { operation: op({ execute: async (args: never) => { await execute.execute(args) } }), recover: async () => null }, { output: s.empty(), successStatus: 204 }))
    expect(await post({ title: "n" }, { key: "e" })).toEqual({ status: 204, body: "" })
    expect(await post({ title: "n" }, { key: "e" })).toEqual({ status: 204, body: "" })
    expect(world.rows().get("1")!.version).toBe(2)
  })

  it("gives loadExisting a tenant-scoped, read-only persistence, and its record to toInput", async () => {
    let given: any
    const toInput = vi.fn(({ input }: any) => ({ id: input.params.id, title: input.body.title }))
    const loadExisting = vi.fn(async ({ input, persistence }: any) => { given = persistence; return await persistence.repository(orders.entity).findById(input.params.id) ?? undefined })
    expect((await serve(mutationOf(orders, { loadExisting, toInput }))()).status).toBe(202)
    expect(toInput).toHaveBeenCalledWith(expect.objectContaining({ existing: expect.objectContaining({ id: "1", title: "a" }), input: { params: { id: "1" }, query: {}, body: { title: "new" } } }))
    expect(given.repository(orders.entity).insert).toBeUndefined()
  })

  it("answers a retry of a write that committed and then stopped from recover, once", async () => {
    const post = serve(mutationOf(orders))
    world.idempotency.failComplete = true
    await post({ title: "n" }, { key: "c" })
    world.idempotency.failComplete = false
    expect(await post({ title: "n" }, { key: "c" })).toEqual({ status: 202, body: { id: "1", title: "n", version: 2 } })
    expect(world.rows().get("1")!.version).toBe(2)
  })

  it("tells the idempotency store which operation a key belongs to, so one is no replay of another", async () => {
    const prints: string[] = []
    const watched = (runtime: CrudRuntime): CrudRuntime => ({ ...runtime, adapterDeps: { ...runtime.adapterDeps, createIdempotencyPort: ((args: never) => {
      const port = runtime.adapterDeps.createIdempotencyPort!(args)
      return { ...port, acquire: (request: { fingerprint: string }) => { prints.push(request.fingerprint); return port.acquire(request as never) } }
    }) as never } })
    const other = mutationOf(orders, { operation: op({ key: "sales.touchOrder" }) }, { operationId: "touchOrder" })
    await serve(mutationOf(orders), watched)({ title: "n" }, { key: "k" })
    await serve(mutationOf(orders), watched)({ title: "n" }, { key: "k" })
    await serve(other, watched)({ title: "n" }, { key: "k" })
    expect(prints).toHaveLength(3)
    expect(prints[0]).toBe(prints[1])
    expect(prints[2]).not.toBe(prints[0])
  })

  it("refuses an answer the contract does not describe, and names only the place", async () => {
    const post = serve(mutationOf(orders, { operation: op({ execute: async () => ({ id: "1", title: 7, version: 1 }) }) }))
    expect((await post()).status).toBe(500)
    expect(reason()).toMatch(/^Mutation "renameOrder" gave an answer that does not match its contract at \$\.title,/)
    expect(reason()).not.toContain("7")
  })

  it("clears tags that the application filed answers under", async () => {
    const cleared: string[] = []
    const advance = world.cache.advanceTagGeneration!.bind(world.cache)
    world.cache.advanceTagGeneration = async (tag) => { cleared.push(tag); return advance(tag) }
    expect((await serve(mutationOf(orders, { changes: ({ input }: any) => [{ entity: orders, ids: [input.params.id] }, { tags: ["report:1"] }] }))()).status).toBe(202)
    expect(cleared).toContain("report:1")
    expect(cleared.length).toBeGreaterThan(1)
  })
})

// The types of `input` follow the contract.
const typed = defineRouteContract({ operationId: "typed", method: "POST", path: "/custom/{id}", params: { id: s.integer() }, query: { q: s.string().optional() }, body: s.object({ n: s.integer() }), output: s.object({}), idempotency: "forbidden" })
defineMutation({
  contract: typed, moduleKey: "sales", action: "update", skipCapabilityCheck: true, operation: op({ idempotency: { mode: "forbidden" } }) as never,
  toInput: ({ input }) => { const id: number = input.params.id; const n: number = input.body.n; const q: string | undefined = input.query.q; return { id, n, q } },
})
