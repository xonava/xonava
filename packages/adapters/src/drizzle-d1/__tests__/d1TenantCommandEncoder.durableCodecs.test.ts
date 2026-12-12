import { describe, expect, it } from "vitest"
import { drizzle } from "drizzle-orm/d1"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { ConfigurationError, Predicate, ValidationError } from "@xonava/core/domain"
import type { DurableCodec } from "@xonava/core/serialization"
import { createDrizzlePersistenceProvider, DrizzleEntityRegistry } from "../index"
import { createFakeD1 } from "../../__tests__/support/fakeD1"

const cents: DurableCodec<bigint, string> = { key: "cents", encode: (value) => String(value).padStart(6, "0"), decode: (value) => BigInt(String(value)), preserves: { equality: true, order: true } }
const opaque: DurableCodec<string, string> = { key: "opaque", encode: (value) => value, decode: (value) => String(value) }
const ledger = sqliteTable("dc_ledger", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), price: text("price"), memo: text("memo"), version: integer("version").notNull() })
const entity = {
  name: "Ledger", primaryKey: "id", versionField: "version", tenantField: "tenantId",
  fields: { id: { type: "string" }, tenantId: { type: "string" }, price: { type: "custom", durableCodec: "cents" }, memo: { type: "custom", durableCodec: "opaque" }, version: { type: "number" } },
  durableCodecs: { cents: cents as DurableCodec, opaque: opaque as DurableCodec },
} as never

function encoder() {
  const d1 = createFakeD1(["CREATE TABLE dc_ledger (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, price TEXT, memo TEXT, version INTEGER NOT NULL)"])
  const registry = new DrizzleEntityRegistry().register(entity, ledger, { id: ledger.id, tenantId: ledger.tenantId, price: ledger.price, memo: ledger.memo, version: ledger.version })
  const provider = createDrizzlePersistenceProvider({ db: drizzle(d1 as never) as never, registry } as never)
  const enc = (provider as unknown as { createTenantScopedCommandEncoder(tenant: string): { encode(command: never): unknown } }).createTenantScopedCommandEncoder("t1")
  return (command: Record<string, unknown>) => enc.encode(command as never)
}

describe("d1 tenant-scoped command encoder with a codec entity", () => {
  it("encodes canonical encoded values and conditions", () => {
    const encode = encoder()
    expect(() => encode({ kind: "insert", entity: "Ledger", values: { id: "a", price: "000100", memo: "m" } })).not.toThrow()
    expect(() => encode({ kind: "update", entity: "Ledger", expectedVersion: 1, values: { price: "000200" }, filter: Predicate.eq("id", "a") })).not.toThrow()
  })

  it("refuses a value that is not canonical, before a statement is built", () => {
    const encode = encoder()
    for (const price of ["100", 100, 100n]) expect(() => encode({ kind: "insert", entity: "Ledger", values: { id: "a", price } })).toThrow(ValidationError)
    expect(() => encode({ kind: "update", entity: "Ledger", expectedVersion: 1, filter: Predicate.eq("id", "a"), values: { price: "x" } })).toThrow(ValidationError)
  })

  it("refuses a condition the codec cannot honour on update and delete", () => {
    const encode = encoder()
    for (const condition of [Predicate.eq("memo", "m"), Predicate.contains("price", "1"), Predicate.eq("price", "1")]) {
      const expected = condition.kind === "condition" && condition.field === "price" && condition.op === "eq" ? ValidationError : ConfigurationError
      expect(() => encode({ kind: "update", entity: "Ledger", expectedVersion: 1, values: { price: "000200" }, filter: Predicate.and(Predicate.eq("id", "a"), condition) })).toThrow(expected)
      expect(() => encode({ kind: "delete", entity: "Ledger", expectedVersion: 1, filter: Predicate.and(Predicate.eq("id", "a"), condition) })).toThrow(expected)
    }
  })
})
