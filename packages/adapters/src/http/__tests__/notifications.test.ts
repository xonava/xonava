import { describe, expect, it } from "vitest"
import { encodeExecutionScopeId } from "@xonava/core/domain"
import { createInMemoryNotificationStore, createNotifications, defineNotification, NOTIFICATION_ACTIONS, notificationId, notificationOperationKey, type NotificationAction } from "@xonava/core/notifications"
import { validateJsonSchema } from "@xonava/core/serialization"
import { z } from "zod"
import { compileContractSchema, generateOpenApiDocument } from "../../openapi"
import { createNotificationHttpHandlers, notificationRouteBindings, notificationRouteContracts } from "../notifications"
import { canonicalRequestNormalization, trustedSession } from "./canonicalRequest"
import { unrelatedKeySession } from "./restrictedKey"

const scope = { kind: "tenant", tenantId: "t1" } as const
const scopeId = encodeExecutionScopeId(scope)
const idAt = (minute: number) => notificationId(new Date(Date.UTC(2030, 0, 1, 0, minute)), "a")

async function setup(options: { csrf?: () => void; session?: ReturnType<typeof trustedSession>; recipients?: readonly string[] } = {}) {
  const store = createInMemoryNotificationStore()
  const base = canonicalRequestNormalization(options.session ?? trustedSession(scope))
  const session = options.session ?? trustedSession(scope)
  const recipient = (session as { identity?: { subject: { id: string } } }).identity?.subject.id ?? "user-1"
  const notifications = createNotifications({ definitions: [defineNotification({ type: "note", version: 1, payload: z.object({ n: z.number() }), channels: { inbox: "on" } })], store })
  const handlers = createNotificationHttpHandlers({
    notifications,
    normalization: { ...base, routeBindings: { ...base.routeBindings, ...notificationRouteBindings({ scopeResolution: { kind: "fixed", scope } }) } },
    adapterDeps: { assertValidCsrf: options.csrf ?? (() => undefined) },
  })
  const add = (minute: number, recipientId = recipient) => store.insert([{
    id: idAt(minute) + (recipientId === recipient ? "" : "z"), scopeId, tenantId: "t1", recipientId, type: "note", payloadVersion: 1, payload: `{"n":${minute}}`, subjectType: "order", subjectId: "o1", dedupeKey: `k${minute}`,
    folder: "inbox", unread: true, createdAt: "2030-01-01T00:00:00.000Z", readAt: null, expiresAt: "2031-01-01T00:00:00.000Z",
  }])
  const request = (method: string, path: string, body?: unknown) => new Request(`https://app.example/notifications${path}`, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) })
  return { handlers, request, add, store }
}

describe("notification HTTP routes", () => {
  it("answers every action as its contract says", async () => {
    const { handlers, request, add } = await setup()
    for (const minute of [1, 2, 3]) await add(minute)
    await add(4, "someone-else")
    const contracts = notificationRouteContracts()
    const call = async (action: NotificationAction, response: Response) => {
      const body: unknown = await response.json()
      expect(response.status, action).toBe(200)
      expect(response.headers.get("x-request-id")).toBeTruthy()
      expect(validateJsonSchema(compileContractSchema(contracts[action].output, action) as never, body, { resolve: () => undefined }), action).toEqual([])
      return body as never
    }
    const list = await call("list", await handlers.list(request("GET", "?limit=2&unread=true"))) as { rows: { id: string; payload: unknown }[]; nextCursor: string }
    expect(list.rows.map((row) => row.payload)).toEqual([{ n: 3 }, { n: 2 }])
    expect((await call("list", await handlers.list(request("GET", `?after=${list.nextCursor}`))) as { rows: unknown[] }).rows).toHaveLength(1)
    expect(await call("unread-count", await handlers["unread-count"](request("GET", "/unread-count")))).toEqual({ count: 3, more: false })
    expect(await call("read", await handlers.read(request("POST", `/${idAt(3)}/read`), { id: idAt(3) }))).toEqual({ id: idAt(3) })
    expect(await call("archive", await handlers.archive(request("POST", `/${idAt(3)}/archive`), { id: idAt(3) }))).toEqual({ id: idAt(3) })
    expect((await call("list", await handlers.list(request("GET", "?archived=true"))) as { rows: unknown[] }).rows).toHaveLength(1)
    expect((await call("list", await handlers.list(request("GET", "?archived=false"))) as { rows: unknown[] }).rows).toHaveLength(2)
    expect(await call("read-all", await handlers["read-all"](request("POST", "/read-all", { upTo: idAt(1) })))).toEqual({ marked: 1, complete: true })
    expect(await call("preferences.set", await handlers["preferences.set"](request("PUT", "/preferences", { type: "note", channel: "inbox", enabled: false })))).toEqual({ type: "note", channel: "inbox", enabled: false, mandatory: false })
    expect(await call("preferences.list", await handlers["preferences.list"](request("GET", "/preferences")))).toEqual({ rows: [{ type: "note", channel: "inbox", enabled: false, mandatory: false }] })
  })

  it("answers 404 for another person's id and changes nothing", async () => {
    const { handlers, request, add, store } = await setup()
    await add(4, "someone-else")
    const id = `${idAt(4)}z`
    for (const action of ["read", "archive"] as const) expect((await handlers[action](request("POST", `/${id}/${action}`), { id })).status).toBe(404)
    expect(await store.get(scopeId, id)).toMatchObject({ unread: true, folder: "inbox" })
  })

  it.each<[string, (h: Awaited<ReturnType<typeof setup>>) => Promise<Response>]>([
    ["a recipient in the query", ({ handlers, request }) => handlers.list(request("GET", "?recipientId=u2"))],
    ["a parameter given twice", ({ handlers, request }) => handlers.list(request("GET", "?limit=1&limit=2"))],
    ["a limit that is no number", ({ handlers, request }) => handlers.list(request("GET", "?limit=all"))],
    ["a flag that is no boolean", ({ handlers, request }) => handlers.list(request("GET", "?unread=1"))],
    ["a cursor that is no id", ({ handlers, request }) => handlers.list(request("GET", "?after=x"))],
    ["a missing id", ({ handlers, request }) => handlers.read(request("POST", "//read"))],
    ["a body that is a list", ({ handlers, request }) => handlers["read-all"](request("POST", "/read-all", []))],
    ["no body", ({ handlers, request }) => handlers["read-all"](request("POST", "/read-all"))],
    ["an unknown field in the body", ({ handlers, request }) => handlers["preferences.set"](request("PUT", "/preferences", { type: "note", channel: "inbox", enabled: true, scopeId: "x" }))],
  ])("refuses %s", async (_name, call) => {
    expect((await call(await setup())).status).toBe(400)
  })

  it("checks CSRF on writes only", async () => {
    const { handlers, request, add, store } = await setup({ csrf: () => { throw new Error("csrf") } })
    await add(1)
    expect((await handlers.list(request("GET", ""))).status).toBe(200)
    expect((await handlers.read(request("POST", "/x/read"), { id: idAt(1) })).status).toBeGreaterThanOrEqual(400)
    expect(await store.get(scopeId, idAt(1))).toMatchObject({ unread: true })
  })

  it("holds an API key to its scopes on every action", async () => {
    const { handlers, request } = await setup({ session: await unrelatedKeySession(scope) as never })
    const contracts = notificationRouteContracts()
    for (const action of NOTIFICATION_ACTIONS) {
      const method = contracts[action].method
      expect((await handlers[action](request(method, "/x", method === "GET" ? undefined : {}), { id: idAt(1) })).status, action).toBe(403)
    }
  })

  it("declares one route per action, in the bindings and in OpenAPI", () => {
    const bindings = notificationRouteBindings({ scopeResolution: { kind: "fixed", scope }, basePath: "/me/notifications" })
    expect(Object.keys(bindings).sort()).toEqual(NOTIFICATION_ACTIONS.map(notificationOperationKey).sort())
    expect(bindings["xonava.notifications.list"]).toMatchObject({ method: "GET", pathTemplate: "/me/notifications", mutation: { allowed: false }, exposure: "authenticated", authorizationPlanKey: "xonava.notifications" })
    expect(bindings["xonava.notifications.read"]).toMatchObject({ method: "POST", pathTemplate: "/me/notifications/:id/read", mutation: { allowed: true } })
    const document = generateOpenApiDocument({ resources: [], operations: Object.values(notificationRouteContracts()) }, { title: "t", version: "1", securitySchemes: { session: { type: "apiKey", in: "cookie", name: "s" } } })
    expect(Object.keys(document.paths as object).sort()).toEqual(["/notifications", "/notifications/preferences", "/notifications/read-all", "/notifications/unread-count", "/notifications/{id}/archive", "/notifications/{id}/read"])
  })
})
