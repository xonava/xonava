import { afterAll, beforeAll, describe } from "vitest"
import { DrizzleD1QuotaStore } from "@xonava/adapters/drizzle-d1"
import { runQuotaStoreContractTests } from "../../src/index.js"
import { defineQuotaDifferential } from "../shared/quotaStoreDifferential.js"
import { openShippedD1Database, type D1Fixture } from "./database.js"

describe("D1 quota store", () => {
  let fixture: D1Fixture
  const db = () => fixture.db
  const store = () => new DrizzleD1QuotaStore(db() as never)
  const all = async (sql: string) => ((await db().prepare(sql).all()).results ?? []) as Record<string, unknown>[]
  beforeAll(async () => { fixture = await openShippedD1Database(["quotas"]) })
  afterAll(async () => { await fixture?.close() })

  runQuotaStoreContractTests({ name: "d1", create: store, parallel: 60 })
  defineQuotaDifferential({
    label: "d1", 
    // The store is created on each call, so the database exists by the time a property runs.
    store: { consume: (request) => store().consume(request), inspect: (request) => store().inspect(request), release: (request) => store().release(request) },
    reset: async () => { await db().prepare("DELETE FROM framework_quota_windows").run(); await db().prepare("DELETE FROM framework_quota_receipts").run() },
    windows: () => all("SELECT bucket, used, reset_at_ms FROM framework_quota_windows"),
    receipts: () => all("SELECT receipt_key, released FROM framework_quota_receipts"),
    nowMs: async () => Number((await all("SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER) AS now"))[0]!.now),
  })
})
