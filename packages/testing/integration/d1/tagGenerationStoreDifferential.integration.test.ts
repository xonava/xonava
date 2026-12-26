import { drizzle } from "drizzle-orm/d1"
import { afterAll, beforeAll, describe } from "vitest"
import { createDbTagGenerationStore } from "@xonava/adapters/cache"
import { createD1FrameworkSchema } from "@xonava/adapters/drizzle-d1/schema"
import { openShippedD1Database, type D1Fixture } from "./database.js"
import {
  defineConcurrentInvalidation, defineKvConcurrentInvalidation, defineKvGenerationDifferential, defineTagGenerationDifferential, defineTagGenerationRegressions,
  type TagGenerationStoreDifferentialDriver,
} from "../shared/tagGenerationStoreDifferential.js"

// The tables are the shipped ones: the reference migrations applied to a fresh database, mapped with the adapter's Drizzle schema.
const { tagGenerations: generations } = createD1FrameworkSchema()

describe("D1 tag generation store differential", () => {
  let fixture: D1Fixture
  const db = () => fixture.db
  const all = async (sql: string, ...params: unknown[]) => ((await db().prepare(sql).bind(...params).all()).results ?? []) as Record<string, unknown>[]
  // The store is created lazily so the Miniflare database exists by the time a property runs.
  const store = () => createDbTagGenerationStore({ db: drizzle(db() as never) as never, table: generations })
  const driver: TagGenerationStoreDifferentialDriver = {
    label: "d1",
    store: { getTagGeneration: (tag) => store().getTagGeneration(tag), advanceTagGeneration: (tag) => store().advanceTagGeneration(tag) },
    lifecycleRuns: 50,
    concurrencyRuns: 50,
    light: true,
    maxWorkers: 6,
    reset: async () => { await db().prepare("DELETE FROM tag_generations").run() },
    dump: async () => (await all("SELECT tag, generation FROM tag_generations")).map((r) => ({ tag: r.tag as string, generation: Number(r.generation) })),
    seed: async (tag, generation) => { await db().prepare("INSERT INTO tag_generations(tag,generation) VALUES(?,?)").bind(tag, generation).run() },
  }

  beforeAll(async () => {
    fixture = await openShippedD1Database(["cache"])
  })
  afterAll(async () => { await fixture?.close() })

  defineTagGenerationRegressions(driver)
  defineTagGenerationDifferential(driver)
  defineConcurrentInvalidation(driver)
  defineKvGenerationDifferential("d1")
  defineKvConcurrentInvalidation("d1")
})
