import { describe, expect, it, vi } from "vitest"
import { ValidationError } from "@xonava/core/domain"
import { createNextCrudRoutes, createNextRouteHandler, type NextRouteContext } from ".."
import { resolveAdapterHttpMetadata, type HttpCrudHandlers } from "../../http/frameworkAdapter"

const ORIGIN = "https://api.example.test"
const req = (path: string, method = "GET") => new Request(ORIGIN + path, { method })
const ctx = (params: Record<string, string | string[]>): NextRouteContext => ({ params: Promise.resolve(params) })
const NOT_FOUND = { error: "Not found", code: "NOT_FOUND" }

function crudHandlers(): HttpCrudHandlers {
  return {
    list: vi.fn(() => Response.json({ op: "list" })),
    detail: vi.fn((_request, params) => Response.json({ op: "detail", params })),
    create: vi.fn(() => Response.json({ op: "create" }, { status: 201 })),
    update: vi.fn(async (_request, context) => Response.json({ op: "update", params: await context?.params })),
    delete: vi.fn(async (_request, context) => Response.json({ op: "delete", params: await context?.params })),
  }
}
const all = (h: HttpCrudHandlers) => [h.list, h.detail, h.create, h.update, h.delete] as const

describe("createNextCrudRoutes", () => {
  it("exposes exactly the collection and item method exports", () => {
    const routes = createNextCrudRoutes(crudHandlers())
    expect(Object.keys(routes).sort()).toEqual(["collection", "item"])
    expect(Object.keys(routes.collection).sort()).toEqual(["GET", "POST"])
    expect(Object.keys(routes.item).sort()).toEqual(["DELETE", "GET", "PATCH"])
  })

  it("routes collection requests, with or without a context", async () => {
    const routes = createNextCrudRoutes(crudHandlers())
    const list = await routes.collection.GET(req("/p"), ctx({}))
    expect(list.status).toBe(200)
    expect(await list.json()).toEqual({ op: "list" })
    const created = await routes.collection.POST(req("/p", "POST"))
    expect(created.status).toBe(201)
    expect(await created.json()).toEqual({ op: "create" })
  })

  it("routes item requests with params { id }", async () => {
    const routes = createNextCrudRoutes(crudHandlers())
    expect(await (await routes.item.GET(req("/p/1"), ctx({ id: "1" }))).json()).toEqual({ op: "detail", params: { id: "1" } })
    expect(await (await routes.item.PATCH(req("/p/1", "PATCH"), ctx({ id: "1" }))).json()).toEqual({ op: "update", params: { id: "1" } })
    expect(await (await routes.item.DELETE(req("/p/1", "DELETE"), ctx({ id: "1" }))).json()).toEqual({ op: "delete", params: { id: "1" } })
  })

  it("passes the id Next already decoded straight through and drops unrelated params", async () => {
    const routes = createNextCrudRoutes(crudHandlers())
    expect(await (await routes.item.GET(req("/p/x"), ctx({ id: "a b%20c", other: "z" }))).json()).toEqual({ op: "detail", params: { id: "a b%20c" } })
  })

  it("reads a renamed idParam but still hands handlers params { id }", async () => {
    const routes = createNextCrudRoutes(crudHandlers(), { idParam: "projectId" })
    expect(await (await routes.item.GET(req("/p/9"), ctx({ projectId: "9" }))).json()).toEqual({ op: "detail", params: { id: "9" } })
    expect(await (await routes.item.DELETE(req("/p/9", "DELETE"), ctx({ projectId: "9" }))).json()).toEqual({ op: "delete", params: { id: "9" } })
    const missing = await routes.item.GET(req("/p/9"), ctx({ id: "9" }))
    expect(missing.status).toBe(404)
  })

  it("answers 404 NOT_FOUND JSON, without calling a handler, for a missing, empty, array or no context param", async () => {
    const handlers = crudHandlers()
    const routes = createNextCrudRoutes(handlers)
    const contexts: Array<NextRouteContext | undefined> = [ctx({}), ctx({ id: [] }), ctx({ id: ["a"] }), ctx({ id: ["a", "b"] }), ctx({ id: "" }), ctx({ other: "x" }), undefined]
    for (const method of ["GET", "PATCH", "DELETE"] as const) {
      for (const context of contexts) {
        const response = await routes.item[method](req("/p/x", method), context)
        expect(response.status).toBe(404)
        expect(await response.json()).toEqual(NOT_FOUND)
        expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8")
        expect(response.headers.get("cache-control")).toBe("no-store")
      }
    }
    for (const handler of all(handlers)) expect(handler).not.toHaveBeenCalled()
  })

  it("answers through the shared error handler when the params promise rejects", async () => {
    const reportError = vi.fn()
    const handlers = crudHandlers()
    const routes = createNextCrudRoutes(handlers, { reportError })
    const response = await routes.item.GET(req("/p/1"), { params: Promise.reject(new Error("params boom")) })
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: "Internal Server Error", code: "INTERNAL_SERVER_ERROR" })
    expect(reportError).toHaveBeenCalledOnce()
    expect(handlers.detail).not.toHaveBeenCalled()
  })

  it("maps handler errors through the shared error handler", async () => {
    const reportError = vi.fn()
    const routes = createNextCrudRoutes({
      ...crudHandlers(),
      list: () => { throw new ValidationError("bad") },
      create: async () => { throw new Error("secret") },
      detail: () => { throw new ValidationError("bad id") },
    }, { reportError })
    expect((await routes.collection.GET(req("/p"))).status).toBe(400)
    const plain = await routes.collection.POST(req("/p", "POST"))
    expect(plain.status).toBe(500)
    expect(await plain.json()).toEqual({ error: "Internal Server Error", code: "INTERNAL_SERVER_ERROR" })
    expect(reportError).toHaveBeenCalledOnce()
    expect((await routes.item.GET(req("/p/1"), ctx({ id: "1" }))).status).toBe(400)
  })

  it("applies resolveHttpMetadata on collection and item routes", async () => {
    const seen: unknown[] = []
    const handlers: HttpCrudHandlers = {
      ...crudHandlers(),
      list: request => { seen.push(resolveAdapterHttpMetadata(request)); return new Response("ok") },
      detail: request => { seen.push(resolveAdapterHttpMetadata(request)); return new Response("ok") },
    }
    const routes = createNextCrudRoutes(handlers, { resolveHttpMetadata: () => ({ peerAddress: "10.1.1.1" }) })
    await routes.collection.GET(req("/p"))
    await routes.item.GET(req("/p/1"), ctx({ id: "1" }))
    expect(seen).toEqual([{ peerAddress: "10.1.1.1" }, { peerAddress: "10.1.1.1" }])
  })
})

describe("createNextRouteHandler", () => {
  const echo = async (_request: Request, context?: { params?: Promise<unknown> }) => Response.json({ params: await context?.params })

  it("passes the request and awaited string params to the handler", async () => {
    const handler = vi.fn(echo)
    const request = req("/x")
    const response = await createNextRouteHandler(handler)(request, ctx({ id: "5", slug: "s" }))
    expect(await response.json()).toEqual({ params: { id: "5", slug: "s" } })
    expect(handler.mock.calls[0]![0]).toBe(request)
  })

  it("passes no params when there is no context and drops catch-all array params", async () => {
    expect(await (await createNextRouteHandler(echo)(req("/x"))).json()).toEqual({ params: {} })
    expect(await (await createNextRouteHandler(echo)(req("/x"), ctx({ rest: ["a", "b"], id: "1" }))).json()).toEqual({ params: { id: "1" } })
  })

  it("does not resolve metadata without a resolver, and stores it with one", async () => {
    const plain = req("/x")
    await createNextRouteHandler(() => new Response("ok"))(plain)
    expect(resolveAdapterHttpMetadata(plain)).toBeUndefined()
    const resolved = req("/x")
    const resolveHttpMetadata = vi.fn(() => ({ peerAddress: "127.0.0.1" }))
    await createNextRouteHandler(() => new Response("ok"), { resolveHttpMetadata })(resolved)
    expect(resolveHttpMetadata).toHaveBeenCalledWith(resolved)
    expect(resolveAdapterHttpMetadata(resolved)).toEqual({ peerAddress: "127.0.0.1" })
  })

  it("answers 500 and reports when metadata resolution throws, without calling the handler", async () => {
    const reportError = vi.fn()
    const handler = vi.fn(() => new Response("must not run"))
    const response = await createNextRouteHandler(handler, { reportError, resolveHttpMetadata: () => { throw new Error("boom") } })(req("/x"))
    expect(response.status).toBe(500)
    expect(handler).not.toHaveBeenCalled()
    expect(reportError).toHaveBeenCalledOnce()
  })

  it("answers 500 when the params promise rejects", async () => {
    const handler = vi.fn(() => new Response("must not run"))
    const response = await createNextRouteHandler(handler)(req("/x"), { params: Promise.reject(new Error("nope")) })
    expect(response.status).toBe(500)
    expect(handler).not.toHaveBeenCalled()
  })

  it("maps a ValidationError to 400 and a plain Error to 500", async () => {
    const reportError = vi.fn()
    expect((await createNextRouteHandler(() => { throw new ValidationError("x") }, { reportError })(req("/x"))).status).toBe(400)
    expect((await createNextRouteHandler(async () => { throw new Error("x") }, { reportError })(req("/x"))).status).toBe(500)
    expect(reportError).toHaveBeenCalledOnce()
  })
})
