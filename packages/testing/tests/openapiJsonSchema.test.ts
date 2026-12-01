import { describe, expect, it } from "vitest"
import { unsupportedSchemaKeywords, validateJsonSchema, type JsonSchema } from "../src/openapi/index.js"

const context = { resolve: (ref: string): JsonSchema | undefined => ref === "#/s/int" ? { type: "integer" } : undefined }
const check = (schema: JsonSchema, value: unknown) => validateJsonSchema(schema, value, context)

describe("the JSON Schema subset the OpenAPI generator emits", () => {
  it("checks types, with an integer being a number and null being its own type", () => {
    expect(check({ type: "string" }, "a")).toEqual([])
    expect(check({ type: "string" }, 1)).toEqual(["$: expected string, received integer"])
    expect(check({ type: "number" }, 1.5)).toEqual([])
    expect(check({ type: "number" }, 2)).toEqual([])
    expect(check({ type: "integer" }, 1.5)).toEqual(["$: expected integer, received number"])
    expect(check({ type: "boolean" }, true)).toEqual([])
    expect(check({ type: "object" }, [])).toEqual(["$: expected object, received array"])
    expect(check({ type: "array" }, [])).toEqual([])
    expect(check({ type: "null" }, null)).toEqual([])
    expect(check({ type: ["string", "null"] }, null)).toEqual([])
    expect(check({ type: ["string", "null"] }, 3)).toEqual(["$: expected string or null, received integer"])
  })

  it("checks enum and const by value", () => {
    expect(check({ enum: ["a", null] }, null)).toEqual([])
    expect(check({ enum: ["a"] }, "b")).toEqual(['$: "b" is not one of ["a"]'])
    expect(check({ enum: [{ x: 1 }] }, { x: 1 })).toEqual([])
    expect(check({ const: true }, true)).toEqual([])
    expect(check({ const: true }, false)).toEqual(["$: expected true"])
    expect(check({ const: null }, null)).toEqual([])
  })

  it("checks numbers, strings and arrays against their bounds", () => {
    expect(check({ minimum: 1, maximum: 3 }, 1)).toEqual([])
    expect(check({ minimum: 1, maximum: 3 }, 3)).toEqual([])
    expect(check({ minimum: 1 }, 0)).toEqual(["$: 0 is below the minimum 1"])
    expect(check({ maximum: 3 }, 4)).toEqual(["$: 4 is above the maximum 3"])
    expect(check({ minimum: 1 }, "x")).toEqual([])
    expect(check({ minLength: 2, maxLength: 3 }, "ab")).toEqual([])
    expect(check({ minLength: 2 }, "a")).toEqual(["$: shorter than 2"])
    expect(check({ maxLength: 1 }, "ab")).toEqual(["$: longer than 1"])
    expect(check({ pattern: "^a+$" }, "aa")).toEqual([])
    expect(check({ pattern: "^a+$" }, "b")).toEqual(["$: does not match ^a+$"])
    expect(check({ minItems: 1, maxItems: 2 }, [1])).toEqual([])
    expect(check({ minItems: 1 }, [])).toEqual(["$: fewer than 1 items"])
    expect(check({ maxItems: 1 }, [1, 2])).toEqual(["$: more than 1 items"])
    expect(check({ items: { type: "integer" } }, [1, "x"])).toEqual(["$[1]: expected integer, received string"])
  })

  it("asserts the uuid and date-time formats and leaves other formats alone", () => {
    expect(check({ format: "uuid" }, "0190f3a1-7b2c-7d4e-8f10-123456789abc")).toEqual([])
    expect(check({ format: "uuid" }, "nope")).toEqual(["$: not a UUID"])
    expect(check({ format: "date-time" }, "2026-01-02T03:04:05.678Z")).toEqual([])
    expect(check({ format: "date-time" }, "2026-01-02T03:04:05+01:00")).toEqual([])
    expect(check({ format: "date-time" }, "2026-01-02")).toEqual(["$: not a date-time"])
    expect(check({ format: "email" }, "nope")).toEqual([])
  })

  it("checks objects: properties, required, and additional properties", () => {
    const schema: JsonSchema = { type: "object", properties: { a: { type: "string" } }, required: ["a"], additionalProperties: false }
    expect(check(schema, { a: "x" })).toEqual([])
    expect(check(schema, {})).toEqual(['$: missing required property "a"'])
    expect(check(schema, { a: 1 })).toEqual(["$.a: expected string, received integer"])
    expect(check(schema, { a: "x", b: 1 })).toEqual(['$: property "b" is not allowed'])
    expect(check({ properties: { a: {} } }, { a: 1, b: 2 })).toEqual([])
    expect(check({ additionalProperties: true }, { b: 2 })).toEqual([])
    expect(check({ additionalProperties: { type: "string" } }, { b: 2 })).toEqual(["$.b: expected string, received integer"])
    expect(check({ properties: { a: { type: "string" } } }, { a: "x", constructor: 1 })).toEqual([])
    expect(check({ required: ["toString"] }, {})).toEqual(['$: missing required property "toString"'])
  })

  it("checks allOf, oneOf (exactly one) and boolean schemas", () => {
    expect(check({ allOf: [{ type: "string" }, { minLength: 2 }] }, "a")).toEqual(["$: shorter than 2"])
    expect(check({ oneOf: [{ type: "string" }, { type: "integer" }] }, 1)).toEqual([])
    expect(check({ oneOf: [{ type: "string" }, { type: "integer" }] }, null)).toEqual(["$: matches 0 of the oneOf alternatives, expected exactly one"])
    expect(check({ oneOf: [{ type: "number" }, { type: "integer" }] }, 1)).toEqual(["$: matches 2 of the oneOf alternatives, expected exactly one"])
    expect(check(true, 1)).toEqual([])
    expect(check(false, 1)).toEqual(["$: no value is allowed here"])
    expect(check({}, { anything: [1] })).toEqual([])
  })

  it("follows a local $ref and refuses one it cannot resolve", () => {
    expect(check({ $ref: "#/s/int" }, 1)).toEqual([])
    expect(check({ $ref: "#/s/int" }, "x")).toEqual(["$: expected integer, received string"])
    expect(() => check({ $ref: "#/s/none" }, 1)).toThrow('$: $ref "#/s/none" does not resolve')
  })

  it("refuses a keyword it cannot check instead of ignoring it, but ignores annotations", () => {
    expect(() => check({ anyOf: [{}] }, 1)).toThrow('schema keyword "anyOf" is not supported')
    expect(() => check({ properties: { a: { patternProperties: {} } } }, { a: 1 })).toThrow('$.a: schema keyword "patternProperties"')
    expect(check({ description: "d", title: "t", default: 1, example: 1, examples: [1], contentMediaType: "application/json", contentSchema: {}, $comment: "c", "x-extra": 1 }, 5)).toEqual([])
  })

  it("lists the unsupported keywords of a schema tree", () => {
    expect(unsupportedSchemaKeywords({ type: "object", properties: { a: { not: {} }, b: { items: { oneOf: [{ anyOf: [] }] } } }, additionalProperties: { dependentSchemas: {} }, allOf: [{ if: {} }] })).toEqual([
      '#/properties/a: keyword "not" is not supported by the harness',
      '#/properties/b/items/oneOf/0: keyword "anyOf" is not supported by the harness',
      '#/additionalProperties: keyword "dependentSchemas" is not supported by the harness',
      '#/allOf/0: keyword "if" is not supported by the harness',
    ])
    expect(unsupportedSchemaKeywords(true)).toEqual([])
    expect(unsupportedSchemaKeywords({ type: "object", properties: { a: true }, additionalProperties: false, contentSchema: { not: {} } })).toEqual([])
  })
})
