import { describe, expect, it, vi } from "vitest"
import { ValidationError } from "@xonava/core/domain"
import { createFetchCrudRouter, createFetchHandler } from ".."
import { resolveAdapterHttpMetadata, type HttpCrudHandlers } from "../../http/frameworkAdapter"

const ORIGIN = "https://api.example.test"

function crudHandlers() {
  const calls: Array<{ op: string; params?: unknown }> = []
  const handlers: HttpCrudHandlers = {
    list: vi.fn(() => { calls.push({ op: "list" }); return Response.json({ op: "list" }) }),
    detail: vi.fn((_request, params) => { calls.push({ op: "detail", params }); return Response.json({ op: "detail", params }) }),
    create: vi.fn(() => { calls.push({ op: "create" }); return Response.json({ op: "create" }, { status: 201 }) }),
    update: vi.fn(async (_request, context) => { const params = await context?.params; calls.push({ op: "update", params }); return Response.json({ op: "update", params }) }),
    delete: vi.fn(async (_request, context) => { const params = await context?.params; calls.push({ op: "delete", params }); return Response.json({ op: "delete", params }) }),
  }
  return { handlers, calls }
}
const all = (h: HttpCrudHandlers) => [h.list, h.detail, h.create, h.update, h.delete] as const
const req = (path: string, method = "GET") => new Request(ORIGIN + path, { method })
const NOT_FOUND = { error: "Not found", code: "NOT_FOUND" }

describe("createFetchCrudRouter mount validation", () => {
  const { handlers } = crudHandlers()
  it.each([
    ["projects", /must start with "\/"/],
    ["", /must start with "\/"/],
    ["/", /must not end with "\/"/],
    ["/projects/", /must not end with "\/"/],
    ["/a//b", /must not contain "\/\/"/],
    ["/a?x=1", /must not contain "\?" or "#"/],
    ["/a#frag", /must not contain "\?" or "#"/],
  ])("rejects the mount %j with a TypeError", (mount, message) => {
    expect(() => createFetchCrudRouter({ [mount]: handlers })).toThrow(TypeError)
    expect(() => createFetchCrudRouter({ [mount]: handlers })).toThrow(message)
  })

  it("rejects a mount that is a segment-boundary prefix of another, in either key order", () => {
    expect(() => createFetchCrudRouter({ "/a": handlers, "/a/b": handlers })).toThrow(TypeError)
    expect(() => createFetchCrudRouter({ "/a/b": handlers, "/a": handlers })).toThrow(/"\/a" must not be a path prefix of "\/a\/b"/)
  })

  it("accepts mounts that only share a string prefix, nested paths and an empty resource map", () => {
    expect(() => createFetchCrudRouter({ "/a": handlers, "/ab": handlers, "/a-b/c": handlers, "/x/y": handlers })).not.toThrow()
    expect(() => createFetchCrudRouter({})).not.toThrow()
  })
})

describe("createFetchCrudRouter routing", () => {
  it("routes collection and item requests to the matching handler with the decoded id", async () => {
    const { handlers, calls } = crudHandlers()
    const route = createFetchCrudRouter({ "/projects": handlers })
    for (const [method, path, expected] of [
      ["GET", "/projects", { op: "list" }], ["GET", "/projects/", { op: "list" }],
      ["POST", "/projects", { op: "create" }], ["POST", "/projects/", { op: "create" }],
      ["GET", "/projects/p1", { op: "detail", params: { id: "p1" } }],
      ["PATCH", "/projects/p1", { op: "update", params: { id: "p1" } }],
      ["DELETE", "/projects/p1", { op: "delete", params: { id: "p1" } }],
    ] as const) {
      const response = await route(req(path, method))
      expect(response.status).toBe(method === "POST" ? 201 : 200)
      expect(await response.json()).toEqual(expected)
    }
    expect(calls.map(call => call.op)).toEqual(["list", "list", "create", "create", "detail", "update", "delete"])
  })

  it("percent-decodes the id before it reaches the handler", async () => {
    const { handlers } = crudHandlers()
    const route = createFetchCrudRouter({ "/projects": handlers })
    expect(await (await route(req("/projects/a%20b%2Fc%C3%A9"))).json()).toEqual({ op: "detail", params: { id: "a b/cé" } })
    expect(await (await route(req("/projects/a%20b", "PATCH"))).json()).toEqual({ op: "update", params: { id: "a b" } })
  })

  it("answers a malformed percent-encoding with 400 BAD_REQUEST JSON and never calls a handler", async () => {
    const { handlers } = crudHandlers()
    const route = createFetchCrudRouter({ "/projects": handlers })
    for (const method of ["GET", "PATCH", "DELETE"]) {
      const response = await route(req("/projects/%E0%A4%A", method))
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({ error: "Bad request", code: "BAD_REQUEST" })
      expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8")
    }
    for (const handler of all(handlers)) expect(handler).not.toHaveBeenCalled()
  })

  it("answers an unknown path with 404 NOT_FOUND JSON and the shared headers", async () => {
    const { handlers } = crudHandlers()
    const route = createFetchCrudRouter({ "/projects": handlers })
    for (const path of ["/", "/other", "/projectsx", "/project", "/projects/a/b", "/projects/a/", "/projects//", "/projects//a", "/x/projects"]) {
      const response = await route(req(path))
      expect(response.status, path).toBe(404)
      expect(await response.json(), path).toEqual(NOT_FOUND)
      expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8")
      expect(response.headers.get("cache-control")).toBe("no-store")
      expect(response.headers.has("allow")).toBe(false)
    }
    for (const handler of all(handlers)) expect(handler).not.toHaveBeenCalled()
  })

  it("answers an empty router with 404 for everything", async () => {
    const response = await createFetchCrudRouter({})(req("/anything"))
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual(NOT_FOUND)
  })

  it("answers a wrong method with 405 and the exact Allow header per path kind", async () => {
    const { handlers } = crudHandlers()
    const route = createFetchCrudRouter({ "/projects": handlers })
    for (const [path, method, allow] of [
      ["/projects", "PUT", "GET, HEAD, POST"], ["/projects/", "DELETE", "GET, HEAD, POST"], ["/projects", "PATCH", "GET, HEAD, POST"],
      ["/projects/p1", "POST", "GET, HEAD, PATCH, DELETE"], ["/projects/p1", "PUT", "GET, HEAD, PATCH, DELETE"], ["/projects/p1", "OPTIONS", "GET, HEAD, PATCH, DELETE"],
    ] as const) {
      const response = await route(req(path, method))
      expect(response.status, `${method} ${path}`).toBe(405)
      expect(response.headers.get("allow")).toBe(allow)
      expect(await response.json()).toEqual({ error: "Method not allowed", code: "METHOD_NOT_ALLOWED" })
      expect(response.headers.get("cache-control")).toBe("no-store")
    }
    for (const handler of all(handlers)) expect(handler).not.toHaveBeenCalled()
  })

  it("answers 405 before judging the id encoding", async () => {
    const { handlers } = crudHandlers()
    const response = await createFetchCrudRouter({ "/projects": handlers })(req("/projects/%E0%A4%A", "POST"))
    expect(response.status).toBe(405)
  })

  it("matches on the pathname only and ignores the query string", async () => {
    const { handlers } = crudHandlers()
    const route = createFetchCrudRouter({ "/projects": handlers })
    expect(await (await route(req("/projects?x=/y/z"))).json()).toEqual({ op: "list" })
    expect(await (await route(req("/projects/?a=b"))).json()).toEqual({ op: "list" })
    expect(await (await route(req("/projects/p1?next=/a/b&x=%E0"))).json()).toEqual({ op: "detail", params: { id: "p1" } })
    const miss = await route(req("/other?path=/projects"))
    expect(miss.status).toBe(404)
  })

  it("keeps mounts apart at segment boundaries and serves multiple and nested mounts independently", async () => {
    const a = crudHandlers()
    const ab = crudHandlers()
    const nested = crudHandlers()
    const route = createFetchCrudRouter({ "/a": a.handlers, "/ab": ab.handlers, "/api/v1/things": nested.handlers })
    expect(await (await route(req("/a"))).json()).toEqual({ op: "list" })
    expect(a.calls).toHaveLength(1)
    expect(ab.calls).toHaveLength(0)
    expect(await (await route(req("/ab/x"))).json()).toEqual({ op: "detail", params: { id: "x" } })
    expect(ab.calls).toHaveLength(1)
    expect(a.calls).toHaveLength(1)
    expect((await route(req("/a/x"))).status).toBe(200)
    expect(a.calls.map(call => call.op)).toEqual(["list", "detail"])
    expect((await route(req("/abc"))).status).toBe(404)
    expect(await (await route(req("/api/v1/things/7", "DELETE"))).json()).toEqual({ op: "delete", params: { id: "7" } })
    expect((await route(req("/api/v1"))).status).toBe(404)
    expect((await route(req("/api/v1/things/7/x"))).status).toBe(404)
  })

  it("answers HEAD with the GET handler's status and headers and no body", async () => {
    const { handlers, calls } = crudHandlers()
    const route = createFetchCrudRouter({ "/p": handlers })
    const collection = await route(req("/p", "HEAD"))
    expect(collection.status).toBe(200)
    expect(collection.headers.get("content-type")).toBe("application/json")
    expect(collection.body).toBeNull()
    const item = await route(req("/p/a%20b", "HEAD"))
    expect(item.status).toBe(200)
    expect(item.body).toBeNull()
    expect(calls).toEqual([{ op: "list" }, { op: "detail", params: { id: "a b" } }])
    const created = await createFetchCrudRouter({ "/p": { ...handlers, list: vi.fn(() => new Response("x", { status: 203, statusText: "Partial", headers: { "x-k": "v" } })) } })(req("/p", "HEAD"))
    expect([created.status, created.statusText, created.headers.get("x-k"), created.body]).toEqual([203, "Partial", "v", null])
  })

  it("answers HEAD when the GET response has no body", async () => {
    const { handlers } = crudHandlers()
    const route = createFetchCrudRouter({ "/p": { ...handlers, list: vi.fn(() => new Response(null, { status: 204, headers: { etag: "e1" } })) } })
    const response = await route(req("/p", "HEAD"))
    expect([response.status, response.headers.get("etag"), response.body]).toEqual([204, "e1", null])
  })

  it("keeps the body of a GET response", async () => {
    const { handlers } = crudHandlers()
    expect(await (await createFetchCrudRouter({ "/p": handlers })(req("/p"))).json()).toEqual({ op: "list" })
  })

  it("passes the original Request object to the handler", async () => {
    const { handlers } = crudHandlers()
    const request = req("/p")
    await createFetchCrudRouter({ "/p": handlers })(request)
    expect(vi.mocked(handlers.list).mock.calls[0]![0]).toBe(request)
  })

  it("maps handler errors through the shared error handler and reports unexpected ones", async () => {
    const reportError = vi.fn()
    const { handlers } = crudHandlers()
    const failing: HttpCrudHandlers = {
      ...handlers,
      list: () => { throw new ValidationError("bad input") },
      create: () => { throw new Error("secret detail") },
      detail: async () => { throw new Error("async secret") },
    }
    const route = createFetchCrudRouter({ "/p": failing }, { reportError })
    const validation = await route(req("/p"))
    expect(validation.status).toBe(400)
    expect(((await validation.json()) as { code: string }).code).toBe("VALIDATION_ERROR")
    expect(reportError).not.toHaveBeenCalled()
    const plain = await route(req("/p", "POST"))
    expect(plain.status).toBe(500)
    expect(await plain.json()).toEqual({ error: "Internal Server Error", code: "INTERNAL_SERVER_ERROR" })
    expect(reportError).toHaveBeenCalledOnce()
    expect((await route(req("/p/1"))).status).toBe(500)
    expect(reportError).toHaveBeenCalledTimes(2)
  })

  it("applies resolveHttpMetadata to every routed request", async () => {
    const seen: unknown[] = []
    const handlers: HttpCrudHandlers = { ...crudHandlers().handlers, list: request => { seen.push(resolveAdapterHttpMetadata(request)); return new Response("ok") } }
    const resolveHttpMetadata = vi.fn(() => ({ peerAddress: "10.0.0.9" }))
    const request = req("/p")
    await createFetchCrudRouter({ "/p": handlers }, { resolveHttpMetadata })(request)
    expect(resolveHttpMetadata).toHaveBeenCalledWith(request)
    expect(seen).toEqual([{ peerAddress: "10.0.0.9" }])
  })
})

describe("createFetchHandler", () => {
  const echo = async (_request: Request, context?: { params?: Promise<unknown> }) => Response.json({ params: await context?.params })

  it("passes the request and params to the handler through context.params", async () => {
    const handler = vi.fn(echo)
    const request = req("/x")
    const response = await createFetchHandler(handler)(request, { id: "7" })
    expect(await response.json()).toEqual({ params: { id: "7" } })
    expect(handler.mock.calls[0]![0]).toBe(request)
  })

  it("defaults params to an empty object", async () => {
    expect(await (await createFetchHandler(echo)(req("/x"))).json()).toEqual({ params: {} })
  })

  it("does not resolve metadata when no resolver is configured", async () => {
    const request = req("/x")
    await createFetchHandler(() => new Response("ok"))(request)
    expect(resolveAdapterHttpMetadata(request)).toBeUndefined()
  })

  it("stores the resolved metadata on the request", async () => {
    const request = req("/x")
    await createFetchHandler(() => new Response("ok"), { resolveHttpMetadata: () => ({ peerAddress: "127.0.0.1" }) })(request)
    expect(resolveAdapterHttpMetadata(request)).toEqual({ peerAddress: "127.0.0.1" })
  })

  it("answers 500 and reports when resolving metadata throws, without calling the handler", async () => {
    const reportError = vi.fn()
    const handler = vi.fn(() => new Response("must not run"))
    const response = await createFetchHandler(handler, { reportError, resolveHttpMetadata: () => { throw new Error("metadata boom") } })(req("/x"))
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: "Internal Server Error", code: "INTERNAL_SERVER_ERROR" })
    expect(handler).not.toHaveBeenCalled()
    expect(reportError).toHaveBeenCalledOnce()
  })

  it("maps a ValidationError to 400 and a plain Error to 500 via the shared handler", async () => {
    const reportError = vi.fn()
    const validation = await createFetchHandler(() => { throw new ValidationError("nope") }, { reportError })(req("/x"))
    expect(validation.status).toBe(400)
    const plain = await createFetchHandler(async () => { throw new Error("boom") }, { reportError })(req("/x"))
    expect(plain.status).toBe(500)
    expect(reportError).toHaveBeenCalledOnce()
  })
})
