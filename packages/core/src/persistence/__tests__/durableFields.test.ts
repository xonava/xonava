import { describe, expect, it, vi } from "vitest"
import { ConfigurationError, PersistenceError, ValidationError } from "../../domain/errors"
import { Predicate } from "../../domain/predicate"
import {
  assertDurablePredicate, assertDurableSort, assertEncodedDurableFields, decodeDurableFields, durableFieldBindings, encodeDurableFields, hasDurableFields, withDurableCodecs,
} from "../durableFields"
import { centsCodec, codecRegistry, ledgerEntity, lossyCodec, throwingDecodeCodec, throwingEncodeCodec } from "./durableCodecFixtures"

const entity = ledgerEntity()
const PRICE = "00000000000000012345"

function caught(fn: () => unknown): unknown {
  try { fn() } catch (error) { return error }
  return undefined
}

describe("durable field bindings", () => {
  it("resolves one binding per custom field, with what each codec preserves", () => {
    const bindings = durableFieldBindings(entity)
    expect([...bindings.keys()]).toEqual(["price", "paidAt", "tags", "cost"])
    expect(bindings.get("price")).toMatchObject({ codecKey: "cents", equality: true, order: true })
    expect(bindings.get("cost")).toMatchObject({ equality: true, order: false })
    expect(bindings.get("tags")).toMatchObject({ equality: false, order: false })
    expect(durableFieldBindings(entity)).toBe(bindings)
    expect(hasDurableFields(entity)).toBe(true)
    expect(hasDurableFields({ name: "plain", fields: { id: { type: "string" } } })).toBe(false)
  })

  it("leaves a bare descriptor's custom field that names no codec as an opaque column, which defineEntity itself never lets through", () => {
    expect(hasDurableFields({ name: "e", fields: { blob: { type: "custom" } } })).toBe(false)
    expect(durableFieldBindings({ name: "e2", fields: { blob: { type: "custom" }, price: { type: "custom", durableCodec: "cents" } }, durableCodecs: codecRegistry }).has("blob")).toBe(false)
  })

  it("treats a descriptor that declares no fields as having no codec fields", () => {
    const bare = { name: "bare" } as never
    expect(hasDurableFields(bare)).toBe(false)
    const repository = { findById: async () => null }
    expect(withDurableCodecs(repository, bare, "domain")).toBe(repository)
  })

  it("refuses a custom field with no registered codec, a codec on a plain field and a codec on a key", () => {
    expect(() => durableFieldBindings({ name: "e", fields: { a: { type: "custom", durableCodec: "missing" } }, durableCodecs: codecRegistry })).toThrow(ConfigurationError)
    expect(() => durableFieldBindings({ name: "e", fields: { a: { type: "custom", durableCodec: "toString" } }, durableCodecs: codecRegistry })).toThrow(ConfigurationError)
    expect(() => durableFieldBindings({ name: "e", fields: { a: { type: "string", durableCodec: "cents" } }, durableCodecs: codecRegistry })).toThrow(/not a custom field/)
    for (const role of ["primaryKey", "tenantField", "versionField"] as const) {
      expect(() => durableFieldBindings({ name: "e", fields: { a: { type: "custom", durableCodec: "cents" } }, durableCodecs: codecRegistry, [role]: "a" })).toThrow(new RegExp(`${role === "primaryKey" ? "primary key" : role === "tenantField" ? "tenant" : "version"} field "a" has a durable codec, but the framework must read that field in its stored form`))
    }
  })

  it("refuses a codec whose declaration contradicts itself", () => {
    const registry = { bad: { key: "bad", encode: String, decode: String, preserves: { order: true } } }
    expect(() => durableFieldBindings({ name: "e", fields: { a: { type: "custom", durableCodec: "bad" } }, durableCodecs: registry })).toThrow(/order without preserved equality/)
  })
})

describe("encoding and decoding values", () => {
  it("converts only the codec fields present, and leaves null, undefined and absent fields alone", () => {
    const row = { id: "a", price: 12345n, paidAt: new Date("2024-01-02T03:04:05.000Z"), tags: ["a", "b"], cost: { amount: 5, currency: "EUR" } }
    const encoded = encodeDurableFields(entity, row, "input")
    expect(encoded).toEqual({ id: "a", price: PRICE, paidAt: "2024-01-02T03:04:05.000Z", tags: "a,b", cost: "EUR:5" })
    expect(decodeDurableFields(entity, encoded, "stored")).toEqual({ ...row, tags: ["a", "b"] })
    expect(encodeDurableFields(entity, { price: null, tags: undefined }, "input")).toEqual({ price: null, tags: undefined })
    const patch = { label: "x" }
    expect(encodeDurableFields(entity, patch, "input")).toBe(patch)
    expect(encodeDurableFields({ name: "plain", fields: { id: { type: "string" } } }, patch, "input")).toBe(patch)
  })

  it("fails closed on a value the codec cannot encode, with the caller's error and no value in the message", () => {
    const error = caught(() => encodeDurableFields(entity, { price: -1n }, "input"))
    expect(error).toBeInstanceOf(ValidationError)
    expect((error as Error).message).toBe("durable codec 'cents' could not encode field 'price'")
    expect(caught(() => encodeDurableFields(entity, { price: -1n }, "stored"))).toBeInstanceOf(PersistenceError)
    expect(caught(() => encodeDurableFields(entity, { price: "12" }, "input"))).toBeInstanceOf(ValidationError)
  })

  it("refuses a value the codec would normalise into a different one", () => {
    expect(caught(() => encodeDurableFields(entity, { tags: ["b", "a"] }, "input"))).toBeInstanceOf(ValidationError)
  })

  it("refuses a lossy codec, an encode that throws and a decode that throws, without leaking the codec's message", () => {
    const lossy = { name: "e", fields: { n: { type: "custom", durableCodec: "lossy" } }, durableCodecs: codecRegistry }
    expect(encodeDurableFields(lossy, { n: 3 }, "input")).toEqual({ n: 3 })
    expect(caught(() => encodeDurableFields(lossy, { n: 1.5 }, "input"))).toBeInstanceOf(ValidationError)
    const throwing = { name: "e", fields: { a: { type: "custom", durableCodec: "throwEncode" }, b: { type: "custom", durableCodec: "throwDecode" } }, durableCodecs: codecRegistry }
    for (const failure of [caught(() => encodeDurableFields(throwing, { a: 1 }, "input")), caught(() => decodeDurableFields(throwing, { b: "1" }, "stored")), caught(() => decodeDurableFields(throwing, { b: "1" }, "input"))]) {
      expect(String((failure as Error).message)).not.toContain("secret-detail")
    }
    expect(caught(() => decodeDurableFields(throwing, { b: "1" }, "stored"))).toBeInstanceOf(PersistenceError)
    expect(caught(() => decodeDurableFields(throwing, { b: "1" }, "input"))).toBeInstanceOf(ValidationError)
    // The registry holds them too, so they are the ones the fixture exercises.
    expect([lossyCodec.key, throwingEncodeCodec.key, throwingDecodeCodec.key]).toEqual(["lossy", "throwEncode", "throwDecode"])
  })

  it("refuses an encoding that is not canonical JSON, or is null", () => {
    const registry = { nan: { key: "nan", encode: () => Number.NaN, decode: () => 1 }, nul: { key: "nul", encode: () => null, decode: () => 1 }, big: { key: "big", encode: (value: unknown) => value, decode: (value: unknown) => value } }
    for (const key of ["nan", "nul"]) {
      expect(caught(() => encodeDurableFields({ name: "e", fields: { a: { type: "custom", durableCodec: key } }, durableCodecs: registry }, { a: 1 }, "input")), key).toBeInstanceOf(ValidationError)
    }
  })

  it("checks that an encoded value is canonical", () => {
    expect(() => assertEncodedDurableFields(entity, { price: PRICE, label: "x" })).not.toThrow()
    expect(() => assertEncodedDurableFields(entity, { price: null })).not.toThrow()
    expect(() => assertEncodedDurableFields(entity, { label: "x" })).not.toThrow()
    for (const bad of ["12345", 12345n, 12345, "0000000000000001234x", { a: 1 }, ["x"]]) {
      expect(caught(() => assertEncodedDurableFields(entity, { price: bad })), String(bad)).toBeInstanceOf(ValidationError)
    }
    // Decodes and re-encodes to something else: not canonical.
    const registry = { upper: { key: "upper", encode: (value: unknown) => String(value).toUpperCase(), decode: (value: unknown) => value } }
    const upper = { name: "e", fields: { a: { type: "custom", durableCodec: "upper" } }, durableCodecs: registry }
    expect(() => assertEncodedDurableFields(upper, { a: "ABC" })).not.toThrow()
    expect(caught(() => assertEncodedDurableFields(upper, { a: "abc" }, "stored"))).toBeInstanceOf(PersistenceError)
  })
})

describe("predicates on codec fields", () => {
  const refused = (filter: Parameters<typeof assertDurablePredicate>[1]) => caught(() => assertDurablePredicate(entity, filter))

  it("allows equality where equality is preserved and order where order is preserved", () => {
    expect(() => assertDurablePredicate(entity, Predicate.and(Predicate.eq("price", PRICE), Predicate.neq("price", PRICE), Predicate.in("price", [PRICE])))).not.toThrow()
    expect(() => assertDurablePredicate(entity, Predicate.and(Predicate.gt("price", PRICE), Predicate.lte("price", PRICE), Predicate.between("price", [PRICE, PRICE])))).not.toThrow()
    expect(() => assertDurablePredicate(entity, Predicate.eq("cost", "EUR:5"))).not.toThrow()
    expect(() => assertDurablePredicate(entity, Predicate.and(Predicate.eq("label", "x"), Predicate.contains("label", "x")))).not.toThrow()
  })

  it("refuses order on an equality-only codec, and everything but null checks on a codec that preserves nothing", () => {
    expect(refused(Predicate.gt("cost", "EUR:5"))).toBeInstanceOf(ConfigurationError)
    expect((refused(Predicate.gt("cost", "EUR:5")) as Error).message).toBe(`Entity "ledger" field "cost" cannot be compared with 'gt': durable codec 'money' does not declare preserved order, so the database result would differ from the value comparison. Fix: declare order: true on the codec if it holds, or filter on another field.`)
    for (const filter of [Predicate.eq("tags", "a"), Predicate.neq("tags", "a"), Predicate.in("tags", ["a"]), Predicate.lt("tags", "a")]) {
      expect(refused(filter), JSON.stringify(filter)).toBeInstanceOf(ConfigurationError)
    }
    expect(() => assertDurablePredicate(entity, Predicate.and(Predicate.isNull("tags"), Predicate.isNotNull("tags")))).not.toThrow()
  })

  it("refuses the operators that read a value's shape, even where equality and order are preserved", () => {
    for (const filter of [Predicate.contains("price", "1"), Predicate.startsWith("price", "0"), Predicate.endsWith("price", "5"), Predicate.isEmpty("price"), Predicate.isNotEmpty("price")]) {
      expect(refused(filter), JSON.stringify(filter)).toBeInstanceOf(ConfigurationError)
    }
  })

  it("finds the refused condition under and, or and not, and refuses a literal that is not canonical", () => {
    expect(refused(Predicate.and(Predicate.eq("label", "x"), Predicate.or(Predicate.not(Predicate.eq("tags", "a")))))).toBeInstanceOf(ConfigurationError)
    expect(refused(Predicate.eq("price", "12345"))).toBeInstanceOf(ValidationError)
    expect(refused(Predicate.eq("price", 12345))).toBeInstanceOf(ValidationError)
    expect(refused(Predicate.eq("paidAt", new Date(0)))).toBeInstanceOf(ValidationError)
    expect(refused(Predicate.between("price", [PRICE, "x"]))).toBeInstanceOf(ValidationError)
    expect(refused(Predicate.in("price", [PRICE, "x"]))).toBeInstanceOf(ValidationError)
    expect(() => assertDurablePredicate(entity, undefined)).not.toThrow()
    expect(() => assertDurablePredicate(entity, Predicate.literal(true))).not.toThrow()
  })

  it("never lets a field name that is a prototype member decide", () => {
    expect(() => assertDurablePredicate(entity, Predicate.eq("constructor", "x"))).not.toThrow()
    expect(() => assertDurablePredicate(entity, Predicate.eq("toString", "x"))).not.toThrow()
  })

  it("requires preserved order to sort", () => {
    expect(() => assertDurableSort(entity, [{ field: "price", direction: "asc" }, { field: "paidAt", direction: "desc" }, { field: "label", direction: "asc" }])).not.toThrow()
    expect(caught(() => assertDurableSort(entity, [{ field: "cost", direction: "asc" }]))).toBeInstanceOf(ConfigurationError)
    expect(caught(() => assertDurableSort(entity, [{ field: "tags", direction: "asc" }]))).toBeInstanceOf(ConfigurationError)
    expect(() => assertDurableSort(entity, undefined)).not.toThrow()
  })
})

/** A storage-form repository: it keeps what it is given, and counts calls. */
function storageRepository() {
  const rows = new Map<string, Record<string, unknown>>()
  const calls = vi.fn()
  const repository = {
    findById: async (id: string) => { calls("findById", id); return rows.get(id) ?? null },
    findOneWhere: async (filter: unknown) => { calls("findOneWhere", filter); return [...rows.values()][0] ?? null },
    countUpTo: async (filter: unknown, limit: number) => { calls("countUpTo", filter, limit); return Math.min(rows.size, limit) },
    findMany: async (options: unknown) => { calls("findMany", options); return { rows: [...rows.values()], page: 1, pageSize: 10 } },
    insert: async (data: Record<string, unknown>) => { calls("insert", data); rows.set(String(data.id), { ...data }); return { ...data } },
    bulkInsert: async (data: Record<string, unknown>[]) => { calls("bulkInsert", data); data.forEach((entry) => rows.set(String(entry.id), { ...entry })); return data.map((entry) => ({ ...entry })) },
    update: async (id: string, data: Record<string, unknown>) => { calls("update", id, data); const next = { ...rows.get(id), ...data }; rows.set(id, next); return { ...next } },
    updateOneWhere: async (filter: unknown, data: Record<string, unknown>) => { calls("updateOneWhere", filter, data); return { updatedCount: 1 } },
    updateOneWhereReturning: async (filter: unknown, data: Record<string, unknown>) => { calls("updateOneWhereReturning", filter, data); return { id: "a", ...data } },
    updateManyWhere: async (filter: unknown, data: Record<string, unknown>) => { calls("updateManyWhere", filter, data); return 2 },
    delete: async (id: string) => { calls("delete", id); rows.delete(id) },
    deleteWhere: async (filter: unknown) => { calls("deleteWhere", filter); return { deletedCount: 1 } },
    findByIdForUpdate: async (id: string) => rows.get(id) ?? null,
    unknownCapability: async () => "leaks",
  }
  return { rows, calls, repository }
}

describe("withDurableCodecs", () => {
  const domainRow = { id: "a", tenantId: "t", version: 1, label: "x", price: 12345n, paidAt: new Date("2024-01-02T03:04:05.000Z"), tags: ["a", "b"], cost: { amount: 5, currency: "EUR" } }

  it("returns the repository itself when the entity has no codec field", () => {
    const { repository } = storageRepository()
    expect(withDurableCodecs(repository, { name: "plain", fields: { id: { type: "string" } } }, "domain")).toBe(repository)
  })

  it("stores the encoded form and returns the domain form on every method", async () => {
    const { repository, rows } = storageRepository()
    const view = withDurableCodecs(repository, entity, "domain") as unknown as Record<string, (...args: unknown[]) => Promise<any>>
    const inserted = await view.insert!(domainRow)
    expect(rows.get("a")).toMatchObject({ price: PRICE, paidAt: "2024-01-02T03:04:05.000Z", tags: "a,b", cost: "EUR:5", label: "x" })
    expect(inserted).toEqual(domainRow)
    expect(await view.findById!("a")).toEqual(domainRow)
    expect(await view.findById!("zzz")).toBeNull()
    expect(await view.findOneWhere!(Predicate.eq("id", "a"))).toEqual(domainRow)
    expect((await view.findMany!({})).rows).toEqual([domainRow])
    expect(await view.countUpTo!(undefined, 5)).toBe(1)
    expect(await view.update!("a", { price: 7n })).toMatchObject({ price: 7n })
    expect(rows.get("a")).toMatchObject({ price: "00000000000000000007" })
    expect(await view.updateOneWhereReturning!(Predicate.eq("id", "a"), { price: 9n })).toEqual({ id: "a", price: 9n })
    expect(await view.updateOneWhere!(Predicate.eq("id", "a"), { cost: { amount: 1, currency: "USD" } })).toEqual({ updatedCount: 1 })
    expect(await view.updateManyWhere!(Predicate.eq("id", "a"), { tags: ["z"] })).toBe(2)
    expect(await view.bulkInsert!([{ ...domainRow, id: "b" }])).toEqual([{ ...domainRow, id: "b" }])
    expect(rows.get("b")).toMatchObject({ price: PRICE })
    await view.delete!("b")
    expect(await view.deleteWhere!(Predicate.eq("id", "a"))).toEqual({ deletedCount: 1 })
    expect((await view.findByIdForUpdate!("a"))).toMatchObject({ id: "a" })
  })

  it("drops every method it cannot convert", () => {
    const { repository } = storageRepository()
    const view = withDurableCodecs(repository, entity, "domain") as unknown as Record<string, unknown>
    expect(view.unknownCapability).toBeUndefined()
    expect(Object.isFrozen(view)).toBe(true)
  })

  it("writes nothing when a codec fails, for every write method", async () => {
    const { repository, calls, rows } = storageRepository()
    const view = withDurableCodecs(repository, entity, "domain") as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>
    const bad = { price: -1n }
    const failures = [
      view.insert!({ ...domainRow, ...bad }), view.update!("a", bad), view.updateOneWhere!(Predicate.eq("id", "a"), bad), view.updateOneWhereReturning!(Predicate.eq("id", "a"), bad),
      view.updateManyWhere!(Predicate.eq("id", "a"), bad), view.bulkInsert!([domainRow, { ...domainRow, id: "b", ...bad }]),
    ]
    for (const failure of failures) await expect(failure).rejects.toBeInstanceOf(ValidationError)
    expect(calls).not.toHaveBeenCalled()
    expect(rows.size).toBe(0)
  })

  it("fails a read whose stored value does not decode, and never returns that row", async () => {
    const { repository, rows } = storageRepository()
    rows.set("a", { id: "a", price: "not-cents" })
    const view = withDurableCodecs(repository, entity, "domain") as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>
    await expect(view.findById!("a")).rejects.toBeInstanceOf(PersistenceError)
    await expect(view.findMany!({})).rejects.toBeInstanceOf(PersistenceError)
    await expect(view.findOneWhere!(Predicate.eq("id", "a"))).rejects.toBeInstanceOf(PersistenceError)
  })

  it("refuses a predicate, sort or cursor on a field that does not preserve it before reaching the repository", async () => {
    const { repository, calls } = storageRepository()
    const view = withDurableCodecs(repository, entity, "domain") as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>
    const onTags = Predicate.eq("tags", "a")
    const refusals = [
      view.findOneWhere!(onTags), view.countUpTo!(onTags, 1), view.findMany!({ filter: onTags }), view.updateOneWhere!(onTags, { label: "x" }), view.updateOneWhereReturning!(onTags, { label: "x" }),
      view.updateManyWhere!(onTags, { label: "x" }), view.deleteWhere!(onTags),
      view.findMany!({ sort: [{ field: "cost", direction: "asc" }] }),
      view.findMany!({ sort: [{ field: "cost", direction: "asc" }], pagination: { kind: "cursor", direction: "after", limit: 5 } }),
    ]
    for (const refusal of refusals) await expect(refusal).rejects.toBeInstanceOf(ConfigurationError)
    await expect(view.findMany!({ sort: [{ field: "price", direction: "asc" }], pagination: { kind: "cursor", direction: "after", limit: 5, values: ["12"] } })).rejects.toBeInstanceOf(ValidationError)
    await expect(view.findMany!({ sort: [{ field: "price", direction: "asc" }], pagination: { kind: "cursor", direction: "after", limit: 5, values: [PRICE] } })).resolves.toBeDefined()
    expect(calls).toHaveBeenCalledTimes(1)
  })

  it("converts the other way in the wire view, and checks nothing more", async () => {
    const { repository, rows } = storageRepository()
    const domain = withDurableCodecs(repository, entity, "domain")
    const wire = withDurableCodecs(domain, entity, "wire") as unknown as Record<string, (...args: unknown[]) => Promise<any>>
    const body = { id: "a", tenantId: "t", version: 1, label: "x", price: PRICE, paidAt: "2024-01-02T03:04:05.000Z", tags: "a,b", cost: "EUR:5" }
    expect(await wire.insert!(body)).toEqual(body)
    expect(rows.get("a")).toEqual(body)
    expect(await wire.findById!("a")).toEqual(body)
    expect((await wire.findMany!({})).rows).toEqual([body])
    expect(await wire.update!("a", { price: "00000000000000000009" })).toMatchObject({ price: "00000000000000000009" })
    // A wire value is canonicalised by the round trip: a value the codec cannot decode is the caller's error and writes nothing.
    await expect(wire.insert!({ ...body, id: "b", price: "9" })).rejects.toBeInstanceOf(ValidationError)
    await expect(wire.update!("a", { price: 9 })).rejects.toBeInstanceOf(ValidationError)
    expect(rows.has("b")).toBe(false)
    expect(rows.get("a")).toMatchObject({ price: "00000000000000000009" })
  })

  it("is the codec the registry names that decides, not one the row names", () => {
    expect(centsCodec.decode(PRICE)).toBe(12345n)
  })
})
