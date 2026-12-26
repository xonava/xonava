import { afterAll, beforeAll, describe } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { getTableColumns } from "drizzle-orm"
import { DrizzleEntityRegistry, createDrizzleD1Adapter, createDrizzleD1IdempotencyStore, createDrizzleD1WebhookStore, createDrizzleJobStore, createDrizzlePersistenceProvider, registerWebhookEntities } from "@xonava/adapters/drizzle-d1"
import { createD1FrameworkSchema } from "@xonava/adapters/drizzle-d1/schema"
import { openShippedD1Database, type D1Fixture } from "./database.js"
import { defineWebhookScenarios } from "../shared/webhooks.js"

const schema = createD1FrameworkSchema()
const { jobs, jobExecutions: execs } = schema
const webhookRegistry = () => {
  const registry = new DrizzleEntityRegistry()
  registerWebhookEntities(registry, schema)
  return registry
}

describe("D1 webhooks", () => {
  let fixture: D1Fixture
  let adapter: ReturnType<typeof createDrizzleD1Adapter> | undefined
  const session = () => (adapter ??= createDrizzleD1Adapter(drizzle(fixture.db as never) as never))
  let jobStore: ReturnType<typeof createDrizzleJobStore> | undefined
  let persistence: ReturnType<typeof createDrizzlePersistenceProvider> | undefined
  beforeAll(async () => {
    fixture = await openShippedD1Database(["webhooks", "events", "audit", "jobs", "idempotency"])
    await fixture.db.exec("CREATE TABLE webhook_audit_fault (armed INTEGER)")
    await fixture.db.exec("CREATE TRIGGER webhook_audit_fault_trigger BEFORE INSERT ON audit_records WHEN (SELECT count(*) FROM webhook_audit_fault) > 0 BEGIN SELECT RAISE(ABORT, 'injected audit failure'); END")
  })
  afterAll(async () => { await fixture?.close() })
  defineWebhookScenarios({
    label: "d1",
    store: () => createDrizzleD1WebhookStore(drizzle(fixture.db as never)),
    jobs: () => (jobStore ??= createDrizzleJobStore(session().repository, { jobsTable: jobs, executionsTable: execs, executionHistory: "required", columnMap: { jobs: getTableColumns(jobs) as never, executions: getTableColumns(execs) as never } })),
    persistence: () => (persistence ??= createDrizzlePersistenceProvider({ db: session(), registry: webhookRegistry(), auditTable: schema.auditRecords, idempotencyTable: schema.idempotencyReceipts, idempotencyAssertionTable: schema.idempotencyAssertions, mutationAssertionTable: schema.idempotencyAssertions } as never)),
    // A batch writes its audit record itself; the sink is never called.
    auditSinkFactory: () => ({ create: () => ({ write: async () => undefined }) }) as never,
    idempotency: () => createDrizzleD1IdempotencyStore<unknown>(session().repository as never, schema.idempotencyReceipts),
    setAuditFault: async (armed) => { await fixture.db.prepare(armed ? "INSERT INTO webhook_audit_fault (armed) VALUES (1)" : "DELETE FROM webhook_audit_fault").run() },
    auditRows: async (action, id) => Number(((await fixture.db.prepare("SELECT count(*) AS n FROM audit_records WHERE action = ? AND resource_id = ?").bind(action, id).all()).results[0] as { n: number }).n),
  })
})
