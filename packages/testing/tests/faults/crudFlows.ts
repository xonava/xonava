import { getTableName } from "drizzle-orm"
import { createDurableOutboxRecord } from "@xonava/core/events"
import { updateCommand, type PersistenceProvider } from "@xonava/core/persistence"
import type { RequestContext } from "@xonava/core/domain"
import { createFrameworkWriteHandler } from "../../../adapters/src/http/createFrameworkWriteHandler"
import { createFrameworkReadHandler, defineRead } from "@xonava/adapters/http"
import { contractSchema, defineRouteContract } from "@xonava/adapters/openapi"
import { canonicalRequestNormalization, trustedSession } from "../../../adapters/src/http/__tests__/canonicalRequest"
import { allowUnrestricted } from "../../integration/shared/allowUnrestricted"
import { provenanceFor } from "../../integration/shared/executionAuthority"
import type { Database } from "./database"
import type { Flow } from "./explore"
import { httpOutcome, ITEM, ITEM_ID, itemWorld, MODULE, tables, TENANT, type Commit, type Item, type ItemWorld } from "./itemWorld"

const COMMITS: readonly Commit[] = ["batch", "transaction"]
const ATOMIC_AUDIT = { auditGuarantee: "atomic", required: true, includeValues: true }
const nothing = () => Promise.resolve([])
const rateLimit = (route: string, more: object = {}) => ({ rateLimit: { [route]: { max: 100, timeWindow: "1 minute", consistency: "atomic", ...more } } })

/** Reads by a caller who may not see one of the rows. `cached`: the answer was already asked for once. The last two variants have no cache. */
const read = (route: "list" | "detail", variant?: "cached" | "audited" | "rate limit fails open"): Flow => ({
  name: `${route}${variant === undefined ? "" : ` (${variant})`}`,
  world: async (recorder) => {
    const cached = variant === "cached"
    const open = variant === "rate limit fails open"
    const world = await itemWorld(recorder, {
      entity: { ...rateLimit(route, open ? { consistency: "best-effort", failureMode: "fail-open" } : {}), ...(variant === "audited" || open ? { cache: false } : {}) },
      ...(variant === "audited" ? { audit: { readAudit: true } } : {}),
    })
    await world.insertItem()
    await world.insertItem({ id: "00000000-0000-7000-8000-000000000002", owner: "locked" })
    const ask = () => world.send(route, route === "list" ? "/items" : `/items/${ITEM_ID}`)
    if (cached) await world.warm(route, route === "list" ? "/items" : `/items/${ITEM_ID}`)
    return { act: async () => httpOutcome(await ask()), state: nothing, crash: world.crash }
  },
})

const WRITES = {
  create: { path: "/items", method: "POST", headers: {}, body: { name: "one", owner: "amy" } },
  update: { path: `/items/${ITEM_ID}`, method: "PATCH", headers: { "if-match": "1" }, body: { name: "two" } },
  delete: { path: `/items/${ITEM_ID}`, method: "DELETE", headers: { "if-match": "1" }, body: undefined },
} as const

/** A write whose answer, and the reads after it, must be right: the cache holds the old answers when it starts. */
const write = (route: keyof typeof WRITES, commit: Commit, audited: "atomic" | "durable" | "best-effort" = "atomic"): Flow => ({
  name: `${route} (${commit}${audited === "atomic" ? "" : `, ${audited} audit`})`,
  world: async (recorder) => {
    const world = await itemWorld(recorder, { commit, audit: audited === "atomic" ? ATOMIC_AUDIT : audited === "durable" ? { ...ATOMIC_AUDIT, auditGuarantee: "durable" } : {}, entity: rateLimit(route) })
    const { path, method, headers, body } = WRITES[route]
    await world.warm("list", "/items")
    if (route !== "create") {
      await world.insertItem()
      await world.warm("detail", `/items/${ITEM_ID}`)
    }
    return {
      act: async () => httpOutcome(await world.send(route, path, { method, headers: { ...headers, "idempotency-key": `${route}-1` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })),
      state: () => Promise.resolve([["work", world.committed(audited !== "best-effort")]]),
      crash: world.crash,
    }
  },
})

/** An update that live clients are told about. Whatever breaks, no signal goes out before the write and its invalidation are there. */
const signalled = (commit: Commit): Flow => ({
  name: `update, signalled (${commit})`,
  world: async (recorder) => {
    let early = 0
    let generations = ""
    const generationsOf = (database: Database) => JSON.stringify(database.rows(`SELECT * FROM ${getTableName(tables.tagGenerations)}`))
    const world = await itemWorld(recorder, { commit, audit: ATOMIC_AUDIT, live: (database) => ({
      publish: () => {
        if (generationsOf(database) === generations || database.rows("SELECT name FROM items WHERE name = 'two'").length === 0) early += 1
        return Promise.resolve()
      },
      subscribe: () => Promise.reject(new Error("unused")),
    }) })
    await world.insertItem()
    await world.warm("detail", `/items/${ITEM_ID}`)
    generations = generationsOf(world.database)
    const { path, method, headers, body } = WRITES.update
    return {
      act: async () => httpOutcome(await world.send("update", path, { method, headers: { ...headers, "idempotency-key": "signalled-1" }, body: JSON.stringify(body) })),
      state: () => Promise.resolve([["work", world.committed()], ["signals sent too early", early]]),
      crash: world.crash,
    }
  },
})

/** A write that is refused, so its reservation is given back. The refusal is the right answer. */
const refused: Flow = {
  name: "update (stale version)",
  world: async (recorder) => {
    const world = await itemWorld(recorder)
    await world.insertItem({ version: 2 })
    return {
      act: async () => {
        const outcome = await httpOutcome(await world.send("update", `/items/${ITEM_ID}`, { method: "PATCH", headers: { "if-match": "1", "idempotency-key": "stale-1" }, body: JSON.stringify({ name: "two" }) }))
        return { ...outcome, ok: (outcome.answer as { status: number }).status === 409 }
      },
      state: () => Promise.resolve([["work", world.committed()]]),
      crash: world.crash,
    }
  },
}

/** A custom operation that sends an event, and whose own code takes so long that its reservation must be renewed. */
const custom = (commit: Commit): Flow => ({
  name: `custom operation (${commit})`,
  world: async (recorder) => {
    const world = await itemWorld(recorder, { commit, audit: ATOMIC_AUDIT })
    await world.insertItem()
    const send = renameHandler(world, commit)
    return { act: async () => httpOutcome(await send()), state: () => Promise.resolve([["work", world.committed()]]), crash: world.crash }
  },
})

/** The runtime of the world with one more route binding, on the scope of the entity's routes. */
const bound = (world: ItemWorld, routeKey: string, binding: object) => {
  const base = canonicalRequestNormalization(trustedSession({ kind: "tenant", tenantId: TENANT }), MODULE)
  return { ...world.runtime, requestNormalization: { ...base, routeBindings: Object.freeze({ ...base.routeBindings, [routeKey]: Object.freeze({ ...base.routeBindings.list, routeKey, ...binding }) }) } }
}

/** A read declared with `defineRead`, by a caller who may not see one of the rows. */
const customRead = (variant: "live" | "cached" | "audited"): Flow => ({
  name: `custom read (${variant})`,
  world: async (recorder) => {
    const world = await itemWorld(recorder)
    await world.insertItem()
    await world.insertItem({ id: "00000000-0000-7000-8000-000000000002", owner: "locked" })
    const contract = defineRouteContract({ operationId: "itemNames", method: "GET", path: "/item-names", rateLimited: true, output: contractSchema.object({ items: contractSchema.array(contractSchema.object({ id: contractSchema.string(), name: contractSchema.string() })) }) })
    const handler = createFrameworkReadHandler(bound(world, "names", { pathTemplate: "/item-names", operationKey: `${MODULE}.names` }), defineRead({
      contract, routeKey: "names", moduleKey: MODULE, action: "read", skipCapabilityCheck: true, returns: { entity: world.entity, at: "items" },
      rateLimit: { max: 100, timeWindow: "1 minute", consistency: "atomic" },
      ...(variant === "audited" ? { audit: { resource: "item" } } : { cache: { reads: [world.entity] } }),
      load: async ({ persistence, readScope }) => ({ items: (await persistence.repository(ITEM).findMany({ filter: readScope! })).rows }),
    }))
    const ask = () => handler(new Request("https://faults.test/item-names"))
    if (variant === "cached") {
      const response = await ask()
      if (!response.ok) throw new Error(`the read before the flow failed: ${await response.text()}`)
    }
    return { act: async () => httpOutcome(await ask()), state: nothing, crash: world.crash }
  },
})

/** A custom write that declares what it changes. No signal goes out before the write and its invalidation are there. */
const declaredChanges = (commit: Commit): Flow => ({
  name: `custom operation, changes (${commit})`,
  world: async (recorder) => {
    let early = 0
    let generations = ""
    const generationsOf = (database: Database) => JSON.stringify(database.rows(`SELECT * FROM ${getTableName(tables.tagGenerations)}`))
    const world = await itemWorld(recorder, { commit, audit: ATOMIC_AUDIT, live: (database) => ({
      publish: () => {
        if (generationsOf(database) === generations || database.rows("SELECT name FROM items WHERE name = 'two'").length === 0) early += 1
        return Promise.resolve()
      },
      subscribe: () => Promise.reject(new Error("unused")),
    }) })
    await world.insertItem()
    await world.warm("list", "/items")
    generations = generationsOf(world.database)
    const send = renameHandler(world, commit, { changes: [world.entity] })
    return {
      act: async () => httpOutcome(await send()),
      state: () => Promise.resolve([["work", world.committed()], ["signals sent too early", early]]),
      crash: world.crash,
    }
  },
})

type Operation = { readonly persistence: PersistenceProvider; readonly request?: RequestContext; addDurableEffect(entry: object): void }

function renameHandler(world: ItemWorld, commit: Commit, over: object = {}): () => Promise<Response> {
  const slowly = () => new Promise((resolve) => { setTimeout(resolve, 15_000) })
  const announce = (operation: Operation) => {
    const scope = { kind: "tenant", tenantId: TENANT } as const
    operation.addDurableEffect({ name: "renamed", outbox: createDurableOutboxRecord({
      type: "item.renamed", version: 1, scope, scopeId: operation.request!.scopeId, aggregateType: "item", aggregateId: ITEM_ID, payload: { name: "two" },
      idempotencyKey: "renamed-1", producer: { service: "faults" }, correlationId: "corr-amy", provenance: provenanceFor(scope, "amy"),
    } as never) })
  }
  const base = canonicalRequestNormalization(trustedSession({ kind: "tenant", tenantId: TENANT }), MODULE)
  const binding = Object.freeze({ ...base.routeBindings.update, routeKey: "items.rename", method: "POST", operationKey: `${MODULE}.rename` })
  const handler = createFrameworkWriteHandler({
    ...world.runtime,
    requestNormalization: { ...base, routeBindings: Object.freeze({ ...base.routeBindings, rename: binding }) },
    moduleKey: MODULE, action: "rename", routeKey: "rename", skipCapabilityCheck: true,
    rateLimit: { config: { max: 100, timeWindow: "1 minute", consistency: "atomic" } },
    getRateLimitStore: () => Promise.resolve(world.rateLimits),
    definition: {
      key: `${MODULE}.rename`, kind: "mutation", idempotency: { mode: "required" }, authorization: allowUnrestricted("name", "version"),
      audit: { action: "item.rename", resourceType: "item", auditGuarantee: "atomic", resolveResourceId: () => ITEM_ID },
      ...(commit === "transaction" ? {
        atomicity: { kind: "standard", mode: "required" },
        execute: async ({ operation }: { operation: Operation }) => {
          await slowly()
          await operation.persistence.repository<Item, string>(ITEM).update(ITEM_ID, { name: "two" }, { optimisticConcurrency: { expectedVersion: 1 } })
          announce(operation)
          return { renamed: ITEM_ID }
        },
      } : {
        atomicity: { kind: "atomic-batch" }, commands: "semantic",
        prepare: async ({ operation }: { operation: Operation }) => {
          await slowly()
          announce(operation)
          return { commands: [updateCommand({ entity: ITEM, id: ITEM_ID, values: { name: "two" }, expectedVersion: 1 })], result: { renamed: ITEM_ID } }
        },
      }),
    } as never,
    validation: { body: { parse: (value: unknown) => value, parseAsync: (value: unknown) => Promise.resolve(value) } as never },
    resolveInput: () => Promise.resolve({}),
    resolveResourceIdentity: () => ({ entity: "item", id: ITEM_ID }),
    recoverCommittedResponse: () => Promise.resolve({ renamed: ITEM_ID } as never),
    ...over,
  } as never)
  return () => handler(new Request("https://faults.test/items/rename", { method: "POST", body: "{}", headers: { "content-type": "application/json", "idempotency-key": "rename-1" } }))
}

export const crudFlows: readonly Flow[] = [
  ...(["list", "detail"] as const).flatMap((route) => [read(route), read(route, "cached"), read(route, "audited"), read(route, "rate limit fails open")]),
  ...COMMITS.flatMap((commit) => [write("create", commit), write("update", commit), write("delete", commit), custom(commit), signalled(commit), declaredChanges(commit)]),
  customRead("live"), customRead("cached"), customRead("audited"),
  refused, write("update", "transaction", "durable"), write("update", "transaction", "best-effort"), write("update", "batch", "best-effort"),
]
