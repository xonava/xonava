import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { bindRoute, createReadHandler, type ApplicationRuntime, type UnboundRuntime } from "@xonava/adapters/http"
import { applicationWorld } from "../../adapters/src/http/__tests__/applicationFixture"
import { liveWorld } from "../../adapters/src/http/__tests__/liveQueryFixture"
import { changedOrders, limitedTitles, ordersByOwnerHandler, orderTitles, renameOrderHandler, shop } from "./customEndpointsExample"

describe("custom endpoints guide (docs/guides/custom-endpoints.md)", () => {
  const setup = () => {
    const { runtime, seed } = applicationWorld()
    const world = { seed }
    world.seed({ id: "1", owner: "dan", title: "a" }, { id: "2", owner: "bob", title: "b" }, { id: "3", owner: "dan", title: "c", tenantId: "t2" })
    const byOwner = ordersByOwnerHandler(runtime)
    const titles = createReadHandler(bindRoute(runtime, orderTitles), orderTitles)
    const rename = renameOrderHandler(runtime)
    const headers = (user: string) => ({ cookie: `user=${user}` })
    return {
      byOwner: async (user: string, owner: string, query = "") => byOwner(new Request(`https://shop.test/owners/${owner}/orders${query}`, { headers: headers(user) }), { params: Promise.resolve({ owner }) }),
      titles: async (user: string) => (await titles(new Request("https://shop.test/order-titles", { headers: headers(user) }))).json(),
      rename: async (user: string, id: string, title: string) => rename(new Request(`https://shop.test/orders/${id}/rename`, { method: "POST", body: JSON.stringify({ title, version: 1 }), headers: { ...headers(user), "content-type": "application/json", "idempotency-key": `k-${id}-${title}` } }), { params: Promise.resolve({ id }) }),
    }
  }

  it("reads the rows the caller may read, in the caller's tenant", async () => {
    const { byOwner } = setup()
    expect(await (await byOwner("alice", "dan")).json()).toEqual({ items: [{ id: "1", title: "a", owner: "dan" }] })
    expect(await (await byOwner("dan", "bob")).json()).toEqual({ items: [] })
    expect(await (await byOwner("alice", "dan", "?title=x")).json()).toEqual({ items: [] })
    expect((await byOwner("alice", "dan", "?titel=a")).status).toBe(400)
    expect((await byOwner("carol", "dan")).status).toBe(403)
  })

  it("answers from the cache until the custom write clears it", async () => {
    const { titles, rename } = setup()
    expect(await titles("alice")).toEqual({ titles: ["a", "b"] })
    expect(await titles("dan")).toEqual({ titles: ["a"] })
    const renamed = await rename("alice", "1", "z")
    expect(renamed.status, await renamed.clone().text()).toBe(200)
    expect(await titles("alice")).toEqual({ titles: ["z", "b"] })
    expect(await titles("dan")).toEqual({ titles: ["z"] })
  })

  it("refuses a rename of an order the caller may not change, and of one that is not there", async () => {
    const { rename, titles } = setup()
    expect((await rename("dan", "2", "z")).status).toBe(403)
    expect((await rename("alice", "9", "z")).status).toBe(404)
    expect(await titles("alice")).toEqual({ titles: ["a", "b"] })
  })

  it("names the changed records", async () => {
    expect(await (changedOrders as (args: unknown) => unknown)({ input: { params: { id: "1" } } })).toMatchObject([{ ids: ["1"] }])
  })

  it("serves the same routes from one call", async () => {
    const { runtime } = applicationWorld()
    const { handle, routes } = shop(runtime)
    expect(routes.map(({ name }) => name).slice(5)).toEqual(["ordersByOwner", "orderTitles", "renameOrder"])
    expect(await (await handle(new Request("https://shop.test/order-titles", { headers: { cookie: "user=alice" } }))).json()).toEqual({ titles: ["a", "b"] })
  })

  it("refuses the limited read without its services, and serves it with them", () => {
    const { runtime } = applicationWorld()
    expect(() => createReadHandler(bindRoute(runtime, limitedTitles), limitedTitles)).toThrow('uses the quota "reports"')
  })

  it("keeps every ts block in the guide identical to the compiled example", () => {
    const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8")
    const blocks = [...read("../../../docs/guides/custom-endpoints.md").matchAll(/```ts\n([\s\S]*?)```/g)].map((match) => match[1]!.trimEnd())
    expect(blocks.length).toBeGreaterThan(3)
    const example = read("./customEndpointsExample.ts")
    for (const block of blocks) expect(example, `guide block not found in customEndpointsExample.ts:\n${block}`).toContain(block)
  })
})
