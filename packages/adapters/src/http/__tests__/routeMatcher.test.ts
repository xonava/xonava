import { describe, expect, it } from "vitest"
import { createRouteMatcher, routeShape, type MatchedRoute } from "../routeMatcher"

const route = (method: string, path: string): MatchedRoute => ({ method, path, handler: async (_request, context) => Response.json({ hit: `${method} ${path}`, params: await context?.params }) })
const table = createRouteMatcher([
  route("GET", "/tasks"), route("POST", "/tasks"), route("GET", "/tasks/:id"), route("PATCH", "/tasks/:id"), route("GET", "/tasks/open"),
  route("GET", "/tasks/:id/notes/:note"), route("POST", "/tasks/archive/notes"), route("GET", "/"),
], () => ({ requestId: "r-1", correlationId: "c-1" }))
const ask = async (method: string, path: string) => {
  const response = await table(new Request(`https://api.example.com${path}`, { method }))
  const text = await response.text()
  return { status: response.status, allow: response.headers.get("allow"), id: response.headers.get("x-request-id"), body: text === "" ? "" : JSON.parse(text) as Record<string, unknown> }
}

describe("createRouteMatcher", () => {
  it.each([
    ["GET", "/tasks", "GET /tasks", {}],
    ["POST", "/tasks", "POST /tasks", {}],
    ["GET", "/tasks/open", "GET /tasks/open", {}],
    ["GET", "/tasks/7?x=1", "GET /tasks/:id", { id: "7" }],
    // The literal path serves no PATCH, so the parameter route does: "open" is an id there.
    ["PATCH", "/tasks/open", "PATCH /tasks/:id", { id: "open" }],
    // The literal branch ends without a route, so the search goes back.
    ["GET", "/tasks/archive/notes/2", "GET /tasks/:id/notes/:note", { id: "archive", note: "2" }],
    ["GET", "/tasks/a%2Fb%20c", "GET /tasks/:id", { id: "a/b c" }],
    ["GET", "/tasks/__proto__", "GET /tasks/:id", { id: "__proto__" }],
    ["GET", "/", "GET /", {}],
  ])("answers %s %s", async (method, path, hit, params) => {
    expect(await ask(method, path)).toMatchObject({ status: 200, body: { hit, params } })
  })

  it.each([["/task"], ["/tasks/"], ["/tasks//notes/1"], ["/tasks/1/notes"], ["/tasks/1/notes/2/3"], ["/constructor"], ["/Tasks"]])("answers 404 for %s", async (path) => {
    expect(await ask("GET", path)).toEqual({ status: 404, allow: null, id: "r-1", body: { error: "Not found", code: "NOT_FOUND" } })
  })

  it("answers 405 with every method of the path", async () => {
    expect(await ask("PUT", "/tasks/open")).toEqual({ status: 405, allow: "GET, HEAD, PATCH", id: "r-1", body: { error: "Method not allowed", code: "METHOD_NOT_ALLOWED" } })
    expect((await ask("GET", "/tasks/archive/notes")).allow).toBe("POST")
  })

  it("refuses a malformed escape", async () => {
    expect(await ask("GET", "/tasks/%E0%A4%A")).toMatchObject({ status: 400, body: { code: "VALIDATION_ERROR" } })
  })

  it("answers HEAD as GET without a body, also when nothing is there", async () => {
    expect(await ask("HEAD", "/tasks/1")).toMatchObject({ status: 200, body: "" })
    expect(await ask("HEAD", "/nope")).toMatchObject({ status: 404, body: "" })
  })

  it("gives one shape to paths that differ only in a parameter name", () => {
    expect(routeShape({ method: "GET", path: "/a/:id/b" })).toBe(routeShape({ method: "GET", path: "/a/:name/b" }))
    expect(routeShape({ method: "GET", path: "/a/id/b" })).not.toBe(routeShape({ method: "GET", path: "/a/:id/b" }))
    expect(routeShape({ method: "GET", path: "/a" })).not.toBe(routeShape({ method: "POST", path: "/a" }))
  })
})
