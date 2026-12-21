import { Miniflare, convertV4MiniflareOptions } from "miniflare"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { expectAbacDecision } from "@xonava/testing/abac"
import { tasksBundle } from "../src/authorization.js"
import { migrate } from "../src/migrate.js"

// The Worker is the bundle that `wrangler deploy` ships (dist/worker.js, built by `npm run build:example`), running on
// Miniflare with a fresh local D1 database. Members are the demo tokens of src/worker.ts; carol belongs to another tenant.
// The Worker reports with console.error (src/worker.ts); Miniflare hands that to handleStructuredLogs as an error-level log, which the suite collects.
const stderr: string[] = []
const mf = new Miniflare(convertV4MiniflareOptions({
  handleStructuredLogs: (log) => { if (log.level === "error") stderr.push(`${log.message}\n`) },
  modules: true,
  scriptPath: "dist/worker.js",
  compatibilityDate: "2025-09-01",
  d1Databases: { DB: "example-tasks-test" },
}))

// --8<-- http-helpers
let keys = 0
function call(as: string | undefined, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  return mf.dispatchFetch(`http://example.test${path}`, {
    method,
    headers: {
      ...(as === undefined ? {} : { authorization: `Bearer ${as}-token` }),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      // The complete operation forbids an Idempotency-Key; every CRUD write requires one.
      ...(method === "GET" || path.endsWith("/complete") ? {} : { "idempotency-key": `key-${++keys}` }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

type TaskJson = { id: string; ownerId: string; tenantId: string; title: string; done: boolean; version: number }
async function createTask(as: string, title: string): Promise<TaskJson> {
  const response = await call(as, "POST", "/tasks", { ownerId: as, title })
  if (response.status !== 201) throw new Error(`${response.status} ${await response.text()}`)
  return (await response.json()) as TaskJson
}
// --8<-- end

beforeAll(async () => {
  await migrate(await mf.getD1Database("DB"))
})
afterAll(async () => {
  await mf.dispose()
})

// --8<-- policy-test
describe("ownership policy", () => {
  it("lets a member act on their own task and refuses everything on someone else's", async () => {
    const own = { id: "t1", tenantId: "acme", ownerId: "alice", title: "x", done: false, version: 1 }
    const bundle = await tasksBundle({ userId: "alice", tenantId: "acme" })
    for (const action of ["read", "update", "delete", "complete"]) {
      expectAbacDecision({ bundle, action, record: own, write: false }, { allowed: true })
    }
    expectAbacDecision({ bundle, action: "complete", record: { ...own, ownerId: "bob" }, write: false }, { allowed: false })
  })
})
// --8<-- end

describe("tasks over HTTP", () => {
  it("answers 401 without a session", async () => {
    expect((await call(undefined, "GET", "/tasks")).status).toBe(401)
    expect((await call("mallory", "GET", "/tasks")).status).toBe(401)
  })

  it("creates, reads, updates and deletes your own task", async () => {
    const task = await createTask("alice", "write the guide")
    expect(task).toMatchObject({ ownerId: "alice", tenantId: "acme", title: "write the guide", done: false, version: 1 })

    const detail = await call("alice", "GET", `/tasks/${task.id}`)
    expect(detail.status).toBe(200)

    const updated = await call("alice", "PATCH", `/tasks/${task.id}`, { title: "ship the guide" }, { "if-match": "1" })
    expect(updated.status).toBe(200)
    expect(await updated.json()).toMatchObject({ title: "ship the guide", version: 2 })

    const stale = await call("alice", "PATCH", `/tasks/${task.id}`, { title: "again" }, { "if-match": "1" })
    expect(stale.status).toBe(409)

    expect((await call("alice", "DELETE", `/tasks/${task.id}`, undefined, { "if-match": "2" })).status).toBe(200)
    expect((await call("alice", "GET", `/tasks/${task.id}`)).status).toBe(404)
  })

  it("replays a create that carries the same Idempotency-Key", async () => {
    const send = () => call("alice", "POST", "/tasks", { ownerId: "alice", title: "once" }, { "idempotency-key": "same-key" })
    const first = await send()
    const second = await send()
    expect(first.status).toBe(201)
    expect(second.status).toBe(201)
    expect(((await second.json()) as TaskJson).id).toBe(((await first.json()) as TaskJson).id)
  })

  // --8<-- ownership-test
  it("keeps a member's list, detail, update and delete to their own tasks", async () => {
    const mine = await createTask("alice", "alice only")
    const list = (await (await call("bob", "GET", "/tasks")).json()) as { rows: TaskJson[] }
    expect(list.rows.map((row) => row.id)).not.toContain(mine.id)
    expect((await call("bob", "GET", `/tasks/${mine.id}`)).status).toBe(404)
    expect((await call("bob", "PATCH", `/tasks/${mine.id}`, { title: "mine now" }, { "if-match": "1" })).status).toBe(404)
    expect((await call("bob", "DELETE", `/tasks/${mine.id}`, undefined, { "if-match": "1" })).status).toBe(404)
    expect(((await (await call("alice", "GET", `/tasks/${mine.id}`)).json()) as TaskJson).title).toBe("alice only")
  })
  // --8<-- end

  it("refuses to create a task for someone else", async () => {
    const response = await call("alice", "POST", "/tasks", { ownerId: "bob", title: "forged" })
    expect(response.status).toBe(403)
  })

  it("never shows a task across tenants", async () => {
    const mine = await createTask("alice", "acme task")
    expect((await call("carol", "GET", `/tasks/${mine.id}`)).status).toBe(404)
    const list = (await (await call("carol", "GET", "/tasks")).json()) as { rows: TaskJson[] }
    expect(list.rows).toEqual([])
  })
})

describe("complete operation", () => {
  it("marks your own task done and bumps its version", async () => {
    const task = await createTask("alice", "finish me")
    const response = await call("alice", "POST", `/tasks/${task.id}/complete`, {})
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ id: task.id, done: true, version: 2 })
  })

  it("refuses a task you do not own and leaves it unchanged", async () => {
    const task = await createTask("alice", "not yours")
    const response = await call("bob", "POST", `/tasks/${task.id}/complete`, {})
    expect(response.status).toBe(403)
    expect(((await (await call("alice", "GET", `/tasks/${task.id}`)).json()) as TaskJson).done).toBe(false)
  })

  it("does not find a task of another tenant", async () => {
    const task = await createTask("alice", "acme only")
    expect((await call("carol", "POST", `/tasks/${task.id}/complete`, {})).status).toBe(404)
  })
})

describe("error reporting", () => {
  it("reports a 403 refusal to the application's reporter", async () => {
    const task = await createTask("alice", "reported")
    const before = stderr.join("").length
    expect((await call("bob", "POST", `/tasks/${task.id}/complete`, {})).status).toBe(403)
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(stderr.join("").slice(before)).toMatch(/forbidden/i)
  })
})
