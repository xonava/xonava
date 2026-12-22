import mysql from "mysql2/promise"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { expectAbacDecision } from "@xonava/testing/abac"
import { createApp } from "../src/app.js"
import { tasksBundle } from "../src/authorization.js"
import { migrate } from "../src/migrate.js"
import type { VerifiedLogin } from "../src/session.js"
import { existsSync } from "node:fs"

// Tests read .env.test, never .env: the application's database must not be the test database. A variable set in the shell wins.
if (existsSync(".env.test") && process.env.DATABASE_URL === undefined) process.loadEnvFile(".env.test")

// The suite owns this database: it drops and recreates it. Point DATABASE_URL at a server you may reset; the database name in the URL is replaced.
const DATABASE = "example_hono_mysql"
const connectionString = process.env.DATABASE_URL
if (!connectionString) throw new Error("DATABASE_URL is required: set it in the shell or in .env.test (copy .env.example and point DATABASE_URL at a throwaway MySQL server). The tests run against a real database and do not skip.")
const adminUrl = new URL(connectionString)
adminUrl.pathname = "/"
const appUrl = new URL(connectionString)
appUrl.pathname = `/${DATABASE}`

const logins: Record<string, VerifiedLogin> = {
  alice: { userId: "alice", tenantId: "acme", sessionId: "s-alice" },
  bob: { userId: "bob", tenantId: "acme", sessionId: "s-bob" },
  carol: { userId: "carol", tenantId: "globex", sessionId: "s-carol" },
}

const pool = mysql.createPool(appUrl.toString())
const reported: unknown[] = []
const app = createApp({
  pool,
  reportError: (error) => reported.push(error),
  async verifyLogin(request) {
    return logins[request.headers.get("authorization")?.replace(/^Bearer /, "") ?? ""]
  },
})

// --8<-- http-helpers
let keys = 0
function call(as: string | undefined, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  return app.request(path, {
    method,
    headers: {
      ...(as === undefined ? {} : { authorization: `Bearer ${as}` }),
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
  const admin = mysql.createPool(adminUrl.toString())
  try {
    await admin.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``)
    await admin.query(`CREATE DATABASE \`${DATABASE}\``)
  } finally {
    await admin.end()
  }
  await migrate(pool)
})
afterAll(async () => {
  await pool.end()
  const admin = mysql.createPool(adminUrl.toString())
  try {
    await admin.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``)
  } finally {
    await admin.end()
  }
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
  it("reports a 403 refusal to the application while the client only sees the generic envelope", async () => {
    const task = await createTask("alice", "reported")
    reported.length = 0
    const response = await call("bob", "POST", `/tasks/${task.id}/complete`, {})
    expect(response.status).toBe(403)
    expect(reported).toHaveLength(1)
    expect(reported[0]).toBeInstanceOf(Error)
    expect(await response.text()).not.toContain((reported[0] as Error).message)
  })
})
