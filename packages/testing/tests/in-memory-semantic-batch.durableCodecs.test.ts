import { describe, expect, it } from "vitest"
import { ConfigurationError, Predicate, ValidationError } from "@xonava/core/domain"
import { deleteCommand, insertCommand, updateCommand } from "@xonava/core/persistence"
import type { DurableCodec } from "@xonava/core/serialization"
import { createInMemorySemanticBatchProvider } from "../src/index"

const cents: DurableCodec<bigint, string> = {
  key: "cents", encode: (value) => String(value).padStart(6, "0"), decode: (value) => BigInt(String(value)), preserves: { equality: true, order: true },
}
const opaque: DurableCodec<string, string> = { key: "opaque", encode: (value) => value, decode: (value) => String(value) }
const descriptor = {
  name: "ledger",
  fields: { id: { type: "string" }, price: { type: "custom", durableCodec: "cents" }, memo: { type: "custom", durableCodec: "opaque" } },
  durableCodecs: { cents: cents as DurableCodec, opaque: opaque as DurableCodec },
}
const ref = { name: "ledger", primaryKey: "id", fields: ["id", "price", "memo"] }

function provider() {
  const p = createInMemorySemanticBatchProvider()
  p.register(descriptor)
  return p
}

describe("in-memory semantic batch provider with a registered codec entity", () => {
  it("applies canonical encoded values and conditions", async () => {
    const p = provider()
    await p.executeSemanticAtomicBatch([insertCommand({ entity: ref, values: { id: "a", price: "000100", memo: "m" } })])
    await p.executeSemanticAtomicBatch([updateCommand({ entity: ref, id: "a", values: { price: "000200" }, condition: Predicate.gte("price", "000100") })])
    expect(p.rows("ledger")).toEqual([{ id: "a", price: "000200", memo: "m" }])
  })

  it("refuses a value that is not canonical, before anything is applied, with the Drizzle providers' error", async () => {
    const p = provider()
    for (const price of ["100", 100, 100n]) {
      await expect(p.executeSemanticAtomicBatch([
        insertCommand({ entity: ref, values: { id: "ok", price: "000001" } }),
        insertCommand({ entity: ref, values: { id: "bad", price } }),
      ])).rejects.toBeInstanceOf(ValidationError)
    }
    expect(p.rows("ledger")).toEqual([])
    expect(p.executions).toBe(0)
  })

  it("refuses a condition the codec cannot honour, on update and delete", async () => {
    const p = provider()
    p.seed("ledger", [{ id: "a", price: "000100", memo: "m" }])
    for (const condition of [Predicate.eq("memo", "m"), Predicate.contains("price", "1")]) {
      await expect(p.executeSemanticAtomicBatch([updateCommand({ entity: ref, id: "a", values: { price: "000200" }, condition })])).rejects.toBeInstanceOf(ConfigurationError)
      await expect(p.executeSemanticAtomicBatch([deleteCommand({ entity: ref, id: "a", condition })])).rejects.toBeInstanceOf(ConfigurationError)
    }
    expect(p.rows("ledger")).toEqual([{ id: "a", price: "000100", memo: "m" }])
  })

  it("does not check an entity that was not registered", async () => {
    const p = createInMemorySemanticBatchProvider()
    await p.executeSemanticAtomicBatch([insertCommand({ entity: ref, values: { id: "a", price: "anything" } })])
    expect(p.rows("ledger")).toHaveLength(1)
  })
})
