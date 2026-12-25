import type { CompiledRouteBinding, CompiledScopeResolverBinding } from "@xonava/core/bootstrap"
import { createAnonymousPrincipal } from "@xonava/core/domain"
import { createVerifiedScopeResolution } from "@xonava/core/security"
import { describe, expect, it, vi } from "vitest"
import { actionRouteBindings, createActionHttpHandlers } from "../actionRoutes"
import { canonicalRequestNormalization, trustedSession } from "./canonicalRequest"

const scope = { kind: "tenant", tenantId: "t1" } as const
const directory: CompiledScopeResolverBinding = { key: "directory", definitionVersion: 1, allowedTargetKinds: ["tenant"], resolver: { key: "directory", resolve: async () => createVerifiedScopeResolution("directory", scope) } }
const routes = {
  list: { routeKey: "things.list", method: "GET", path: "", params: {}, query: { limit: true, open: true }, successStatus: 200 },
  add: { routeKey: "things.add", method: "POST", path: "", params: {}, query: {}, body: {}, successStatus: 201 },
  edit: { routeKey: "things.edit", method: "PATCH", path: "/{id}", params: { id: true }, query: {}, body: {}, successStatus: 200 },
  close: { routeKey: "things.close", method: "POST", path: "/{id}/close", params: { id: true }, query: {}, successStatus: 200 },
}

function setup(options: { readsBody?: boolean; anonymous?: boolean } = {}) {
  const base = canonicalRequestNormalization(trustedSession(scope))
  const run = vi.fn(async (_action: keyof typeof routes, _input: unknown, _call: unknown) => ({ ok: true }))
  const csrf = vi.fn((_request: Request) => undefined)
  const bindings = Object.fromEntries(Object.entries(actionRouteBindings(routes, { scopeResolution: { kind: "fixed", scope }, basePath: "/things", authorizationPlanKey: "things" }))
    .map(([key, binding]) => [key, options.anonymous === true ? { ...binding, exposure: "public", scopeResolution: { kind: "resolver", resolverKey: "directory", allowedTargetKinds: ["tenant"] }, anonymousPrincipal: { allowed: true, principal: createAnonymousPrincipal() } } as CompiledRouteBinding : binding]))
  const normalization = { ...base, ...(options.anonymous === true ? { resolveTrustedSession: async () => undefined, resolverBindings: new Map([["directory", directory]]) } : {}), routeBindings: { ...base.routeBindings, ...bindings } }
  const handlers = createActionHttpHandlers<keyof typeof routes>("things", routes, run, { normalization, adapterDeps: { assertValidCsrf: csrf, ...(options.readsBody === undefined ? {} : { csrfReadsRequestBody: options.readsBody }) } })
  const send = (method: string, path: string, body?: string) => new Request(`https://app.example/things${path}`, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body }) })
  return { handlers, run, csrf, send }
}

describe("action routes", () => {
  it("turns query text into the numbers and booleans the service takes, and leaves the rest to it", async () => {
    const { handlers, run, send } = setup()
    for (const [text, limit] of [["12", 12], ["12345", "12345"], ["a1", "a1"], ["1a", "1a"]] as const) {
      expect((await handlers.list(send("GET", `?limit=${text}`))).status).toBe(200)
      expect(run).toHaveBeenLastCalledWith("list", { limit }, expect.anything())
    }
    await handlers.list(send("GET", ""))
    expect(run).toHaveBeenLastCalledWith("list", {}, expect.anything())
  })

  it("takes the id from the path only", async () => {
    const { handlers, run, send } = setup()
    expect((await handlers.edit(send("PATCH", "/x1", '{"name":"n"}'), { id: "x1" })).status).toBe(200)
    expect(run).toHaveBeenLastCalledWith("edit", { name: "n", id: "x1" }, expect.anything())
    run.mockClear()
    const refused = await handlers.edit(send("PATCH", "/x1", '{"id":"x2"}'), { id: "x1" })
    expect(refused.status).toBe(400)
    for (const params of [undefined, {}, { id: "" }]) {
      const response = await handlers.close(send("POST", "//close"), params)
      expect(response.status).toBe(400)
    }
    expect(run).not.toHaveBeenCalled()
  })

  it.each(["null", "[]", "1", '"text"'])("refuses the body %s", async (body) => {
    const { handlers, run, send } = setup()
    const response = await handlers.add(send("POST", "", body))
    expect(response.status).toBe(400)
    expect(run).not.toHaveBeenCalled()
  })

  it("hands an absent body on as no fields, and ignores one the route does not declare", async () => {
    const { handlers, run, send } = setup({ readsBody: true })
    expect((await handlers.add(send("POST", ""))).status).toBe(201)
    expect(run).toHaveBeenLastCalledWith("add", {}, expect.anything())
    expect((await handlers.close(send("POST", "/x1/close", '{"name":"n"}'), { id: "x1" })).status).toBe(200)
    expect(run).toHaveBeenLastCalledWith("close", { id: "x1" }, expect.anything())
  })

  it("limits an undeclared body before a CSRF check that reads it", async () => {
    const large = JSON.stringify({ x: "a".repeat(70 * 1024) })
    const reading = setup({ readsBody: true })
    expect((await reading.handlers.close(reading.send("POST", "/x1/close", large), { id: "x1" })).status).toBe(413)
    expect(reading.csrf).not.toHaveBeenCalled()
    const other = setup()
    expect((await other.handlers.close(other.send("POST", "/x1/close", large), { id: "x1" })).status).toBe(200)
  })

  it("refuses an anonymous caller even where a binding admits one", async () => {
    const { handlers, run, send } = setup({ anonymous: true })
    expect((await handlers.list(send("GET", ""))).status).toBe(401)
    expect((await handlers.add(send("POST", "", "{}"))).status).toBe(401)
    expect(run).not.toHaveBeenCalled()
  })
})
