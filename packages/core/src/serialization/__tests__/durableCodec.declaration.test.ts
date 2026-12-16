import { describe, expect, it } from "vitest"
import { ConfigurationError } from "../../domain/errors"
import { assertDurableCodecDeclaration, type DurableCodec } from "../durableCodec"

const codec = (extra: Record<string, unknown>): DurableCodec => ({ key: "k", encode: (value) => value, decode: (value) => value, ...extra } as DurableCodec)

describe("assertDurableCodecDeclaration", () => {
  it("accepts a codec that declares nothing, equality, or order with equality", () => {
    for (const extra of [{}, { preserves: {} }, { preserves: { equality: true } }, { preserves: { equality: true, order: true } }, { preserves: { equality: false, order: false } }, { encodedSchema: { type: "string" } }]) {
      expect(() => assertDurableCodecDeclaration(codec(extra), "k"), JSON.stringify(extra)).not.toThrow()
    }
  })

  it("refuses order without equality, unknown or non-boolean properties and a malformed preserves or schema", () => {
    const refusals: Array<[Record<string, unknown>, RegExp | string]> = [
      [{ preserves: { order: true } }, /order without preserved equality/],
      [{ preserves: { order: true, equality: false } }, /order without preserved equality/],
      [{ preserves: { equality: "yes" } }, /must be a boolean/],
      [{ preserves: { order: 1, equality: true } }, /must be a boolean/],
      [{ preserves: { collation: true } }, /unknown preserved property 'collation'/],
      [{ preserves: true }, "Durable codec 'k' declares a preserves value that is not an object. Fix: declare preserves as { equality?: boolean, order?: boolean }."],
      [{ preserves: null }, "Durable codec 'k' declares a preserves value that is not an object. Fix: declare preserves as { equality?: boolean, order?: boolean }."],
      [{ preserves: [] }, "Durable codec 'k' declares a preserves value that is not an object. Fix: declare preserves as { equality?: boolean, order?: boolean }."],
      [{ encodedSchema: "string" }, "Durable codec 'k' declares an encodedSchema that is not an object. Fix: declare a JSON schema object, or remove it."],
      [{ encodedSchema: null }, "Durable codec 'k' declares an encodedSchema that is not an object. Fix: declare a JSON schema object, or remove it."],
      [{ encodedSchema: [] }, "Durable codec 'k' declares an encodedSchema that is not an object. Fix: declare a JSON schema object, or remove it."],
    ]
    for (const [extra, message] of refusals) {
      expect(() => assertDurableCodecDeclaration(codec(extra), "k"), JSON.stringify(extra)).toThrow(ConfigurationError)
      expect(() => assertDurableCodecDeclaration(codec(extra), "k"), JSON.stringify(extra)).toThrow(message)
    }
  })
})
