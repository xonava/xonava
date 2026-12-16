import { describe, expect, expectTypeOf, it } from "vitest"
import { ConfigurationError } from "@xonava/core/domain"
import { compileContractSchema, contractSchema as s, isContractSchema, type InferContractSchema } from "../contractSchema"
import { validateJsonSchema } from "@xonava/core/serialization"

const accepts = (schema: ReturnType<typeof compileContractSchema>, value: unknown): string[] => validateJsonSchema(schema, value, { resolve: () => undefined })

describe("contract schemas compile to the JSON Schema an entity field has", () => {
  it("describes each scalar as fieldSchema describes the same entity field", () => {
    expect(compileContractSchema(s.uuid(), "x")).toEqual({ type: "string", format: "uuid" })
    expect(compileContractSchema(s.integer({ minimum: 1, maximum: 9 }), "x")).toEqual({ type: "integer", minimum: 1, maximum: 9 })
    expect(compileContractSchema(s.number({ minimum: 0.5 }), "x")).toEqual({ type: "number", minimum: 0.5 })
    expect(compileContractSchema(s.decimal({ precision: 8, scale: 2 }), "x")).toMatchObject({ type: "string", pattern: "^-?\\d+(?:\\.\\d+)?$" })
    expect(compileContractSchema(s.datetime(), "x")).toEqual({ type: "string", format: "date-time" })
    expect(compileContractSchema(s.enum(["a", "b"]), "x")).toEqual({ type: "string", enum: ["a", "b"] })
    expect(compileContractSchema(s.json(), "x")).toEqual({})
    expect(compileContractSchema(s.string({ minLength: 1, maxLength: 4, pattern: "^a" }), "x")).toEqual({ type: "string", minLength: 1, maxLength: 4, pattern: "^a" })
  })

  it("makes a nullable scalar, array and object accept null", () => {
    expect(compileContractSchema(s.string().nullable(), "x")).toEqual({ type: ["string", "null"] })
    expect(compileContractSchema(s.enum(["a"]).nullable(), "x")).toEqual({ type: ["string", "null"], enum: ["a", null] })
    expect(accepts(compileContractSchema(s.array(s.integer()).nullable(), "x"), null)).toEqual([])
    expect(accepts(compileContractSchema(s.object({ a: s.integer() }).nullable(), "x"), null)).toEqual([])
    expect(accepts(compileContractSchema(s.object({ a: s.integer() }), "x"), null)).not.toEqual([])
  })

  it("requires every property that is not optional and refuses any property it does not declare", () => {
    const schema = compileContractSchema(s.object({ b: s.string(), a: s.integer(), c: s.boolean().optional() }), "x")
    expect(schema).toMatchObject({ type: "object", required: ["a", "b"], additionalProperties: false })
    expect(accepts(schema, { a: 1, b: "x" })).toEqual([])
    expect(accepts(schema, { a: 1, b: "x", extra: 1 })).toEqual(['$: property "extra" is not allowed'])
    expect(accepts(schema, { a: 1 })).toEqual(['$: missing required property "b"'])
    expect(accepts(compileContractSchema(s.array(s.integer(), { minItems: 1, maxItems: 2 }), "x"), [])).toEqual(["$: fewer than 1 items"])
  })

  it("is deterministic: the order properties are declared in does not change the output", () => {
    expect(JSON.stringify(compileContractSchema(s.object({ a: s.integer(), b: s.string() }), "x"))).toBe(JSON.stringify(compileContractSchema(s.object({ b: s.string(), a: s.integer() }), "x")))
  })

  it("infers the TypeScript type from the same declaration", () => {
    const schema = s.object({ id: s.uuid(), tags: s.array(s.enum(["a", "b"])), note: s.string().nullable().optional(), meta: s.json() })
    expectTypeOf<InferContractSchema<typeof schema>>().toEqualTypeOf<{ id: string; tags: readonly ("a" | "b")[]; meta: import("../contractSchema").ContractJson; note?: string | null }>()
  })
})

describe("contract schemas fail closed", () => {
  it("refuses an invalid keyword, an empty enum and a bad pattern", () => {
    expect(() => s.string({ minLength: -1 })).toThrow(ConfigurationError)
    expect(() => s.string({ minLength: 5, maxLength: 2 })).toThrow("minLength must not exceed")
    expect(() => s.string({ pattern: "(" })).toThrow("not a valid regular expression")
    expect(() => s.integer({ minimum: 1.5 })).toThrow("safe integer")
    expect(() => s.integer({ minimum: 5, maximum: 1 })).toThrow("must not exceed")
    expect(() => s.number({ maximum: Number.NaN })).toThrow("finite")
    expect(() => s.enum([] as never)).toThrow("at least one string value")
    expect(() => s.enum(["a", "a"])).toThrow("each once")
    expect(() => s.array(s.integer(), { minItems: 3, maxItems: 1 })).toThrow("minItems must not exceed")
    expect(() => s.array(s.integer().optional())).toThrow("cannot be optional")
  })

  it("refuses a property that is not a schema, a prototype key and a type it cannot describe", () => {
    expect(() => s.object({ a: { node: {} } as never })).toThrow("must be a schema made with contractSchema")
    expect(() => s.object(JSON.parse('{"__proto__": 1}') as never)).toThrow('cannot declare a property named "__proto__"')
    expect(() => s.object(null as never)).toThrow("record of property schemas")
    expect(() => compileContractSchema(s.decimal({ precision: 8, scale: 2 }).nullable(), "x")).not.toThrow()
  })

  it("accepts only what the builders made: a copy, a JSON round trip and a cast are refused", () => {
    const original = s.object({ a: s.integer() })
    expect(isContractSchema(original)).toBe(true)
    expect(isContractSchema({ ...original })).toBe(false)
    expect(isContractSchema(JSON.parse(JSON.stringify(original)))).toBe(false)
    expect(() => compileContractSchema({ ...original }, "x")).toThrow("must be a schema made with contractSchema")
    expect(() => compileContractSchema({ node: { kind: "field", descriptor: { type: "string" }, keywords: {} }, isOptional: false } as never, "x")).toThrow(ConfigurationError)
  })

  it("refuses a schema nested deeper than 16 levels", () => {
    let schema: ReturnType<typeof s.object> = s.object({ a: s.integer() })
    for (let level = 0; level < 20; level++) schema = s.object({ n: schema })
    expect(() => compileContractSchema(schema, "x")).toThrow("nests deeper than 16 levels")
  })
})
