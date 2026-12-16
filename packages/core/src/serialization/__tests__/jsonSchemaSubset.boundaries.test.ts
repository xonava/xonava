import { describe, expect, it } from "vitest"
import { unsupportedSchemaKeywords, validateJsonSchema, type JsonSchema } from "../jsonSchemaSubset"

const ctx = { resolve: (ref: string): JsonSchema | undefined => (ref === "#/s/str" ? { type: "string" } : undefined) }
const v = (schema: JsonSchema, value: unknown) => validateJsonSchema(schema, value, ctx)

describe("every asserted keyword is accepted and every annotation ignored", () => {
  it.each(["$ref", "type", "enum", "const", "properties", "required", "additionalProperties", "items", "oneOf", "allOf", "minimum", "maximum", "minLength", "maxLength", "pattern", "format", "minItems", "maxItems"])("asserts %s", (keyword) => {
    expect(unsupportedSchemaKeywords({ [keyword]: keyword === "properties" ? {} : keyword === "$ref" ? "#/s/str" : null } as JsonSchema)).toEqual([])
  })
  it.each(["description", "title", "default", "example", "examples", "contentMediaType", "contentSchema", "$comment", "x-anything"])("annotates %s", (keyword) => {
    expect(unsupportedSchemaKeywords({ [keyword]: "text" })).toEqual([])
    expect(v({ [keyword]: "text" }, 1)).toEqual([])
  })
  it("refuses an unknown keyword, at the path it is found, in every nested position", () => {
    expect(unsupportedSchemaKeywords({ not: {} })).toEqual(['#: keyword "not" is not supported by the harness'])
    expect(unsupportedSchemaKeywords({ properties: { a: { not: {} } } })).toEqual(['#/properties/a: keyword "not" is not supported by the harness'])
    expect(unsupportedSchemaKeywords({ items: { not: {} } })).toEqual(['#/items: keyword "not" is not supported by the harness'])
    expect(unsupportedSchemaKeywords({ additionalProperties: { not: {} } })).toEqual(['#/additionalProperties: keyword "not" is not supported by the harness'])
    expect(unsupportedSchemaKeywords({ oneOf: [{}, { not: {} }] })).toEqual(['#/oneOf/1: keyword "not" is not supported by the harness'])
    expect(unsupportedSchemaKeywords({ allOf: [{ not: {} }] })).toEqual(['#/allOf/0: keyword "not" is not supported by the harness'])
    expect(unsupportedSchemaKeywords({ properties: { a: true, b: { type: "string" } }, items: false, additionalProperties: true })).toEqual([])
    expect(unsupportedSchemaKeywords(true)).toEqual([])
    expect(unsupportedSchemaKeywords({ "x-y": { not: {} }, description: { not: {} } })).toEqual([])
    expect(unsupportedSchemaKeywords({ properties: "nope", oneOf: "nope", allOf: { not: {} } })).toEqual([])
    expect(() => v({ not: {} }, 1)).toThrow('schema keyword "not" is not supported')
  })
})

describe("boundaries", () => {
  it("minimum, maximum, lengths and item counts are inclusive", () => {
    expect(v({ minimum: 1, maximum: 3 }, 1)).toEqual([])
    expect(v({ minimum: 1, maximum: 3 }, 3)).toEqual([])
    expect(v({ minimum: 1 }, 0)).toEqual(["$: 0 is below the minimum 1"])
    expect(v({ maximum: 3 }, 4)).toEqual(["$: 4 is above the maximum 3"])
    expect(v({ minLength: 2, maxLength: 3 }, "ab")).toEqual([])
    expect(v({ minLength: 2, maxLength: 3 }, "abc")).toEqual([])
    expect(v({ minLength: 2 }, "a")).toEqual(["$: shorter than 2"])
    expect(v({ maxLength: 3 }, "abcd")).toEqual(["$: longer than 3"])
    expect(v({ minItems: 1, maxItems: 2 }, [1])).toEqual([])
    expect(v({ minItems: 1, maxItems: 2 }, [1, 2])).toEqual([])
    expect(v({ minItems: 1 }, [])).toEqual(["$: fewer than 1 items"])
    expect(v({ maxItems: 1 }, [1, 2])).toEqual(["$: more than 1 items"])
  })
  it("applies number keywords to numbers only, string keywords to strings only and array keywords to arrays only", () => {
    expect(v({ minimum: 5, minLength: 5, minItems: 5, pattern: "^x", format: "uuid" }, null)).toEqual([])
    expect(v({ maxLength: 1, pattern: "^x" }, 99)).toEqual([])
    expect(v({ minimum: 5, maxItems: 0 }, "a")).toEqual([])
    expect(v({ required: ["a"], properties: { a: { type: "string" } } }, "str")).toEqual([])
    expect(v({ items: { type: "string" } }, "str")).toEqual([])
  })
  it("asserts pattern, uuid and date-time formats and ignores other formats", () => {
    expect(v({ pattern: "^a" }, "ab")).toEqual([])
    expect(v({ pattern: "^a" }, "ba")).toEqual(["$: does not match ^a"])
    expect(v({ pattern: "b" }, "ab")).toEqual([])
    const uuid = "123e4567-e89b-12d3-a456-426614174000"
    expect(v({ format: "uuid" }, uuid)).toEqual([])
    expect(v({ format: "uuid" }, uuid.toUpperCase())).toEqual([])
    for (const bad of [`x${uuid}`, `${uuid}x`, uuid.slice(1), uuid.replace(/-/g, ""), `${uuid.slice(0, 35)}g`, "123e4567-e89b-12d3-a456-42661417400", "123e4567-e89b-12d3-a45-426614174000", "123e4567-e89b-12d-a456-426614174000", "123e4567-e89-12d3-a456-426614174000", "123e456-e89b-12d3-a456-426614174000"]) {
      expect(v({ format: "uuid" }, bad)).toEqual(["$: not a UUID"])
    }
    for (const ok of ["2026-01-02T03:04:05Z", "2026-01-02T03:04:05.123Z", "2026-01-02T03:04:05+01:00", "2026-01-02t03:04:05z"]) expect(v({ format: "date-time" }, ok)).toEqual([])
    for (const bad of ["x2026-01-02T03:04:05Z", "2026-01-02T03:04:05Zx", "2026-01-02T03:04:05", "26-01-02T03:04:05Z", "2026-1-02T03:04:05Z", "2026-01-2T03:04:05Z", "2026-01-02T3:04:05Z", "2026-01-02T03:4:05Z", "2026-01-02T03:04:5Z", "2026-01-02T03:04:05.Z", "2026-01-02T03:04:05+0100", "2026-01-02 03:04:05Z", "2026-01-02T03:04:05+1:00", "abcd-01-02T03:04:05Z", "2026-ab-02T03:04:05Z", "2026-01-abT03:04:05Z", "2026-01-02Tab:04:05Z", "2026-01-02T03:ab:05Z", "2026-01-02T03:04:abZ"]) {
      expect(v({ format: "date-time" }, bad)).toEqual(["$: not a date-time"])
    }
    expect(v({ format: "email" }, "nope")).toEqual([])
  })
})

describe("composition", () => {
  it("resolves refs, refuses an unresolved one and checks the referenced schema", () => {
    expect(v({ $ref: "#/s/str" }, "a")).toEqual([])
    expect(v({ $ref: "#/s/str" }, 1)).toEqual(["$: expected string, received integer"])
    expect(() => v({ $ref: "#/s/missing" }, 1)).toThrow('$ref "#/s/missing" does not resolve')
  })
  it("names types: integer, number, null, array, object and the union form", () => {
    expect(v({ type: "number" }, 1.5)).toEqual([])
    expect(v({ type: "integer" }, 1.5)).toEqual(["$: expected integer, received number"])
    expect(v({ type: ["string", "null"] }, null)).toEqual([])
    expect(v({ type: "array" }, {})).toEqual(["$: expected array, received object"])
    expect(v({ type: "object" }, [])).toEqual(["$: expected object, received array"])
    expect(v({ type: ["string", "null"] }, 1)).toEqual(["$: expected string or null, received integer"])
  })
  it("enum and const compare by value, and a boolean schema allows or forbids everything", () => {
    expect(v({ enum: ["a", null, { x: 1 }] }, { x: 1 })).toEqual([])
    expect(v({ enum: ["a"] }, "b")).toEqual(['$: "b" is not one of ["a"]'])
    expect(v({ const: 1 }, 1)).toEqual([])
    expect(v({ const: 1 }, 2)).toEqual(["$: expected 1"])
    expect(v(true, 1)).toEqual([])
    expect(v(false, 1)).toEqual(["$: no value is allowed here"])
    expect(v({ properties: { a: true, b: false } }, { a: 1 })).toEqual([])
    expect(v({ properties: { b: false } }, { b: 1 })).toEqual(["$.b: no value is allowed here"])
  })
  it("checks properties, required, additionalProperties and items, with their paths", () => {
    const schema: JsonSchema = { properties: { a: { type: "integer" } }, required: ["a", "b"], additionalProperties: false }
    expect(v(schema, { a: 1, b: 2 })).toEqual(['$: property "b" is not allowed'])
    expect(v(schema, {})).toEqual(['$: missing required property "a"', '$: missing required property "b"'])
    expect(v({ additionalProperties: { type: "string" } }, { x: 1, y: "s" })).toEqual(["$.x: expected string, received integer"])
    expect(v({ additionalProperties: true }, { x: 1 })).toEqual([])
    expect(v({}, { x: 1 })).toEqual([])
    expect(v({ properties: { a: { type: "string" } } }, { a: 1 })).toEqual(["$.a: expected string, received integer"])
    expect(v({ items: { type: "string" } }, ["a", 1])).toEqual(["$[1]: expected string, received integer"])
    expect(v({ properties: { toString: { type: "string" } } }, { toString: "x" })).toEqual([])
    expect(v({ required: "a" } as never, {})).toEqual([])
  })
  it("allOf needs every part and oneOf exactly one", () => {
    expect(v({ allOf: [{ type: "string" }, { minLength: 2 }] }, "a")).toEqual(["$: shorter than 2"])
    expect(v({ oneOf: [{ type: "string" }, { type: "integer" }] }, 1)).toEqual([])
    expect(v({ oneOf: [{ type: "string" }, { minLength: 1 }] }, "a")).toEqual(["$: matches 2 of the oneOf alternatives, expected exactly one"])
    expect(v({ oneOf: [{ type: "string" }, { type: "integer" }] }, true)).toEqual(["$: matches 0 of the oneOf alternatives, expected exactly one"])
  })
})
