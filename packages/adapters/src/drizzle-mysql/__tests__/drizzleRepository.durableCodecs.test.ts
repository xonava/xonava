import { describe, expect, it } from "vitest"
import { int, mysqlTable, varchar } from "drizzle-orm/mysql-core"
import type { DurableCodec } from "@xonava/core/serialization"
import { createDrizzleMySqlRepository } from "../drizzleRepository"
import { createScriptedDb } from "../../__tests__/support/scriptedDb"

const cents: DurableCodec<bigint, string> = { key: "cents", encode: (value) => String(value).padStart(6, "0"), decode: (value) => BigInt(String(value)), preserves: { equality: true, order: true } }
const rows = mysqlTable("dc_rows", { id: varchar("id", { length: 36 }).primaryKey(), price: varchar("price", { length: 16 }), version: int("version").notNull() })
const entity = {
  name: "row", primaryKey: "id", versionField: "version",
  fields: { id: { type: "string" }, price: { type: "custom", durableCodec: "cents", nullable: true }, version: { type: "number" } },
  durableCodecs: { cents: cents as DurableCodec },
} as never

describe("mysql repository with a durable codec entity", () => {
  it("applies the domain view: stored text out as the domain value, domain value in as the stored text", async () => {
    const scripted = createScriptedDb("mysql", (op) => (op.kind === "select" || op.kind === "insert" ? [{ id: "a", price: "000005", version: 1 }] : []))
    const repo = createDrizzleMySqlRepository({ db: scripted.db as never, table: rows, entity, columnMap: { id: rows.id, price: rows.price, version: rows.version } }) as unknown as Record<string, (...args: unknown[]) => Promise<any>>
    expect(await repo.findById!("a")).toEqual({ id: "a", price: 5n, version: 1 })
    await repo.insert!({ id: "a", price: 5n, version: 1 }).catch(() => undefined)
    const insert = scripted.ops.find((op) => op.kind === "insert")
    expect(insert?.values).toMatchObject({ price: "000005" })
  })
})
