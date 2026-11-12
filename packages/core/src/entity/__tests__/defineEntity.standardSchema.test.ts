import { describe, expect, expectTypeOf, it } from "vitest"
import { ConfigurationError, SchemaValidationError } from "../../domain"
import type { StandardSchemaV1 } from "../../kernel"
import { defineEntity } from "../defineEntity"

type Row = { id: string; tenantId: string; name: string; version: number }
type Body = { name: string }

/** A Standard Schema built as a plain object, the way Valibot builds schemas. */
function bodySchema(): StandardSchemaV1<unknown, Body> & { nested: { depth: number } } {
  return {
    nested: { depth: 1 },
    "~standard": {
      version: 1,
      vendor: "plain",
      validate: (value: unknown) =>
        typeof value === "object" && value !== null && typeof (value as { name?: unknown }).name === "string"
          ? { value: { name: (value as Body).name } }
          : { issues: [{ message: "name is required", path: [{ key: "name" }] }] },
    },
  }
}

function define(validation: Record<string, unknown>) {
  return defineEntity<Row, Body, Body>({
    moduleKey: "tenant.people",
    entity: {
      name: "person",
      primaryKey: "id",
      tenantField: "tenantId",
      versionField: "version",
      fields: { id: { type: "string" }, tenantId: { type: "string" }, name: { type: "string" }, version: { type: "number" } },
    },
    entityScope: { kind: "tenant" },
    policy: { skipCapabilityCheck: true },
    validation: validation as never,
  })
}

describe("defineEntity with Standard Schema validation", () => {
  it("adapts Standard Schemas so the compiled definition exposes parse and parseAsync", async () => {
    const compiled = define({ createBody: bodySchema(), updateBody: bodySchema() })
    expect(compiled.validation.createBody?.parse({ name: "Ada", extra: true })).toStrictEqual({ name: "Ada" })
    await expect(compiled.validation.updateBody?.parseAsync({ name: "Lin" })).resolves.toStrictEqual({ name: "Lin" })
    expect(() => compiled.validation.createBody?.parse({})).toThrow(SchemaValidationError)
  })

  it("leaves the caller's plain-object schema unfrozen and unchanged", () => {
    const schema = bodySchema()
    define({ createBody: schema, updateBody: schema })
    expect(Object.isFrozen(schema)).toBe(false)
    expect(Object.isFrozen(schema.nested)).toBe(false)
    expect(Object.isFrozen(schema["~standard"])).toBe(false)
  })

  it("keeps Zod-style schema instances as the same object", () => {
    class ZodLike {
      parse(v: unknown) { return v as Body }
      async parseAsync(v: unknown) { return v as Body }
    }
    const zodLike = new ZodLike()
    const compiled = define({ createBody: zodLike, updateBody: zodLike })
    expect(compiled.validation.createBody).toBe(zodLike)
    expect(compiled.validation.updateBody).toBe(zodLike)
  })

  it("still requires create and update schemas, and refuses an unsupported Standard Schema version", () => {
    expect(() => define({ updateBody: bodySchema() })).toThrow("enables create but provides no createBody validation schema")
    expect(() => define({ createBody: bodySchema() })).toThrow("enables update but provides no updateBody validation schema")
    const wrongVersion = { "~standard": { version: 0, vendor: "old", validate: () => ({ value: {} }) } }
    expect(() => define({ createBody: wrongVersion, updateBody: bodySchema() })).toThrow(ConfigurationError)
  })

  it("infers body types from a Standard Schema's output type", () => {
    const compiled = defineEntity({
      moduleKey: "tenant.people",
      entity: {
        name: "person",
        primaryKey: "id",
        tenantField: "tenantId",
        versionField: "version",
        fields: { id: { type: "string" }, tenantId: { type: "string" }, name: { type: "string" }, version: { type: "number" } },
      } as never,
      entityScope: { kind: "tenant" },
      policy: { skipCapabilityCheck: true },
      validation: { createBody: bodySchema(), updateBody: bodySchema() },
    })
    expectTypeOf(compiled.validation.createBody!.parse).returns.toEqualTypeOf<Body>()
  })
})
