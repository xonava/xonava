import { describe, expect, it, vi } from "vitest"
import { ConfigurationError, PersistenceError, ValidationError } from "../../domain/errors"
import { Predicate, type PredicateNode } from "../../domain/predicate"
import type { DurableCodec } from "../../serialization/durableCodec"
import { assertDurableCommand, assertDurablePredicate, assertEncodedDurableFields, decodeDurableFields, durableFieldBindings, encodeDurableFields, withDurableCodecs } from "../durableFields"
import { ledgerEntity } from "./durableCodecFixtures"

const entity = ledgerEntity()
const PRICE = "00000000000000012345"
const message = (fn: () => unknown): string => { try { fn() } catch (error) { return (error as Error).message } return "did not throw" }
const kind = (fn: () => unknown): string => { try { fn() } catch (error) { return (error as Error).constructor.name } return "ok" }

describe("the operator table", () => {
  // A codec that preserves nothing (tags), equality only (cost) and equality and order (price), against every operator.
  const nodes: Array<[string, (field: string, literal: string) => PredicateNode, "equality" | "order" | "null" | "never"]> = [
    ["eq", (f, v) => Predicate.eq(f, v), "equality"], ["neq", (f, v) => Predicate.neq(f, v), "equality"], ["in", (f, v) => Predicate.in(f, [v]), "equality"],
    ["gt", (f, v) => Predicate.gt(f, v), "order"], ["lt", (f, v) => Predicate.lt(f, v), "order"], ["gte", (f, v) => Predicate.gte(f, v), "order"], ["lte", (f, v) => Predicate.lte(f, v), "order"],
    ["between", (f, v) => Predicate.between(f, [v, v]), "order"],
    ["isNull", (f) => Predicate.isNull(f), "null"], ["isNotNull", (f) => Predicate.isNotNull(f), "null"],
    ["contains", (f, v) => Predicate.contains(f, String(v)), "never"], ["startsWith", (f, v) => Predicate.startsWith(f, String(v)), "never"], ["endsWith", (f, v) => Predicate.endsWith(f, String(v)), "never"],
    ["isEmpty", (f) => Predicate.isEmpty(f), "never"], ["isNotEmpty", (f) => Predicate.isNotEmpty(f), "never"],
    ["isTrue", (f) => Predicate.isTrue(f), "never"], ["isFalse", (f) => Predicate.isFalse(f), "never"],
    ["includesAny", (f, v) => Predicate.includesAny(f, [v]), "never"], ["includesAll", (f, v) => Predicate.includesAll(f, [v]), "never"],
  ]
  const fields: Array<[string, string, Set<string>]> = [
    ["tags", "a", new Set(["null"])],
    ["cost", "EUR:5", new Set(["null", "equality"])],
    ["price", PRICE, new Set(["null", "equality", "order"])],
  ]
  for (const [field, literal, allowed] of fields) {
    for (const [op, build, requirement] of nodes) {
      it(`${op} on ${field}`, () => {
        const outcome = kind(() => assertDurablePredicate(entity, build(field, literal)))
        expect(outcome).toBe(allowed.has(requirement) ? "ok" : "ConfigurationError")
      })
    }
  }

  it("names the entity, field, operator and codec of a refusal, without any value", () => {
    expect(message(() => assertDurablePredicate(entity, Predicate.contains("price", "SECRET")))).toBe(`Entity "ledger" field "price" uses durable codec 'cents', which cannot be used with operator 'contains' because the stored form hides the value. Fix: filter on another field, or use an operator the codec supports (equality needs preserved equality).`)
    expect(message(() => assertDurablePredicate(entity, Predicate.eq("tags", "SECRET")))).toBe(`Entity "ledger" field "tags" cannot be compared with 'eq': durable codec 'tags' does not declare preserved equality, so the database result would differ from the value comparison. Fix: declare equality: true on the codec if it holds, or filter on another field.`)
  })

  it("reads a between range given as from and to, and checks each bound that is present", () => {
    expect(() => assertDurablePredicate(entity, Predicate.between("price", { from: PRICE, to: PRICE }))).not.toThrow()
    expect(kind(() => assertDurablePredicate(entity, Predicate.between("price", { from: PRICE, to: "9" })))).toBe("ValidationError")
    expect(kind(() => assertDurablePredicate(entity, Predicate.between("price", { from: "9" })))).toBe("ValidationError")
    expect(kind(() => assertDurablePredicate(entity, Predicate.between("price", { to: "9" })))).toBe("ValidationError")
    expect(() => assertDurablePredicate(entity, Predicate.between("price", { from: PRICE }))).not.toThrow()
    expect(() => assertDurablePredicate(entity, Predicate.between("price", { to: PRICE }))).not.toThrow()
    expect(kind(() => assertDurablePredicate(entity, Predicate.eq("price", new Date(0))))).toBe("ValidationError")
  })

  it("passes null through an equality check, as the database's absence", () => {
    expect(() => assertDurablePredicate(entity, Predicate.eq("price", null))).not.toThrow()
  })
})

describe("exact failure messages", () => {
  it("names the codec and field, never the value", () => {
    expect(message(() => encodeDurableFields(entity, { price: -1n }, "input"))).toBe("durable codec 'cents' could not encode field 'price'")
    expect(kind(() => encodeDurableFields(entity, { price: -1n }, "input"))).toBe("ValidationError")
    expect(kind(() => encodeDurableFields(entity, { price: -1n }, "stored"))).toBe("PersistenceError")
    expect(message(() => decodeDurableFields(entity, { price: "x" }, "stored"))).toBe("durable codec 'cents' could not decode field 'price'")
    expect(kind(() => decodeDurableFields(entity, { price: "x" }, "stored"))).toBe("PersistenceError")
    expect(kind(() => decodeDurableFields(entity, { price: "x" }, "input"))).toBe("ValidationError")
    expect(message(() => assertEncodedDurableFields(entity, { price: "x" }))).toBe("field 'price' is not in the encoded form of durable codec 'cents'")
    expect(message(() => assertEncodedDurableFields(entity, { price: 12 }))).toBe("field 'price' is not in the encoded form of durable codec 'cents'")
    expect(message(() => assertEncodedDurableFields(entity, { price: { toJSON: () => 1 } }))).toContain("field 'price'")
    expect(kind(() => assertEncodedDurableFields(entity, { price: "x" }, "stored"))).toBe("PersistenceError")
    expect(message(() => durableFieldBindings({ name: "e", fields: { a: { type: "custom", durableCodec: "nope" } }, durableCodecs: {} }))).toBe(`Entity "e" custom field "a" requires a registered durable codec.`)
    expect(message(() => durableFieldBindings({ name: "e", fields: { a: { type: "custom", durableCodec: 7 as never } }, durableCodecs: {} }))).toBe(`Entity "e" custom field "a" requires a registered durable codec.`)
  })

  it("distinguishes a value that is not canonical from one that is not in the codec's form at all", () => {
    const padded: DurableCodec<string, string> = { key: "padded", encode: (value) => value.trim(), decode: (value) => String(value), preserves: { equality: true } }
    const e = { name: "e", fields: { v: { type: "custom", durableCodec: "padded" } }, durableCodecs: { padded: padded as DurableCodec } }
    expect(message(() => assertEncodedDurableFields(e, { v: " a " }))).toBe("field 'v' is not in the canonical encoded form of durable codec 'padded'")
    expect(() => assertEncodedDurableFields(e, { v: "a" })).not.toThrow()
  })

  it("requires an encoding that canonical JSON can carry, naming the codec and field", () => {
    const nan: DurableCodec<number, number> = { key: "nan", encode: () => Number.NaN, decode: (value) => Number(value) }
    const nothing: DurableCodec<number, unknown> = { key: "nothing", encode: () => undefined, decode: (value) => Number(value) }
    const e = { name: "e", fields: { a: { type: "custom", durableCodec: "nan" }, b: { type: "custom", durableCodec: "nothing" } }, durableCodecs: { nan: nan as DurableCodec, nothing: nothing as DurableCodec } }
    expect(message(() => encodeDurableFields(e, { a: 1 }, "input"))).toBe("durable codec 'nan' could not encode field 'a'")
    expect(message(() => encodeDurableFields(e, { b: 1 }, "input"))).toBe("durable codec 'nothing' could not encode field 'b'")
    // A domain value that is itself canonical JSON round-trips whatever the encoding looks like: the encoding is checked on its own.
    const wrapper: DurableCodec<string, unknown> = { key: "wrapper", encode: (value) => ({ value, nan: Number.NaN }), decode: (value) => (value as { value: string }).value }
    const w = { name: "w", fields: { a: { type: "custom", durableCodec: "wrapper" } }, durableCodecs: { wrapper: wrapper as DurableCodec } }
    expect(message(() => encodeDurableFields(w, { a: "q" }, "input"))).toBe("durable codec 'wrapper' must encode field 'a' to canonical JSON")
    const nullish: DurableCodec<string, unknown> = { key: "nullish", encode: () => null, decode: (value) => String(value) }
    const n = { name: "n", fields: { a: { type: "custom", durableCodec: "nullish" } }, durableCodecs: { nullish: nullish as DurableCodec } }
    expect(kind(() => encodeDurableFields(n, { a: "null" }, "input"))).toBe("ValidationError")
  })
})

describe("pass-through", () => {
  it("returns the very same values when the entity has no codec field, or the field is absent", () => {
    const plain = { name: "plain", fields: { id: { type: "string" } } }
    const values = { id: "a" }
    expect(encodeDurableFields(plain, values, "input")).toBe(values)
    expect(decodeDurableFields(plain, values, "stored")).toBe(values)
    expect(encodeDurableFields(entity, values, "input")).toBe(values)
    const filter = Predicate.eq("id", "a")
    expect(() => assertDurablePredicate(plain, filter)).not.toThrow()
  })

  it("does not mutate the caller's values", () => {
    const values = Object.freeze({ id: "a", price: 5n })
    const encoded = encodeDurableFields(entity, values, "input")
    expect(encoded).not.toBe(values)
    expect(values.price).toBe(5n)
    expect(encoded.price).toBe("00000000000000000005")
  })
})

type Spied = Record<string, ReturnType<typeof vi.fn>>

function spied(results: Record<string, unknown> = {}): { repository: Spied; all: Spied } {
  const names = ["findById", "findByIdForUpdate", "findOneWhere", "countUpTo", "findMany", "insert", "bulkInsert", "update", "updateOneWhere", "updateOneWhereReturning", "updateManyWhere", "delete", "deleteWhere"]
  const repository: Spied = {}
  for (const name of names) repository[name] = vi.fn(async () => (name in results ? results[name] : null))
  return { repository, all: repository }
}

describe("withDurableCodecs: every method, argument and result", () => {
  const filter = Predicate.eq("label", "x")
  const domain = { id: "a", label: "x", price: 5n }
  const encoded = { id: "a", label: "x", price: "00000000000000000005" }

  it("passes the other arguments untouched and encodes the data argument at its position, in the domain view", async () => {
    const { repository } = spied({ insert: encoded, update: encoded, updateOneWhereReturning: encoded, findById: encoded, findByIdForUpdate: encoded, findOneWhere: encoded })
    const view = withDurableCodecs(repository, entity, "domain") as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>
    const options = { optimisticConcurrency: { expectedVersion: 1 } }
    expect(await view.insert!(domain, options)).toEqual(domain)
    expect(repository.insert!.mock.calls[0]).toEqual([encoded, options])
    expect(await view.update!("a", { price: 5n }, options)).toEqual(domain)
    expect(repository.update!.mock.calls[0]).toEqual(["a", { price: "00000000000000000005" }, options])
    expect(await view.updateOneWhere!(filter, { price: 5n }, options)).toBeNull()
    expect(repository.updateOneWhere!.mock.calls[0]![0]).toBe(filter)
    expect(repository.updateOneWhere!.mock.calls[0]!.slice(1)).toEqual([{ price: "00000000000000000005" }, options])
    expect(await view.updateOneWhereReturning!(filter, { price: 5n })).toEqual(domain)
    expect(repository.updateOneWhereReturning!.mock.calls[0]).toEqual([filter, { price: "00000000000000000005" }])
    await view.updateManyWhere!(filter, { price: 5n })
    expect(repository.updateManyWhere!.mock.calls[0]).toEqual([filter, { price: "00000000000000000005" }])
    await view.bulkInsert!([domain, { ...domain, id: "b" }], options)
    expect(repository.bulkInsert!.mock.calls[0]).toEqual([[encoded, { ...encoded, id: "b" }], options])
    expect(await view.findById!("a", options)).toEqual(domain)
    expect(repository.findById!.mock.calls[0]).toEqual(["a", options])
    expect(await view.findByIdForUpdate!("a")).toEqual(domain)
    expect(await view.findOneWhere!(filter, options)).toEqual(domain)
    expect(repository.findOneWhere!.mock.calls[0]![0]).toBe(filter)
    await view.delete!("a", options)
    expect(repository.delete!.mock.calls[0]).toEqual(["a", options])
    await view.deleteWhere!(filter)
    expect(repository.deleteWhere!.mock.calls[0]![0]).toBe(filter)
    await view.countUpTo!(filter, 3)
    expect(repository.countUpTo!.mock.calls[0]).toEqual([filter, 3])
  })

  it("leaves the results of delete, deleteWhere, updateOneWhere, updateManyWhere and countUpTo alone, and converts the rows of every other method", async () => {
    const stored = { id: "a", price: "garbage that no codec decodes" }
    const { repository } = spied({ delete: undefined, deleteWhere: stored, updateOneWhere: stored, updateManyWhere: stored, countUpTo: stored })
    const view = withDurableCodecs(repository, entity, "domain") as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>
    expect(await view.delete!("a")).toBeUndefined()
    expect(await view.deleteWhere!(filter)).toBe(stored)
    expect(await view.updateOneWhere!(filter, { label: "y" })).toBe(stored)
    expect(await view.updateManyWhere!(filter, { label: "y" })).toBe(stored)
    expect(await view.countUpTo!(filter, 1)).toBe(stored)
    for (const name of ["findById", "findByIdForUpdate", "findOneWhere", "insert", "update", "updateOneWhereReturning"] as const) {
      repository[name]!.mockResolvedValueOnce(stored)
      const call = name === "findById" || name === "findByIdForUpdate" ? view[name]!("a") : name === "findOneWhere" ? view[name]!(filter) : name === "insert" ? view[name]!({ id: "a" }) : name === "update" ? view[name]!("a", { label: "y" }) : view[name]!(filter, { label: "y" })
      await expect(call, name).rejects.toBeInstanceOf(PersistenceError)
    }
    repository.bulkInsert!.mockResolvedValueOnce([stored])
    await expect(view.bulkInsert!([{ id: "a" }])).rejects.toBeInstanceOf(PersistenceError)
    repository.findMany!.mockResolvedValueOnce({ rows: [stored], page: 1 })
    await expect(view.findMany!({})).rejects.toBeInstanceOf(PersistenceError)
  })

  it("keeps the rest of a list result and converts only its rows; a null result or row stays null", async () => {
    const { repository } = spied({ findMany: { rows: [encoded, null], rowCount: 2, page: 3, pageSize: 4, pageInfo: { kind: "cursor", hasNextPage: true, hasPreviousPage: false } }, findById: null, bulkInsert: [encoded] })
    const view = withDurableCodecs(repository, entity, "domain") as unknown as Record<string, (...args: unknown[]) => Promise<any>>
    expect(await view.findMany!({})).toEqual({ rows: [domain, null], rowCount: 2, page: 3, pageSize: 4, pageInfo: { kind: "cursor", hasNextPage: true, hasPreviousPage: false } })
    expect(await view.findById!("a")).toBeNull()
    expect(await view.bulkInsert!([domain])).toEqual([domain])
    repository.findMany!.mockResolvedValueOnce(null)
    expect(await view.findMany!({})).toBeNull()
    repository.insert!.mockResolvedValueOnce("not a row")
    expect(await view.insert!(domain)).toBe("not a row")
  })

  it("passes a data argument that is not an object through for the repository to refuse", async () => {
    const { repository } = spied()
    const view = withDurableCodecs(repository, entity, "domain") as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>
    await view.insert!(null)
    await view.update!("a", undefined)
    expect(repository.insert!.mock.calls[0]).toEqual([null])
    expect(repository.update!.mock.calls[0]).toEqual(["a", undefined])
    await view.bulkInsert!("rows")
    expect(repository.bulkInsert!.mock.calls[0]).toEqual(["rows"])
  })

  it("checks a predicate for each filter-first method and findMany only in the domain view, and never reaches the repository when it is refused", async () => {
    const onTags = Predicate.eq("tags", "a")
    for (const view of ["domain", "wire"] as const) {
      const { repository } = spied()
      const wrapped = withDurableCodecs(repository, entity, view) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>
      const attempts: Array<[string, () => Promise<unknown>]> = [
        ["findOneWhere", () => wrapped.findOneWhere!(onTags)], ["countUpTo", () => wrapped.countUpTo!(onTags, 1)], ["updateOneWhere", () => wrapped.updateOneWhere!(onTags, {})],
        ["updateOneWhereReturning", () => wrapped.updateOneWhereReturning!(onTags, {})], ["updateManyWhere", () => wrapped.updateManyWhere!(onTags, {})], ["deleteWhere", () => wrapped.deleteWhere!(onTags)],
        ["findMany", () => wrapped.findMany!({ filter: onTags })],
      ]
      for (const [name, attempt] of attempts) {
        if (view === "domain") {
          await expect(attempt(), name).rejects.toBeInstanceOf(ConfigurationError)
          expect(repository[name]!, name).not.toHaveBeenCalled()
        } else {
          await attempt()
          expect(repository[name]!, name).toHaveBeenCalledTimes(1)
        }
      }
    }
  })

  it("does not check findById, update, delete or insert arguments as predicates, and findMany without options is fine", async () => {
    const { repository } = spied({ findMany: { rows: [] } })
    const view = withDurableCodecs(repository, entity, "domain") as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>
    await expect(view.findMany!()).resolves.toEqual({ rows: [] })
    await expect(view.findMany!({ sort: [{ field: "label", direction: "asc" }], pagination: { kind: "offset", page: 1, pageSize: 5 } })).resolves.toBeDefined()
    await expect(view.findMany!({ pagination: { kind: "cursor", direction: "after", limit: 5 } })).resolves.toBeDefined()
    await expect(view.findMany!({ sort: [{ field: "label", direction: "asc" }], pagination: { kind: "cursor", direction: "after", limit: 5, values: ["anything"] } })).resolves.toBeDefined()
  })

  it("checks each cursor value against the sort field in its position, and only for codec fields", async () => {
    const { repository } = spied({ findMany: { rows: [] } })
    const view = withDurableCodecs(repository, entity, "domain") as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>
    const cursor = (values: unknown[]) => view.findMany!({ sort: [{ field: "label", direction: "asc" }, { field: "price", direction: "asc" }], pagination: { kind: "cursor", direction: "after", limit: 5, values } })
    await expect(cursor(["not a codec field", PRICE])).resolves.toBeDefined()
    await expect(cursor(["x", "12"])).rejects.toBeInstanceOf(ValidationError)
    await expect(cursor(["x", null])).resolves.toBeDefined()
    await expect(cursor(["x"])).rejects.toBeInstanceOf(ValidationError)
  })

  it("converts the other way in the wire view, with the caller's error for a write and a persistence error for a stored row", async () => {
    const { repository } = spied({ findById: { id: "a", price: 5n, paidAt: new Date(0) } })
    const wire = withDurableCodecs(repository, entity, "wire") as unknown as Record<string, (...args: unknown[]) => Promise<any>>
    expect(await wire.findById!("a")).toEqual({ id: "a", price: "00000000000000000005", paidAt: "1970-01-01T00:00:00.000Z" })
    await wire.insert!({ id: "a", price: PRICE })
    expect(repository.insert!.mock.calls[0]).toEqual([{ id: "a", price: 12345n }])
    await expect(wire.insert!({ id: "a", price: "9" })).rejects.toBeInstanceOf(ValidationError)
    repository.findById!.mockResolvedValueOnce({ id: "a", price: -1n })
    await expect(wire.findById!("a")).rejects.toBeInstanceOf(PersistenceError)
  })

  it("exposes only the methods the repository has", () => {
    const view = withDurableCodecs({ findById: async () => null }, entity, "domain") as Record<string, unknown>
    expect(Object.keys(view)).toEqual(["findById"])
  })

  it("refuses a view that is neither domain nor wire, even for an entity without codec fields", () => {
    for (const view of ["", "Domain", undefined, "both"]) {
      expect(() => withDurableCodecs({}, entity, view as never)).toThrow("Unknown durable codec view")
      expect(() => withDurableCodecs({}, { name: "plain", fields: {} }, view as never)).toThrow(ConfigurationError)
    }
  })
})

describe("assertDurableCommand", () => {
  const BAD = Predicate.eq("tags", "a")
  const check = (command: Parameters<typeof assertDurableCommand>[1]) => kind(() => assertDurableCommand(entity, command))

  it("checks the values of an insert and an update, and the condition of an update and a delete", () => {
    expect(check({ kind: "insert", values: { price: PRICE } })).toBe("ok")
    expect(check({ kind: "insert", values: { price: "12" } })).toBe("ValidationError")
    expect(check({ kind: "update", values: { price: "12" } })).toBe("ValidationError")
    expect(check({ kind: "update", values: { price: PRICE }, condition: BAD })).toBe("ConfigurationError")
    expect(check({ kind: "delete", condition: BAD })).toBe("ConfigurationError")
    expect(check({ kind: "delete", condition: Predicate.eq("price", PRICE) })).toBe("ok")
    expect(check({ kind: "update", values: { price: PRICE } })).toBe("ok")
    expect(check({ kind: "delete" })).toBe("ok")
  })

  it("looks at nothing a command of that kind does not carry", () => {
    expect(check({ kind: "delete", values: { price: "12" } })).toBe("ok")
    expect(check({ kind: "check", values: { price: "12" } })).toBe("ok")
    expect(check({ kind: "insert", values: { price: PRICE }, condition: BAD })).toBe("ok")
    expect(check({ kind: "insert" })).toBe("ok")
  })
})
