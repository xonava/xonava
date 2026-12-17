import { afterEach, describe, expect, it, vi } from "vitest"
import { ConfigurationError, SchemaValidationError, ValidationError, toValidationSchema, toValidationSchemas } from "../index"
import type { StandardSchemaV1, StandardSchemaV1Result, ValidationSchema } from "../../kernel"

type Validate = (value: unknown) => unknown

/** A Standard Schema whose validate result is fully controlled by the test. */
function standard(validate: Validate, extra: Record<string, unknown> = {}): StandardSchemaV1<unknown, unknown> {
  return { ...extra, "~standard": { version: 1, vendor: "test", validate } } as unknown as StandardSchemaV1<unknown, unknown>
}

/** Accepts strings, upper-cases them; rejects anything else with one issue at `path`. */
function upper(path: unknown[] = ["name"]): Validate {
  return (value: unknown): StandardSchemaV1Result<string> =>
    typeof value === "string" ? { value: value.toUpperCase() } : { issues: [{ message: "Expected a string", path: path as never }] }
}

function thrown(fn: () => unknown): unknown {
  try {
    fn()
  } catch (error) {
    return error
  }
  throw new Error("expected a throw")
}

const unhandled = vi.fn()
afterEach(() => {
  process.off("unhandledRejection", unhandled)
  unhandled.mockReset()
})

describe("toValidationSchema", () => {
  it("returns a schema with parse and parseAsync unchanged, even when it also implements Standard Schema", () => {
    const validate = vi.fn()
    const zodLike = { parse: (v: unknown) => v, parseAsync: async (v: unknown) => v, "~standard": { version: 1, vendor: "zod", validate } }
    expect(toValidationSchema(zodLike)).toBe(zodLike)
    expect(validate).not.toHaveBeenCalled()
  })

  it("adapts a Standard Schema that has only one of parse and parseAsync", () => {
    const onlyParse = standard(upper(), { parse: () => "from parse" })
    const onlyParseAsync = standard(upper(), { parseAsync: async () => "from parseAsync" })
    expect(toValidationSchema(onlyParse).parse("a")).toBe("A")
    expect(toValidationSchema(onlyParseAsync).parse("b")).toBe("B")
  })

  it("keeps a value that is neither kind of schema exactly as given", () => {
    const parseOnly = { parse: (v: unknown) => v }
    expect(toValidationSchema(parseOnly as never)).toBe(parseOnly)
    for (const value of [null, undefined, 0, "schema", true]) expect(toValidationSchema(value as never)).toBe(value)
    const plainFunction = () => undefined
    expect(toValidationSchema(plainFunction as never)).toBe(plainFunction)
  })

  it("adapts a callable Standard Schema, as ArkType types are functions", () => {
    const callable = Object.assign(() => undefined, { "~standard": { version: 1, vendor: "arktype", validate: upper() } })
    const schema = toValidationSchema(callable as never)
    expect(schema).not.toBe(callable)
    expect(schema.parse("x")).toBe("X")
  })

  it("refuses a Standard Schema of another version or without a validate function", () => {
    const cases: unknown[] = [
      { "~standard": { version: 2, vendor: "v", validate: upper() } },
      { "~standard": { version: "1", vendor: "v", validate: upper() } },
      { "~standard": { version: 1, vendor: "v", validate: "not a function" } },
      { "~standard": { version: 1, vendor: "v" } },
      { "~standard": null },
      { "~standard": undefined },
    ]
    for (const schema of cases) {
      const error = thrown(() => toValidationSchema(schema as never))
      expect(error).toBeInstanceOf(ConfigurationError)
      expect((error as Error).message).toBe("Validation schema implements an unsupported Standard Schema version, and only version 1 is read. Fix: use a Standard Schema v1 validator.")
    }
  })

  it("returns the validated output from parse and parseAsync", async () => {
    const schema = toValidationSchema(standard(upper()))
    expect(schema.parse("abc")).toBe("ABC")
    await expect(schema.parseAsync("def")).resolves.toBe("DEF")
  })

  it("passes the input to validate exactly once per call", async () => {
    const validate = vi.fn(upper())
    const schema = toValidationSchema(standard(validate))
    const input = "same"
    schema.parse(input)
    await schema.parseAsync(input)
    expect(validate).toHaveBeenCalledTimes(2)
    expect(validate.mock.calls).toStrictEqual([[input], [input]])
  })

  it("parseAsync awaits an asynchronous validate", async () => {
    const schema = toValidationSchema(standard(async (value: unknown) => ({ value: `${String(value)}!` })))
    await expect(schema.parseAsync("ok")).resolves.toBe("ok!")
  })

  it("throws SchemaValidationError with normalized issues on failure", async () => {
    const symbol = Symbol("s")
    const schema = toValidationSchema(standard(upper(["a", 0, { key: "b" }, { key: 1 }, { key: symbol }, symbol, {}, { key: {} }, { key: null }, true, null])))
    const error = thrown(() => schema.parse(42)) as SchemaValidationError
    expect(error).toBeInstanceOf(SchemaValidationError)
    expect(error).toBeInstanceOf(ValidationError)
    expect(error.code).toBe("VALIDATION_ERROR")
    expect(error.publicCode).toBe("VALIDATION_ERROR")
    expect(error.safeMessage).toBe("Validation failed")
    expect(error.message).toBe("Schema validation failed")
    expect(error.name).toBe("SchemaValidationError")
    expect(error.details).toBeUndefined()
    expect(error.issues).toStrictEqual([{ message: "Expected a string", path: ["a", 0, "b", 1, symbol, symbol] }])
    await expect(schema.parseAsync(42)).rejects.toBeInstanceOf(SchemaValidationError)
  })

  it("defaults a missing or non-string message and a missing or non-array path", () => {
    const schema = toValidationSchema(standard(() => ({ issues: [{ message: 7 }, { path: "a.b" }, null, { message: "kept", path: ["x"] }] })))
    const error = thrown(() => schema.parse(undefined)) as SchemaValidationError
    expect(error.issues).toStrictEqual([
      { message: "Invalid value", path: [] },
      { message: "Invalid value", path: [] },
      { message: "Invalid value", path: [] },
      { message: "kept", path: ["x"] },
    ])
  })

  it("treats an empty issues array as a failure, as the specification requires", () => {
    const schema = toValidationSchema(standard(() => ({ issues: [], value: "ignored" })))
    const error = thrown(() => schema.parse("x")) as SchemaValidationError
    expect(error).toBeInstanceOf(SchemaValidationError)
    expect(error.issues).toStrictEqual([])
  })

  it("returns an undefined or falsy value when issues are absent", () => {
    expect(toValidationSchema(standard(() => ({ value: undefined }))).parse("x")).toBeUndefined()
    expect(toValidationSchema(standard(() => ({ value: 0 }))).parse("x")).toBe(0)
    expect(toValidationSchema(standard(() => ({ value: false, issues: undefined }))).parse("x")).toBe(false)
  })

  it("refuses a validate result that is not an object, or whose issues are not an array", async () => {
    for (const result of [undefined, null, "ok", 1]) {
      const error = thrown(() => toValidationSchema(standard(() => result)).parse("x"))
      expect(error).toBeInstanceOf(ConfigurationError)
      expect((error as Error).message).toBe("Standard Schema validate returned no result object, so the input cannot be judged. Fix: make validate return { value } or { issues }.")
      await expect(toValidationSchema(standard(async () => result)).parseAsync("x")).rejects.toThrow("Standard Schema validate returned no result object, so the input cannot be judged. Fix: make validate return { value } or { issues }.")
    }
    for (const issues of [null, "bad", { length: 1 }, 0]) {
      const error = thrown(() => toValidationSchema(standard(() => ({ issues }))).parse("x"))
      expect(error).toBeInstanceOf(ConfigurationError)
      expect((error as Error).message).toBe("Standard Schema validate returned issues that are not an array, so they cannot be reported. Fix: make validate return issues as an array.")
    }
  })

  it("parse refuses an asynchronous schema without leaving an unhandled rejection", async () => {
    process.on("unhandledRejection", unhandled)
    const rejecting = toValidationSchema(standard(() => Promise.reject(new Error("async failure"))))
    const resolving = toValidationSchema(standard(() => Promise.resolve({ value: 1 })))
    for (const schema of [rejecting, resolving]) {
      const error = thrown(() => schema.parse("x"))
      expect(error).toBeInstanceOf(ConfigurationError)
      expect((error as Error).message).toBe("Validation schema is asynchronous where synchronous validation is required; Fix: use a synchronous schema for path parameters and query strings.")
    }
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(unhandled).not.toHaveBeenCalled()
  })

  it("parse treats any thenable as asynchronous and a non-function then as a plain result", () => {
    const then = vi.fn()
    expect(thrown(() => toValidationSchema(standard(() => ({ then }))).parse("x"))).toBeInstanceOf(ConfigurationError)
    expect(then).toHaveBeenCalledTimes(1)
    expect(toValidationSchema(standard(() => ({ then: "no", value: "v" }))).parse("x")).toBe("v")
  })

  it("does not retain or expose the caller's issue objects", () => {
    const issues = [{ message: "m", path: ["p"] }]
    const error = new SchemaValidationError(issues)
    issues[0]!.message = "changed"
    issues[0]!.path.push("q")
    issues.push({ message: "added", path: [] })
    expect(error.issues).toStrictEqual([{ message: "m", path: ["p"] }])
    expect(Object.isFrozen(error.issues)).toBe(true)
    expect(Object.isFrozen(error.issues[0])).toBe(true)
    expect(Object.isFrozen(error.issues[0]!.path)).toBe(true)
  })
})

describe("toValidationSchemas", () => {
  it("adapts each schema, keeps parse-style schemas, and omits undefined entries", () => {
    const zodLike: ValidationSchema = { parse: v => v, parseAsync: async v => v }
    const input = { createBody: standard(upper()), updateBody: zodLike, listQuery: undefined }
    const result = toValidationSchemas(input)
    expect(Object.keys(result)).toStrictEqual(["createBody", "updateBody"])
    expect(result.updateBody).toBe(zodLike)
    expect(result.createBody?.parse("a")).toBe("A")
    expect(input.listQuery).toBeUndefined()
    expect(Object.keys(input)).toStrictEqual(["createBody", "updateBody", "listQuery"])
  })

  it("returns an empty object for an empty block", () => {
    expect(toValidationSchemas({})).toStrictEqual({})
  })
})
