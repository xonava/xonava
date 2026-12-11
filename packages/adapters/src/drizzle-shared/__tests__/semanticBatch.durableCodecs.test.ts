import { describe, expect, it } from "vitest"
import { integer, pgTable, text } from "drizzle-orm/pg-core"
import { ConfigurationError, Predicate, ValidationError } from "@xonava/core/domain"
import { deleteCommand, insertCommand, updateCommand } from "@xonava/core/persistence"
import type { DurableCodec } from "@xonava/core/serialization"
import { planSemanticWrite, type SemanticEntityMapping } from "../semanticBatch"

const cents: DurableCodec<bigint, string> = {
  key: "cents",
  encode: (value) => String(value).padStart(6, "0"),
  decode: (value) => BigInt(String(value)),
  preserves: { equality: true, order: true },
}
const opaque: DurableCodec<string, string> = { key: "opaque", encode: (value) => value, decode: (value) => String(value) }

const table = pgTable("ledger", { id: text("id").primaryKey(), price: text("price"), memo: text("memo"), version: integer("version").notNull() })
const columnMap = { id: table.id, price: table.price, memo: table.memo, version: table.version }
const mapping: SemanticEntityMapping<typeof table> = {
  table, columnMap,
  entity: {
    name: "ledger", primaryKey: "id", versionField: "version",
    fields: { id: { type: "string" }, price: { type: "custom", durableCodec: "cents" }, memo: { type: "custom", durableCodec: "opaque" }, version: { type: "number" } },
    durableCodecs: { cents: cents as DurableCodec, opaque: opaque as DurableCodec },
  },
}
const ref = { name: "ledger", primaryKey: "id", versionField: "version", fields: ["id", "price", "memo", "version"] }
const plan = (command: Parameters<typeof planSemanticWrite>[0]) => planSemanticWrite(command, mapping, "postgres")

describe("planSemanticWrite with durable codec fields", () => {
  it("passes a command value that is the canonical encoded form, and null", () => {
    expect(plan(insertCommand({ entity: ref, values: { id: "a", price: "000100", memo: null } })).kind).toBe("insert")
    expect(plan(updateCommand({ entity: ref, id: "a", values: { price: "000007" } })).kind).toBe("update")
  })

  it("refuses a value that is not canonical in the encoded form, for insert and update, before any statement is planned", () => {
    for (const price of ["100", 100, 100n, true, {}, "00010x"]) {
      expect(() => plan(insertCommand({ entity: ref, values: { id: "a", price } })), String(price)).toThrow(ValidationError)
      expect(() => plan(updateCommand({ entity: ref, id: "a", values: { price } })), String(price)).toThrow(ValidationError)
    }
  })

  it("applies the preservation rule to the condition of an update or a delete", () => {
    expect(plan(updateCommand({ entity: ref, id: "a", values: { price: "000001" }, condition: Predicate.gt("price", "000001") })).kind).toBe("update")
    expect(plan(deleteCommand({ entity: ref, id: "a", condition: Predicate.eq("price", "000001") })).kind).toBe("delete")
    for (const condition of [Predicate.eq("memo", "x"), Predicate.gt("memo", "x"), Predicate.contains("price", "1")]) {
      expect(() => plan(updateCommand({ entity: ref, id: "a", values: { price: "000001" }, condition })), JSON.stringify(condition)).toThrow(ConfigurationError)
      expect(() => plan(deleteCommand({ entity: ref, id: "a", condition })), JSON.stringify(condition)).toThrow(ConfigurationError)
    }
    expect(() => plan(deleteCommand({ entity: ref, id: "a", condition: Predicate.eq("price", "1") }))).toThrow(ValidationError)
  })

  it("does not check a mapping that declares no fields, which is how an entity without codec fields is registered", () => {
    const plain: SemanticEntityMapping<typeof table> = { table, columnMap, entity: { name: "ledger", primaryKey: "id", versionField: "version" } }
    expect(planSemanticWrite(insertCommand({ entity: ref, values: { id: "a", price: "anything" } }), plain, "postgres").kind).toBe("insert")
  })
})
