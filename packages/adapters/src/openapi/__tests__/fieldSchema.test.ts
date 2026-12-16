import { describe, expect, it } from "vitest"
import { ConfigurationError } from "@xonava/core/domain"
import type { FieldDescriptor } from "@xonava/core/persistence"
import { fieldSchema } from "../fieldSchema"

const schema = (descriptor: FieldDescriptor) => fieldSchema("order", "field", descriptor)

describe("field type to JSON Schema", () => {
  it.each<[FieldDescriptor, unknown]>([
    [{ type: "string" }, { type: "string" }],
    [{ type: "uuid" }, { type: "string", format: "uuid" }],
    [{ type: "number" }, { type: "number" }],
    [{ type: "boolean" }, { type: "boolean" }],
    [{ type: "integer" }, { type: "integer" }],
    [{ type: "datetime" }, { type: "string", format: "date-time" }],
    [{ type: "date" }, { type: "string", description: "ISO 8601 date (YYYY-MM-DD) or date-time." }],
    [{ type: "enum", enumValues: ["b", "a"] }, { type: "string", enum: ["b", "a"] }],
    [{ type: "decimal", precision: 10, scale: 2 }, { type: "string", pattern: "^-?\\d+(?:\\.\\d+)?$", description: "Decimal(10,2) as a string." }],
    [{ type: "json" }, {}],
  ])("maps %j", (descriptor, expected) => {
    expect(schema(descriptor)).toEqual(expected)
  })

  it("applies the bounds of an integer scalar, and only those", () => {
    expect(schema({ type: "integer", scalar: { type: "integer", minimum: 1, maximum: 9 } })).toEqual({ type: "integer", minimum: 1, maximum: 9 })
    expect(schema({ type: "integer", scalar: { type: "integer", minimum: 0 } })).toEqual({ type: "integer", minimum: 0 })
    expect(schema({ type: "integer", scalar: { type: "integer", maximum: 0 } })).toEqual({ type: "integer", maximum: 0 })
    expect(schema({ type: "integer", scalar: { type: "integer" } })).toEqual({ type: "integer" })
    expect(schema({ type: "string", scalar: { type: "string", format: "email" } })).toEqual({ type: "string" })
    expect(schema({ type: "number", scalar: { type: "integer", minimum: 1 } })).toEqual({ type: "number" })
    expect(schema({ type: "integer", scalar: { type: "string" } })).toEqual({ type: "integer" })
  })

  it("lets a nullable field be null", () => {
    expect(schema({ type: "string", nullable: true })).toEqual({ type: ["string", "null"] })
    expect(schema({ type: "uuid", nullable: true })).toEqual({ type: ["string", "null"], format: "uuid" })
    expect(schema({ type: "integer", nullable: true, scalar: { type: "integer", minimum: 1 } })).toEqual({ type: ["integer", "null"], minimum: 1 })
    expect(schema({ type: "enum", enumValues: ["a"], nullable: true })).toEqual({ type: ["string", "null"], enum: ["a", null] })
    expect(schema({ type: "number", nullable: true })).toEqual({ type: ["number", "null"] })
    expect(schema({ type: "boolean", nullable: true })).toEqual({ type: ["boolean", "null"] })
    expect(schema({ type: "decimal", precision: 4, scale: 1, nullable: true })).toEqual({ type: ["string", "null"], pattern: "^-?\\d+(?:\\.\\d+)?$", description: "Decimal(4,1) as a string." })
    expect(schema({ type: "datetime", nullable: true })).toEqual({ type: ["string", "null"], format: "date-time" })
    expect(schema({ type: "date", nullable: true })).toEqual({ type: ["string", "null"], description: "ISO 8601 date (YYYY-MM-DD) or date-time." })
    expect(schema({ type: "json", nullable: true })).toEqual({})
    expect(schema({ type: "string", nullable: false })).toEqual({ type: "string" })
  })

  it("refuses a type that cannot be described, naming the entity and the field", () => {
    expect(() => fieldSchema("order", "blob", { type: "custom" })).toThrow(new ConfigurationError('Entity "order" field "blob" uses durable codec "undefined", which declares no encodedSchema; it cannot be described in an OpenAPI document. Fix: declare encodedSchema on the codec.'))
    expect(() => fieldSchema("order", "blob", { type: "bytes" as never })).toThrow('field type "bytes"')
    expect(() => fieldSchema("order", "money", { type: "string", scalar: { type: "custom", durableCodec: "money" } })).toThrow(new ConfigurationError('Entity "order" field "money" has a custom scalar that has no JSON Schema; it cannot be described in an OpenAPI document. Fix: give the custom scalar a JSON Schema, or leave the entity out of the document.'))
    expect(() => fieldSchema("order", "kind", { type: "enum" })).toThrow(new ConfigurationError('Entity "order" field "kind" is an enum without values; it cannot be described in an OpenAPI document. Fix: declare at least one enum value.'))
    expect(() => fieldSchema("order", "kind", { type: "enum", enumValues: [] })).toThrow("enum without values")
  })
})

describe("a durable-codec field", () => {
  const codecs = {
    cents: { key: "cents", encode: String, decode: String, encodedSchema: { type: "string", pattern: "^\\d{20}$" } },
    bare: { key: "bare", encode: String, decode: String },
    anything: { key: "anything", encode: String, decode: String, encodedSchema: {} },
  }

  it("is described as the codec describes its encoded form, which is the wire form", () => {
    expect(fieldSchema("order", "price", { type: "custom", durableCodec: "cents" }, codecs)).toEqual({ type: "string", pattern: "^\\d{20}$" })
    expect(fieldSchema("order", "price", { type: "custom", durableCodec: "cents", nullable: true }, codecs)).toEqual({ type: ["string", "null"], pattern: "^\\d{20}$" })
    expect(fieldSchema("order", "price", { type: "custom", durableCodec: "anything" }, codecs)).toEqual({})
  })

  it("never shares the codec's schema object with the document", () => {
    const described = fieldSchema("order", "price", { type: "custom", durableCodec: "cents" }, codecs)
    expect(described).not.toBe(codecs.cents.encodedSchema)
  })

  it("refuses a codec that declares no encoded schema, an unregistered codec and a prototype key", () => {
    expect(() => fieldSchema("order", "price", { type: "custom", durableCodec: "bare" }, codecs)).toThrow(/declares no encodedSchema/)
    expect(() => fieldSchema("order", "price", { type: "custom", durableCodec: "missing" }, codecs)).toThrow(/declares no encodedSchema/)
    expect(() => fieldSchema("order", "price", { type: "custom", durableCodec: "toString" }, codecs)).toThrow(/declares no encodedSchema/)
    expect(() => fieldSchema("order", "price", { type: "custom", durableCodec: "cents" })).toThrow(/declares no encodedSchema/)
  })
})
