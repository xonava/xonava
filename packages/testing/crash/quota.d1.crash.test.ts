import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe } from "vitest"
import { DrizzleD1QuotaStore } from "@xonava/adapters/drizzle-d1"
import { openD1Fixture } from "../integration/d1/database.js"
import { defineQuotaCrashTests } from "./quotaSuite.js"

describe("D1 quota process crash", () => {
  let path = ""
  beforeAll(async () => { path = await mkdtemp(join(tmpdir(), "quota-crash-")); await (await openD1Fixture(path)).close() })
  afterAll(() => rm(path, { recursive: true, force: true }))
  defineQuotaCrashTests({
    dialect: "d1", target: () => path,
    async withStore(work) {
      const fixture = await openD1Fixture(path)
      try { return await work(new DrizzleD1QuotaStore(fixture.db as never)) } finally { await fixture.close() }
    },
  })
})
