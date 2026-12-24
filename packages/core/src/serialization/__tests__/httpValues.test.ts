import { describe, expect, it } from "vitest"
import { mediaTypeAllowed, scalarFromText } from "../httpValues"
import { unsupportedSchemaKeywords, validateJsonSchema, type JsonSchema } from "../jsonSchemaSubset"

const context = { resolve: (): undefined => undefined }

describe("scalarFromText", () => {
  it.each<[string, string, unknown]>([
    ["integer", "5", 5], ["integer", "-0", -0], ["number", "1.5", 1.5], ["number", "1e+21", 1e21], ["number", "2E-2", 0.02], ["integer", "10", 10],
    ["boolean", "true", true], ["boolean", "false", false], ["string", "5", "5"],
    ["integer", "12", 12], ["integer", "-12", -12], ["number", "0.25", 0.25], ["number", "10.25", 10.25], ["number", "1e10", 1e10], ["number", "5E12", 5e12], ["number", "5e-12", 5e-12], ["number", "12.5e+12", 12.5e12],
    // Not such a value: the text stays, and the schema refuses it.
    ["integer", "", ""], ["integer", "05", "05"], ["integer", " 5", " 5"], ["integer", "5 ", "5 "], ["number", "0x10", "0x10"], ["number", "Infinity", "Infinity"],
    ["number", "1e400", "1e400"], ["number", ".5", ".5"], ["number", "1.", "1."], ["number", "x1", "x1"], ["number", "1x", "1x"], ["number", "-", "-"], ["number", "1e", "1e"], ["number", "1.5x", "1.5x"], ["boolean", "1", "1"], ["boolean", "TRUE", "TRUE"],
  ])("reads a %s from %j", (type, text, value) => {
    expect(Object.is(scalarFromText({ type }, text), value)).toBe(true)
  })

  it("keeps the text for a schema without a scalar type", () => {
    expect(scalarFromText(true, "5")).toBe("5")
    expect(scalarFromText({}, "true")).toBe("true")
  })
})

describe("mediaTypeAllowed", () => {
  it("compares the type and ignores parameters and case", () => {
    expect(mediaTypeAllowed(["text/csv"], "Text/CSV; charset=utf-8")).toBe(true)
    expect(mediaTypeAllowed(["text/csv", "text/plain"], "text/plain ")).toBe(true)
    expect(mediaTypeAllowed(["text/csv"], "text/csvx")).toBe(false)
    expect(mediaTypeAllowed(["text/csv"], "")).toBe(false)
    expect(mediaTypeAllowed(["text/csv"], null)).toBe(false)
    expect(mediaTypeAllowed(["text/csv"], undefined)).toBe(false)
  })

  it("takes anything, also nothing, for */*", () => {
    expect(mediaTypeAllowed(["*/*"], null)).toBe(true)
    expect(mediaTypeAllowed(["*/*"], "a/b")).toBe(true)
  })
})

const branch = (values: readonly string[], field: string): JsonSchema => ({
  type: "object", additionalProperties: false, required: ["kind", field], properties: { kind: { type: "string", enum: values }, [field]: { type: "string" } },
})
const union: JsonSchema = { oneOf: [branch(["card"], "last4"), branch(["iban", "sepa"], "iban")], discriminator: { propertyName: "kind" } }

describe("a discriminated oneOf", () => {
  it("accepts and refuses exactly what trying every branch does", () => {
    const plain: JsonSchema = { oneOf: (union as { oneOf: JsonSchema[] }).oneOf }
    const values = [undefined, "card", "iban", "sepa", "cash", 1]
    const fields = [{}, { last4: "1" }, { iban: "x" }, { last4: "1", iban: "x" }, { last4: 1 }]
    for (const kind of values) {
      for (const field of fields) {
        const instance = { ...(kind === undefined ? {} : { kind }), ...field }
        expect(validateJsonSchema(union, instance, context).length === 0, JSON.stringify(instance)).toBe(validateJsonSchema(plain, instance, context).length === 0)
      }
    }
    for (const other of [null, 5, "card", []]) expect(validateJsonSchema(union, other, context)).toHaveLength(1)
  })

  it("names what is wrong with the branch the value names", () => {
    expect(validateJsonSchema(union, { kind: "card" }, context)).toEqual(['$: missing required property "last4"'])
    expect(validateJsonSchema(union, { kind: "cash" }, context)).toEqual(['$.kind: "cash" does not name exactly one oneOf alternative'])
    expect(validateJsonSchema(union, {}, context)).toEqual(['$: missing required property "kind"'])
    expect(validateJsonSchema(union, [], context)).toEqual(["$: expected object, received array"])
  })

  it("finds a branch through a $ref and by const", () => {
    const target: JsonSchema = { type: "object", properties: { kind: { const: "a" } } }
    const schema: JsonSchema = { oneOf: [{ $ref: "#/a" }, true, { type: "object" }], discriminator: { propertyName: "kind" } }
    expect(validateJsonSchema(schema, { kind: "a" }, { resolve: () => target })).toEqual([])
  })

  it.each([
    { oneOf: [], discriminator: { propertyName: "kind", mapping: {} } },
    { oneOf: [], discriminator: {} },
    { oneOf: [], discriminator: "kind" },
    { discriminator: { propertyName: "kind" } },
  ])("refuses a discriminator it cannot check: %j", (schema) => {
    expect(() => validateJsonSchema(schema, { kind: "a" }, context)).toThrow("supported only as")
  })

  it("is a keyword the harness supports", () => {
    expect(unsupportedSchemaKeywords(union)).toEqual([])
  })
})
