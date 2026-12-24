import { afterEach, describe, expect, it } from "vitest"
import Fastify from "fastify"
import { Hono } from "hono"
import express from "express"
import supertest from "supertest"
import type { ExecutionScopeLabel } from "@xonava/core/execution"
import { createFastifyHandler } from "../../fastify"
import { createHonoHandler } from "../../hono"
import { createExpressHandler } from "../../express"
import { createFetchCrudRouter, createFetchHandler } from "../../fetch"
import { createNextRouteHandler } from "../../next"
import { routePatternOf, type HttpCrudHandlers } from "../frameworkAdapter"

const origin = "https://api.example.test"
const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => { for (const close of cleanup.splice(0)) await close() })

function recorder() {
  const scopes: string[] = []
  const runWithin = <T>(scope: ExecutionScopeLabel, run: () => T): T => { scopes.push(`${scope.kind} ${scope.key}`); return run() }
  return { scopes, runWithin }
}
const ok = () => new Response("ok")

describe("HTTP adapters label each request with its route pattern", () => {
  it("fastify, with the plugin prefix", async () => {
    const { scopes, runWithin } = recorder()
    const app = Fastify()
    cleanup.push(() => app.close())
    app.get("/people/:personId", createFastifyHandler(ok, { origin, runWithin }))
    expect((await app.inject("/people/abc?x=1")).body).toBe("ok")
    expect(scopes).toEqual(["http GET /people/:personId"])
  })

  it("express, under a mount path that holds a value", async () => {
    const { scopes, runWithin } = recorder()
    const app = express()
    const router = express.Router({ mergeParams: true })
    router.get("/:id", createExpressHandler(ok, { origin, runWithin }))
    app.use("/tenants/:tenant/people", router)
    await supertest(app).get("/tenants/acme/people/abc").expect(200)
    expect(scopes).toEqual(["http GET /tenants/:tenant/people/:id"])
  })

  it("hono, fetch and next, from the path and its parameters", async () => {
    const { scopes, runWithin } = recorder()
    const app = new Hono()
    app.get("/people/:personId", createHonoHandler(ok, { runWithin }))
    await app.request(`${origin}/people/abc`)
    await createFetchHandler(ok, { runWithin })(new Request(`${origin}/people/abc`), { id: "abc" })
    await createNextRouteHandler(ok, { runWithin })(new Request(`${origin}/people/abc`), { params: Promise.resolve({ slug: "abc" }) })
    expect(scopes).toEqual(["http GET /people/:personId", "http GET /people/:id", "http GET /people/:slug"])
  })

  it("the fetch CRUD router, by its mount", async () => {
    const { scopes, runWithin } = recorder()
    const handlers: HttpCrudHandlers = { list: ok, detail: ok, create: ok, update: ok, delete: ok }
    const route = createFetchCrudRouter({ "/api/people": handlers }, { runWithin })
    await route(new Request(`${origin}/api/people`))
    await route(new Request(`${origin}/api/people/anything`, { method: "DELETE" }))
    expect(scopes).toEqual(["http GET /api/people", "http DELETE /api/people/:id"])
  })

  it("never names a route after an identifier it cannot place", () => {
    expect(routePatternOf("/v2/users/8f14e45f/files/a%20b/x", { name: "a b" })).toBe("/v2/users/:id/files/:name/x")
    expect(routePatternOf(`/s/${"k".repeat(41)}/%E0%A4%A/abc/def`, { parts: ["abc", "def"], other: 4 })).toBe("/s/:id/:id/:parts/:parts")
  })
})
