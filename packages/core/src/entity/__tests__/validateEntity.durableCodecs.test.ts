import { describe, expect, it } from "vitest"
import { ConfigurationError } from "../../domain/errors"
import { codecRegistry } from "../../persistence/__tests__/durableCodecFixtures"
import { defineEntity } from "../defineEntity"

type Row = Record<string, unknown>

function define(overrides: Record<string, unknown> = {}, fields: Record<string, unknown> = {}) {
  return defineEntity<Row>({
    moduleKey: "ledger.entries",
    entity: {
      name: "ledger",
      primaryKey: "id",
      tenantField: "tenantId",
      versionField: "version",
      fields: {
        id: { type: "string" }, tenantId: { type: "string" }, version: { type: "number" }, label: { type: "string" },
        price: { type: "custom", durableCodec: "cents" }, cost: { type: "custom", durableCodec: "money" }, tags: { type: "custom", durableCodec: "tags" },
        ...fields,
      } as never,
    },
    entityScope: { kind: "tenant" },
    policy: { skipCapabilityCheck: true },
    routes: { list: false, detail: false, create: false, update: false, delete: false },
    durableCodecs: codecRegistry,
    ...overrides,
  } as never)
}

const refusal = (run: () => unknown) => {
  try { run() } catch (error) { expect(error).toBeInstanceOf(ConfigurationError); return (error as Error).message }
  throw new Error("expected a ConfigurationError")
}

describe("entities with durable-codec fields", () => {
  it("compiles, and states the codecs on the descriptor persistence reads", () => {
    const definition = define({ filterableColumns: ["label", "price", "cost"], sortableColumns: ["price"], searchableColumns: ["label"], listDefaults: { sortColumn: "price" } })
    expect(Object.keys(definition.entity.durableCodecs!)).toEqual(Object.keys(codecRegistry))
  })

  it("refuses a filterable field whose codec preserves no equality, a sortable one whose codec preserves no order", () => {
    expect(refusal(() => define({ filterableColumns: ["tags"] }))).toBe(`Entity "ledger" field "tags" cannot be filterable: durable codec 'tags' does not declare preserved equality.`)
    expect(refusal(() => define({ sortableColumns: ["cost"] }))).toBe(`Entity "ledger" field "cost" cannot be sortable: durable codec 'money' does not declare preserved order.`)
    expect(refusal(() => define({ sortableColumns: ["tags"] }))).toContain("does not declare preserved order")
  })

  it("never allows search on a codec field", () => {
    expect(refusal(() => define({ searchableColumns: ["price"] }))).toBe(`Entity "ledger" field "price" cannot be searchable: durable codec 'cents' stores an encoded form that has no text to search.`)
  })

  it("refuses a default sort whose codec preserves no order", () => {
    expect(refusal(() => define({ listDefaults: { sortColumn: "cost" } }))).toContain("default sort field \"cost\"")
  })

  it("refuses a codec on a key the framework itself compares", () => {
    expect(refusal(() => define({}, { id: { type: "custom", durableCodec: "cents" } }))).toBe(`Entity "ledger" primary key field "id" cannot use a durable codec.`)
    expect(refusal(() => define({}, { tenantId: { type: "custom", durableCodec: "cents" } }))).toContain("tenant field \"tenantId\"")
  })

  it("refuses a codec on a relation key", () => {
    expect(refusal(() => define({ relations: { owner: { kind: "many-to-one", target: () => ({}), localKey: "price", targetKey: "id" } } }))).toContain("relation key field \"price\"")
  })

  it("refuses a codec that is not registered, a registry key that is not an own property, and a codec on a plain field", () => {
    expect(refusal(() => define({ durableCodecs: {} }))).toContain("requires a registered durable codec")
    expect(refusal(() => define({}, { price: { type: "custom", durableCodec: "constructor" } }))).toContain("requires a registered durable codec")
    expect(refusal(() => define({}, { label: { type: "string", durableCodec: "cents" } }))).toContain("not a custom field")
  })

  it("names the role of every structural field a codec cannot take", () => {
    const codecField = { type: "custom", durableCodec: "cents" }
    expect(refusal(() => define({ entityScope: { kind: "application", field: "price" } }))).toBe(`Entity "ledger" entity scope field "price" cannot use a durable codec.`)
    expect(refusal(() => define({ lifecycle: { kind: "soft-delete", deletedAtField: "price" } }))).toBe(`Entity "ledger" soft-delete field "price" cannot use a durable codec.`)
    expect(refusal(() => defineEntityWithDeletedAt("gone")))
      .toBe(`Entity "ledger" soft-delete field "gone" cannot use a durable codec.`)
    expect(refusal(() => define({}, { version: codecField }))).toBe(`Entity "ledger" version field "version" cannot use a durable codec.`)
    expect(refusal(() => define({ relations: { owner: { kind: "many-to-one", target: () => ({}), localKey: "price", targetKey: "id" } } }))).toBe(`Entity "ledger" relation key field "price" cannot use a durable codec.`)
  })

  it("allows a relation key, scope and lifecycle field that are not codec fields next to codec fields", () => {
    expect(() => define({ relations: { owner: { kind: "many-to-one", target: () => ({}), localKey: "label", targetKey: "id" } } })).not.toThrow(/durable codec/)
  })

  it("states each filterable, sortable and default-sort refusal exactly, and allows what the codec preserves", () => {
    expect(refusal(() => define({ filterableColumns: ["label", "tags"] }))).toBe(`Entity "ledger" field "tags" cannot be filterable: durable codec 'tags' does not declare preserved equality.`)
    expect(refusal(() => define({ listDefaults: { sortColumn: "tags" } }))).toBe(`Entity "ledger" default sort field "tags" cannot be sorted: durable codec 'tags' does not declare preserved order.`)
    expect(() => define({ filterableColumns: ["cost"], sortableColumns: ["price", "label"], listDefaults: { sortColumn: "label" } })).not.toThrow()
    expect(() => define({ sortableColumns: ["price"], listDefaults: { sortColumn: "price" } })).not.toThrow()
    expect(() => define({ searchableColumns: ["label"] })).not.toThrow()
  })

  it("stamps no codec registry on an entity without codec fields, and a frozen one on an entity with them", () => {
    const plain = defineEntity<Row>({
      moduleKey: "plain.entries", entity: { name: "plain", primaryKey: "id", fields: { id: { type: "string" } } } as never, durableCodecs: {},
      entityScope: { kind: "platform", acknowledged: true }, policy: { skipCapabilityCheck: true }, routes: { list: false, detail: false, create: false, update: false, delete: false },
    } as never)
    expect(plain.entity.durableCodecs).toBeUndefined()
    expect(Object.isFrozen(define().entity.durableCodecs)).toBe(true)
  })
})

function defineEntityWithDeletedAt(field: string) {
  return defineEntity<Row>({
    moduleKey: "ledger.entries",
    entity: { name: "ledger", primaryKey: "id", deletedAtField: field, fields: { id: { type: "string" }, [field]: { type: "custom", durableCodec: "cents" } } } as never,
    entityScope: { kind: "platform", acknowledged: true }, policy: { skipCapabilityCheck: true }, routes: { list: false, detail: false, create: false, update: false, delete: false },
    durableCodecs: codecRegistry,
  } as never)
}
