import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { drizzle as d1 } from "drizzle-orm/d1"
import { drizzle as mysql } from "drizzle-orm/mysql-proxy"
import { drizzle as pg } from "drizzle-orm/pg-proxy"
import { insertNotificationCommand, type NotificationRecord } from "@xonava/core/notifications"
import type { SemanticAtomicBatchProvider } from "@xonava/core/persistence"
import { runNotificationStoreContractTests } from "@xonava/testing"
import { createFakeD1 } from "../../__tests__/support/fakeD1"
import { createDrizzleD1Adapter, createDrizzleD1GovernanceScrubber, createDrizzleD1NotificationStore, createDrizzlePersistenceProvider, DrizzleEntityRegistry, registerNotificationEntities } from "../../drizzle-d1"
import { createD1FrameworkSchema } from "../../drizzle-d1/schema"
import { createDrizzleMySqlNotificationStore } from "../../drizzle-mysql"
import { createDrizzlePgNotificationStore } from "../../drizzle-pg"
import { createPgFrameworkSchema } from "../../drizzle-pg/schema"

const schema = createD1FrameworkSchema()

async function sqliteDatabase() {
  const binding = createFakeD1()
  binding.sqlite.exec("CREATE TABLE xonava_schema_version (migration_id text PRIMARY KEY, applied_at_ms integer NOT NULL)")
  for (const name of ["0022_data_governance", "0025_notifications"]) {
    const sql = readFileSync(new URL(`../../../migrations/d1/${name}.sql`, import.meta.url), "utf8")
    for (const line of sql.split("\n")) if (line.includes("framework_notification") || line.includes("framework_governance_holds")) binding.sqlite.exec(line)
  }
  return { binding, db: d1(binding as never) }
}

const record = (id: string, patch: Partial<NotificationRecord> = {}): NotificationRecord => ({
  id, scopeId: "fscope:v1:tenant:t1", tenantId: "t1", recipientId: "u1", type: "note", payloadVersion: 1, payload: "{}", subjectType: null, subjectId: null, dedupeKey: id, folder: "inbox", unread: true,
  createdAt: "2030-01-01T00:00:00.000Z", readAt: null, expiresAt: "2030-02-01T00:00:00.000Z", ...patch,
})

runNotificationStoreContractTests({ name: "sqlite", create: async () => createDrizzleD1NotificationStore((await sqliteDatabase()).db) })

describe("notification rows in a semantic batch", () => {
  it("leaves the first row and goes on when the key is taken", async () => {
    const { db } = await sqliteDatabase()
    const registry = new DrizzleEntityRegistry()
    registerNotificationEntities(registry, schema)
    const provider = createDrizzlePersistenceProvider({ db: createDrizzleD1Adapter(db as never), registry, mutationAssertionTable: schema.idempotencyAssertions } as never) as unknown as SemanticAtomicBatchProvider
    const store = createDrizzleD1NotificationStore(db)
    expect(store.bind).toBeUndefined()
    await provider.executeSemanticAtomicBatch([insertNotificationCommand(record("ntf_a", { dedupeKey: "k" }))])
    await provider.executeSemanticAtomicBatch([insertNotificationCommand(record("ntf_b", { dedupeKey: "k", payload: "{\"x\":1}" })), insertNotificationCommand(record("ntf_c"))])
    expect((await store.list({ scopeId: "fscope:v1:tenant:t1", tenantId: "t1", recipientId: "u1" }, { folder: "inbox", unreadOnly: false, limit: 10 })).map((row) => row.id)).toEqual(["ntf_c", "ntf_a"])
  })
})

describe("prune", () => {
  it("steps through more rows than one statement deletes, and stops at the limit", async () => {
    const store = createDrizzleD1NotificationStore((await sqliteDatabase()).db)
    await store.insert(Array.from({ length: 200 }, (_, index) => record(`ntf_${String(index).padStart(4, "0")}`)))
    expect(await store.prune("2031-01-01T00:00:00.000Z", 150)).toBe(150)
    expect(await store.prune("2031-01-01T00:00:00.000Z", 150)).toBe(50)
  })

  it("keeps the rows of a tenant under a legal hold, and rows of no tenant while any hold exists", async () => {
    const { binding, db } = await sqliteDatabase()
    const store = createDrizzleD1NotificationStore(db)
    await store.insert([record("ntf_a"), record("ntf_b", { tenantId: "t2" }), record("ntf_c", { tenantId: null })])
    const columns = (binding.sqlite.prepare("PRAGMA table_info(framework_governance_holds)").all() as { name: string; type: string; notnull: number; pk: number }[]).filter((column) => column.notnull === 1 || column.pk === 1 || column.name === "tenant_id")
    const values = columns.map((column) => (column.name === "tenant_id" ? "t1" : column.name === "kind" ? "tenant" : /int/i.test(column.type) ? 1 : "x"))
    binding.sqlite.prepare(`INSERT INTO framework_governance_holds (${columns.map((column) => column.name).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(...values)
    expect(await store.prune("2031-01-01T00:00:00.000Z", 10)).toBe(1)
    expect([await store.get("fscope:v1:tenant:t1", "ntf_a"), await store.get("fscope:v1:tenant:t1", "ntf_b"), await store.get("fscope:v1:tenant:t1", "ntf_c")].map((row) => row?.id)).toEqual(["ntf_a", undefined, "ntf_c"])
  })
})

describe("erasure", () => {
  const scrub = async (input: { resources?: { type: string; id: string }[]; terms?: string[] }) => {
    const { db } = await sqliteDatabase()
    const store = createDrizzleD1NotificationStore(db)
    const owner = (recipientId: string) => ({ scopeId: "fscope:v1:tenant:t1", tenantId: "t1", recipientId })
    await store.insert([
      record("ntf_to"), record("ntf_about", { recipientId: "u2", subjectType: "order", subjectId: "o1" }), record("ntf_other_type", { recipientId: "u2", subjectType: "item", subjectId: "o1" }),
      record("ntf_names", { recipientId: "u2", payload: "{\"by\":\"u1\"}" }), record("ntf_key", { recipientId: "u2", dedupeKey: "u1" }), record("ntf_kept", { recipientId: "u2", payload: "{\"by\":\"u11\"}" }), record("ntf_tenant", { tenantId: "t2", scopeId: "fscope:v1:tenant:t2" }),
    ])
    await store.setPreference(owner("u1"), { type: "note", channel: "email", enabled: false }, "2030-01-01T00:00:00.000Z")
    await store.setPreference(owner("u2"), { type: "note", channel: "email", enabled: false }, "2030-01-01T00:00:00.000Z")
    const counts = await createDrizzleD1GovernanceScrubber(db as never, { notifications: schema.notifications, notificationPreferences: schema.notificationPreferences }).scrub({ tenantId: "t1", resources: input.resources ?? [], terms: input.terms ?? [] } as never)
    const left = ((await db.select({ id: schema.notifications.id }).from(schema.notifications)) as { id: string }[]).map((row) => row.id).sort()
    return { counts, left, choices: await db.select().from(schema.notificationPreferences) }
  }
  it("deletes what was sent to a term, names it or has it as its key", async () => {
    const { counts, left, choices } = await scrub({ terms: ["u1"] })
    expect(left).toEqual(["ntf_about", "ntf_kept", "ntf_other_type", "ntf_tenant"])
    expect(counts).toEqual({ notifications: 3, notificationPreferences: 1 })
    expect(choices).toMatchObject([{ recipientId: "u2" }])
  })
  it("deletes what is about a resource", async () => {
    const { counts, left, choices } = await scrub({ resources: [{ type: "order", id: "o1" }] })
    expect(left).not.toContain("ntf_about")
    expect(left).toHaveLength(6)
    expect(counts).toEqual({ notifications: 1 })
    expect(choices).toHaveLength(2)
  })
})

describe("the statements of the other databases", () => {
  const owner = { scopeId: "fscope:v1:tenant:t1", tenantId: "t1", recipientId: "u1" }
  const NOW = "2030-01-01T00:00:00.000Z"
  const run = async (dialect: "pg" | "mysql", tables?: ReturnType<typeof createPgFrameworkSchema>) => {
    const statements: string[] = []
    const answer = async (sql: string) => { statements.push(sql.replace(/\s+/g, " ")); return { rows: sql.startsWith("select") ? [] : ([{ affectedRows: 0 }] as never[]) } }
    const store = dialect === "pg" ? createDrizzlePgNotificationStore(pg(answer) as never, tables) : createDrizzleMySqlNotificationStore(mysql(answer) as never)
    await store.insert(Array.from({ length: 101 }, (_, index) => record(`ntf_${index}`)))
    await store.setPreference(owner, { type: "note", channel: "email", enabled: true }, NOW)
    await store.prune(NOW, 10)
    return statements
  }
  it("PostgreSQL ignores a taken key and upserts a choice", async () => {
    const statements = await run("pg", createPgFrameworkSchema({ schema: "app" }))
    expect(statements[0]).toMatch(/^insert into "app"\."framework_notifications" .* on conflict do nothing$/)
    expect(statements.filter((statement) => statement.startsWith("insert into \"app\".\"framework_notifications\""))).toHaveLength(2)
    expect(statements.find((statement) => statement.includes("framework_notification_preferences"))).toMatch(/on conflict \("scope_id","recipient_id","type","channel"\) do update set "enabled" = \$\d+, "updated_at" = \$\d+$/)
    expect(statements.at(-1)).toContain("app.governance_holds")
    expect((await run("pg"))[0]).toMatch(/^insert into "framework_notifications"/)
  })
  it("MySQL ignores a duplicate key only, and upserts a choice", async () => {
    const statements = await run("mysql")
    expect(statements[0]).toMatch(/^insert into `framework_notifications` .* on duplicate key update `id` = id$/)
    expect(statements.filter((statement) => statement.startsWith("insert into `framework_notifications`"))).toHaveLength(2)
    expect(statements.find((statement) => statement.includes("framework_notification_preferences"))).toMatch(/on duplicate key update `enabled` = \?, `updated_at` = \?$/)
  })
})
