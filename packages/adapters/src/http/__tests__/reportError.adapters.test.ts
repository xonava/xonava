import { afterEach, describe, expect, it, vi } from "vitest"
import Fastify from "fastify"
import { Hono } from "hono"
import express from "express"
import supertest from "supertest"
import { ForbiddenError } from "@xonava/core/domain"
import { fastifyCrudPlugin } from "../../fastify"
import { createHonoCrudApp } from "../../hono"
import { createFetchCrudRouter } from "../../fetch"
import { createNextCrudRoutes } from "../../next"
import { createExpressCrudRouter } from "../../express"
import { httpCrudFixture } from "./httpCrudFixture"
import { canonicalRequestNormalization } from "./canonicalRequest"
import type { HttpCrudHandlers } from "../frameworkAdapter"

const origin = "https://api.example.test"
const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => { for (const close of cleanup.splice(0)) await close() })

type Reporter = (error: unknown) => void | PromiseLike<void>
type Send = (method: string, path: string, body?: string, headers?: Record<string, string>) => Promise<{ status: number; text: string }>

async function harness(kind: string, crud: HttpCrudHandlers, reportError: Reporter): Promise<Send> {
  if (kind === "fastify") {
    const app = Fastify()
    cleanup.push(() => app.close())
    await app.register(fastifyCrudPlugin, { prefix: "/api/people", handlers: crud, origin, reportError })
    await app.ready()
    return async (method, path, body, headers) => {
      const res = await app.inject({ method: method as "GET", url: path, ...(body !== undefined ? { payload: body } : {}), ...(headers ? { headers } : {}) })
      return { status: res.statusCode, text: res.body }
    }
  }
  if (kind === "hono") {
    const app = new Hono()
    app.route("/api/people", createHonoCrudApp(crud, { reportError }))
    return async (method, path, body, headers) => {
      const res = await app.request(origin + path, { method, ...(body !== undefined ? { body } : {}), ...(headers ? { headers } : {}) })
      return { status: res.status, text: await res.text() }
    }
  }
  if (kind === "fetch") {
    const route = createFetchCrudRouter({ "/api/people": crud }, { reportError })
    return async (method, path, body, headers) => {
      const res = await route(new Request(origin + path, { method, ...(body !== undefined ? { body } : {}), ...(headers ? { headers } : {}) }))
      return { status: res.status, text: await res.text() }
    }
  }
  if (kind === "next") {
    const routes = createNextCrudRoutes(crud, { reportError })
    return async (method, path, body, headers) => {
      const request = new Request(origin + path, { method, ...(body !== undefined ? { body } : {}), ...(headers ? { headers } : {}) })
      const segments = new URL(request.url).pathname.split("/").slice(3)
      const context = { params: Promise.resolve({ id: segments[0] ?? "" }) }
      const table = (segments[0] === undefined ? routes.collection : routes.item) as Record<string, (r: Request, c: typeof context) => Promise<Response>>
      const res = await table[method]!(request, context)
      return { status: res.status, text: await res.text() }
    }
  }
  const app = express()
  app.use("/api/people", createExpressCrudRouter(crud, { origin, reportError }))
  return async (method, path, body, headers) => {
    const client = supertest(app)
    const call = method === "GET" ? client.get(path) : method === "POST" ? client.post(path) : method === "PATCH" ? client.patch(path) : client.delete(path)
    if (headers) call.set(headers)
    if (body !== undefined) call.send(body)
    const res = await call
    return { status: res.status, text: res.text }
  }
}

const json = { "content-type": "application/json" }
const writeHeaders = (key: string, extra: Record<string, string> = {}) => ({ ...json, "idempotency-key": key, "if-match": "1", ...extra })
const row = { id: "p1", tenantId: "tenant-1", name: "Ada", version: 1 }
type Call = readonly [name: string, method: string, path: string, body: string | undefined, headers: Record<string, string>]
const calls: readonly Call[] = [
  ["list", "GET", "/api/people", undefined, {}],
  ["detail", "GET", "/api/people/p1", undefined, {}],
  ["create", "POST", "/api/people", '{"name":"Ada"}', writeHeaders("k-create")],
  ["update", "PATCH", "/api/people/p1", '{"name":"Grace"}', writeHeaders("k-update")],
  ["delete", "DELETE", "/api/people/p1", undefined, writeHeaders("k-delete")],
]

describe.each(["hono", "fetch", "next", "express", "fastify"])("%s reportError reaches CRUD handlers", (kind) => {
  it.each(calls)("reports a 403 refusal from %s and answers the sanitized envelope", async (_name, method, path, body, headers) => {
    const reportError = vi.fn()
    const { handlers } = httpCrudFixture({ deny: true })
    const res = await (await harness(kind, handlers, reportError))(method, path, body, headers)
    expect(res.status, res.text).toBe(403)
    expect(reportError).toHaveBeenCalledTimes(1)
    expect(reportError.mock.calls[0]![0]).toBeInstanceOf(ForbiddenError)
  })

  it.each(calls)("reports a 401 from %s", async (_name, method, path, body, headers) => {
    const reportError = vi.fn()
    const { handlers } = httpCrudFixture({ requestNormalization: { ...canonicalRequestNormalization(), resolveTrustedSession: async () => undefined } })
    const res = await (await harness(kind, handlers, reportError))(method, path, body, headers)
    expect(res.status, res.text).toBe(401)
    expect(reportError).toHaveBeenCalledTimes(1)
  })

  const failures: ReadonlyArray<readonly [string, "findMany" | "findOneWhere" | "insert" | "updateOneWhereReturning" | "deleteWhere", Call]> = [
    ["list", "findMany", calls[0]!], ["detail", "findOneWhere", calls[1]!], ["create", "insert", calls[2]!],
    ["update", "updateOneWhereReturning", calls[3]!], ["delete", "deleteWhere", calls[4]!],
  ]
  it.each(failures)("reports an unexpected %s failure as a generic 500 without leaking it", async (_name, fn, [, method, path, body, headers]) => {
    const reportError = vi.fn()
    const { handlers, repository, rows } = httpCrudFixture()
    rows.set(row.id, { ...row })
    const failure = new Error("connection to db-internal-7 refused")
    repository[fn].mockRejectedValue(failure)
    const res = await (await harness(kind, handlers, reportError))(method, path, body, headers)
    expect(res.status, res.text).toBe(500)
    expect(JSON.parse(res.text)).toEqual({ error: "Internal Server Error", code: "INTERNAL_SERVER_ERROR" })
    expect(reportError).toHaveBeenCalledWith(failure)
    expect(reportError).toHaveBeenCalledTimes(1)
  })

  it("does not report expected 4xx outcomes (404, 400, 409)", async () => {
    const reportError = vi.fn()
    const { handlers, rows } = httpCrudFixture()
    rows.set(row.id, { ...row })
    const send = await harness(kind, handlers, reportError)
    expect((await send("GET", "/api/people/missing")).status).toBe(404)
    expect((await send("POST", "/api/people", '{"name":1}', writeHeaders("k-bad"))).status).toBe(400)
    expect((await send("PATCH", "/api/people/p1", '{"name":"x"}', writeHeaders("k-stale", { "if-match": "9" }))).status).toBe(409)
    expect(reportError).not.toHaveBeenCalled()
  })

  it.each([
    ["throws", () => { throw new Error("reporter secret detail") }],
    ["rejects", () => Promise.reject(new Error("reporter secret detail"))],
  ] as const)("keeps the response identical when the reporter %s", async (_how, reporter) => {
    const reportError = vi.fn(reporter)
    const denied = httpCrudFixture({ deny: true })
    const broken = httpCrudFixture()
    broken.repository.findMany.mockRejectedValue(new Error("db down"))
    const withReporter = await harness(kind, denied.handlers, reportError)
    const forbidden = await withReporter("POST", "/api/people", '{"name":"Ada"}', writeHeaders("k-1"))
    expect(forbidden.status).toBe(403)
    expect(JSON.parse(forbidden.text)).toEqual({ error: "Forbidden", code: "FORBIDDEN" })
    const failed = await (await harness(kind, broken.handlers, reportError))("GET", "/api/people")
    expect(failed.status).toBe(500)
    expect(JSON.parse(failed.text)).toEqual({ error: "Internal Server Error", code: "INTERNAL_SERVER_ERROR" })
    expect(reportError).toHaveBeenCalledTimes(2)
    expect(forbidden.text + failed.text).not.toContain("secret")
  })
})
