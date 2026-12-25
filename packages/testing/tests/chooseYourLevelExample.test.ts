import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import type { AbacPolicy } from "@xonava/core/abac"
import { applicationWorld, ordersWith } from "../../adapters/src/http/__tests__/applicationFixture"
import { levelOne, levelThree, levelTwo } from "./chooseYourLevelExample"

const always = { logic: "AND" as const, conditions: [] }
const policy: AbacPolicy = {
  source: { policyId: "own", scopeType: "tenant_default" }, moduleKey: "sales", effect: "allow", priority: 1,
  payload: { actions: ["read"], capabilities: [], conditions: { version: 2, systemScope: { logic: "AND", conditions: [{ field: "owner", operator: "equals", userAttr: "user.id" }] }, userFilters: always } },
}
const userOf = (request: Request) => /user=(\w+)/.exec(request.headers.get("cookie") ?? "")?.[1]

describe("choose your level guide (docs/guides/choose-your-level.md)", () => {
  const ask = async (handler: (request: Request) => Promise<Response>, user?: string) => {
    const response = await handler(new Request("https://shop.test/order-titles", { headers: user === undefined ? {} : { cookie: `user=${user}` } }))
    return { status: response.status, body: await response.json() as unknown }
  }

  it("answers the same at all three levels", async () => {
    const one = applicationWorld(), two = applicationWorld(), orders = ordersWith()
    const three = levelThree({
      user: async (request) => { const id = userOf(request); return id === undefined ? undefined : { id, tenantId: "t1" } },
      orders: async (tenantId) => [...one.rows().values()].filter((row) => row.tenantId === tenantId),
      policies: [policy],
    })
    const levels = [levelOne(one.runtime, orders), levelTwo(two.runtime, orders), three]
    for (const handler of levels) {
      // Dan may read his own orders only.
      expect(await ask(handler, "dan")).toEqual({ status: 200, body: { titles: ["b"] } })
      expect((await ask(handler)).status).toBe(401)
    }
  })

  it("refuses at level three whoever has no policy, and whoever asks too often", async () => {
    const shop = { user: async (request: Request) => ({ id: userOf(request)!, tenantId: "t1" }), orders: async () => [{ owner: "dan", title: "b" }] }
    expect((await ask(levelThree({ ...shop, policies: [] }), "dan")).status).toBe(403)
    const handler = levelThree({ ...shop, policies: [policy] })
    for (let count = 0; count < 100; count += 1) await ask(handler, "dan")
    expect((await ask(handler, "dan")).status).toBe(429)
    expect(await ask(handler, "bob")).toEqual({ status: 200, body: { titles: [] } })
  })

  it("keeps every ts block in the guide identical to the compiled example", () => {
    const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8")
    const blocks = [...read("../../../docs/guides/choose-your-level.md").matchAll(/```ts\n([\s\S]*?)```/g)].map((match) => match[1]!.trimEnd())
    expect(blocks).toHaveLength(4)
    const example = read("./chooseYourLevelExample.ts")
    for (const block of blocks) expect(example, `guide block not found in chooseYourLevelExample.ts:\n${block}`).toContain(block)
  })
})
