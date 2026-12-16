import { describe, expect, it } from "vitest"
import express from "express"
import Fastify from "fastify"
import supertest from "supertest"
import { Hono } from "hono"
import type { OpenApiDocument } from "../openapi/types"
import type { ApiDocsAccess } from "../http/apiDocs"
import { createExpressApiDocsRouter } from "../express"
import { fastifyApiDocsPlugin } from "../fastify"
import { createFetchApiDocsHandler } from "../fetch"
import { createHonoApiDocsApp } from "../hono"
import { createNextApiDocsRoutes } from "../next"

const origin = "https://api.example.test"
const document = {
  openapi: "3.1.0",
  info: { title: "Shop", version: "1.0.0" },
  paths: { "/orders": { get: { operationId: "orders.list", responses: { "200": { description: "ok" } } } } },
  components: { schemas: {} },
} as unknown as OpenApiDocument

interface Seen { status: number; headers: Record<string, string>; body: string }
type Fetcher = (path: string, init?: { method?: string; cookie?: string }) => Promise<Seen>

const HEADERS = ["content-type", "content-security-policy", "x-content-type-options", "cache-control", "referrer-policy", "x-frame-options", "cross-origin-resource-policy"]

async function fromResponse(response: Response): Promise<Seen> {
  return { status: response.status, headers: Object.fromEntries(HEADERS.map((name) => [name, response.headers.get(name) ?? ""])), body: await response.text() }
}

function request(path: string, init: { method?: string; cookie?: string } = {}): Request {
  return new Request(`${origin}${path}`, { method: init.method ?? "GET", headers: init.cookie ? { cookie: init.cookie } : {} })
}

const adapters: Record<string, (access: ApiDocsAccess) => Fetcher> = {
  fetch: (access) => {
    const handler = createFetchApiDocsHandler({ document, access })
    return async (path, init) => fromResponse(await handler(request(path, init)))
  },
  hono: (access) => {
    const app = new Hono()
    app.route("/docs", createHonoApiDocsApp({ document, access }))
    return async (path, init) => fromResponse(await app.fetch(request(path, init)))
  },
  express: (access) => {
    const app = express()
    app.use("/docs", createExpressApiDocsRouter({ origin, document, access }))
    return async (path, init) => {
      let call = supertest(app)[(init?.method ?? "GET").toLowerCase() as "get" | "head"](path)
      if (init?.cookie) call = call.set("cookie", init.cookie)
      const res = await call
      return { status: res.status, headers: Object.fromEntries(HEADERS.map((name) => [name, String(res.headers[name] ?? "")])), body: res.text ?? "" }
    }
  },
  fastify: (access) => {
    const app = Fastify()
    void app.register(fastifyApiDocsPlugin, { prefix: "/docs", origin, document, access })
    return async (path, init) => {
      const res = await app.inject({ method: (init?.method ?? "GET") as "GET", url: path, headers: init?.cookie ? { cookie: init.cookie } : {} })
      return { status: res.statusCode, headers: Object.fromEntries(HEADERS.map((name) => [name, String(res.headers[name] ?? "")])), body: res.body }
    }
  },
  next: (access) => {
    const docs = createNextApiDocsRoutes({ document, access })
    return async (path, init) => {
      const target = path.replace(/\/+$/, "")
      const route = target === "/docs" ? docs.page : target === "/docs/openapi.json" ? docs.json : undefined
      if (!route) return { status: 404, headers: {}, body: "" }
      return fromResponse(await route.GET(request(path, init)))
    }
  },
}

describe.each(Object.keys(adapters))("served API docs through the %s adapter", (name) => {
  const mount = adapters[name]!

  it("serves the page and the document with the same safe headers, behind the API's authentication", async () => {
    const seen: Array<string | null> = []
    const get = mount({ authenticate: (req) => { seen.push(req.headers.get("cookie")); return req.headers.get("cookie") === "sid=ok" } })
    const denied = await get("/docs/openapi.json")
    expect(denied.status).toBe(401)
    expect(JSON.parse(denied.body)).toMatchObject({ code: "UNAUTHORIZED" })
    expect(denied.body).not.toContain("orders")
    expect((await get("/docs", { cookie: "sid=bad" })).status).toBe(401)
    const json = await get("/docs/openapi.json", { cookie: "sid=ok" })
    expect(json.status).toBe(200)
    expect(JSON.parse(json.body)).toEqual(document)
    expect(json.headers["content-type"]).toBe("application/json; charset=utf-8")
    expect(json.headers["x-content-type-options"]).toBe("nosniff")
    expect(json.headers["cache-control"]).toBe("no-store")
    const page = await get("/docs", { cookie: "sid=ok" })
    expect(page.status).toBe(200)
    expect(page.headers["content-type"]).toBe("text/html; charset=utf-8")
    expect(page.headers["content-security-policy"]).toContain("default-src 'none'")
    expect(page.body).toContain("orders.list")
    expect(page.body).toContain('href="/docs/openapi.json"')
    expect(seen).toContain("sid=ok")
  })

  it("serves publicly only when the application says so", async () => {
    const get = mount({ public: true })
    expect((await get("/docs/openapi.json")).status).toBe(200)
    expect((await get("/docs")).status).toBe(200)
  })

  it("answers HEAD without a body", async () => {
    const head = await mount({ public: true })("/docs/openapi.json", { method: "HEAD" })
    expect(head.status).toBe(200)
    expect(head.body).toBe("")
  })

  it("does not serve anything off its routes", async () => {
    const get = mount({ public: true })
    expect((await get("/docs/other")).status).toBe(404)
    expect((await get("/orders")).status).toBe(404)
  })
})

describe("every adapter answers alike", () => {
  it("returns the same status, headers and body for the same requests", async () => {
    const scenarios: Array<[string, { cookie?: string }]> = [["/docs", {}], ["/docs/openapi.json", {}], ["/docs", { cookie: "sid=ok" }], ["/docs/openapi.json", { cookie: "sid=ok" }]]
    const authenticate = (req: Request) => req.headers.get("cookie") === "sid=ok"
    const results = new Map<string, Seen[]>()
    for (const [name, mount] of Object.entries(adapters)) {
      const get = mount({ authenticate })
      const seen: Seen[] = []
      for (const [path, init] of scenarios) seen.push(await get(path, init))
      results.set(name, seen)
    }
    const [first, ...rest] = [...results.values()]
    for (const other of rest) expect(other).toEqual(first)
  })
})

describe("opt-in and configuration", () => {
  it("every adapter refuses to build docs without an explicit access", () => {
    const bad = { document } as never
    expect(() => createFetchApiDocsHandler(bad)).toThrow()
    expect(() => createHonoApiDocsApp(bad)).toThrow()
    expect(() => createExpressApiDocsRouter({ origin, document } as never)).toThrow()
    expect(() => createNextApiDocsRoutes(bad)).toThrow()
  })

  it("fastify refuses without an access when the plugin is loaded", async () => {
    const app = Fastify()
    void app.register(fastifyApiDocsPlugin, { origin, document } as never)
    await expect(app.ready()).rejects.toThrow()
  })

  it("the fetch handler validates its mount", () => {
    for (const mount of ["docs", "/docs/", "/a//b", "/d?x"]) expect(() => createFetchApiDocsHandler({ document, access: { public: true }, mount })).toThrow(TypeError)
    const handler = createFetchApiDocsHandler({ document, access: { public: true }, mount: "/internal/docs" })
    return expect(handler(request("/internal/docs/openapi.json")).then((response) => response.status)).resolves.toBe(200)
  })
})
