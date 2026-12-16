import { describe, expect, it } from "vitest"
import { createCrudClient } from "../index"
import { bindings, entities } from "../../http/__tests__/publicReadFixture"
import { fakeFetch, json } from "./clientFixtures"

const BASE = "https://api.test"
const row = { id: "r1", title: "First", body: "body-1", authorId: "a1" }

function setup(exposure: "public" | "authenticated", extra: Record<string, unknown> = {}, ...responses: Parameters<typeof fakeFetch>) {
  const { article } = entities()
  const fake = fakeFetch(...(responses.length > 0 ? responses : [json({ rows: [row], rowCount: 1, page: 1, pageSize: 10 })]))
  const client = createCrudClient({ articles: { definition: article, routeBindings: bindings("pub.article", "/articles", exposure) } } as never, {
    baseUrl: BASE, fetch: fake.fetch, headers: { Authorization: "Bearer test-token", "X-CSRF-Token": "csrf-1", Cookie: "sid=1" }, credentials: "include", ...extra,
  } as never) as unknown as { articles: { list(query?: unknown, options?: unknown): Promise<{ ok: boolean }>; get(id: string, options?: unknown): Promise<{ ok: boolean }> } }
  return { client, ...fake }
}

describe("typed client on a public operation", () => {
  it("sends no default auth headers and omits credentials, even when the client is configured with them", async () => {
    const { client, requests } = setup("public")
    expect((await client.articles.list()).ok).toBe(true)
    const request = requests[0]!
    for (const name of ["authorization", "x-csrf-token", "cookie"]) expect(request.headers.has(name), name).toBe(false)
    expect(request.headers.get("accept")).toBe("application/json")
    expect(request.init.credentials).toBe("omit")
  })

  it("does the same for a get, and does not call a header factory at all", async () => {
    let factoryCalls = 0
    const { client, requests } = setup("public", { headers: () => { factoryCalls += 1; return { Authorization: "Bearer test-token" } } }, json(row))
    await client.articles.get("r1")
    expect(factoryCalls).toBe(0)
    expect(requests[0]!.headers.has("authorization")).toBe(false)
    expect(requests[0]!.init.credentials).toBe("omit")
  })

  it("still sends them on the same entity's authenticated operations", async () => {
    const { client, requests } = setup("authenticated")
    await client.articles.list()
    expect(requests[0]!.headers.get("authorization")).toBe("Bearer test-token")
    expect(requests[0]!.init.credentials).toBe("include")
  })

  it("refuses a read-consistency class the public route does not accept", async () => {
    const { client, requests } = setup("public")
    await expect(client.articles.list(undefined, { consistency: "strong" })).rejects.toBeInstanceOf(Error)
    expect(requests).toHaveLength(0)
  })
})
