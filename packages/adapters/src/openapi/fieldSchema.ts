import { ConfigurationError } from "@xonava/core/domain"
import type { FieldDescriptor } from "@xonava/core/persistence"
import type { DurableCodecRegistry } from "@xonava/core/serialization"
import type { OpenApiJson, OpenApiJsonObject } from "./types"

/** A decimal as the SQL drivers return it: a string, so no precision is lost. */
const DECIMAL_PATTERN = "^-?\\d+(?:\\.\\d+)?$"

function baseSchema(entity: string, field: string, descriptor: FieldDescriptor, codecs: DurableCodecRegistry | undefined): { schema: Record<string, OpenApiJson>; jsonType: string | undefined } {
  const where = `Entity "${entity}" field "${field}"`
  if (descriptor.scalar?.type === "custom") {
    throw new ConfigurationError(`${where} has a custom scalar that has no JSON Schema; it cannot be described in an OpenAPI document. Fix: give the custom scalar a JSON Schema, or leave the entity out of the document.`)
  }
  switch (descriptor.type) {
    // A durable-codec field travels in its encoded form, which the codec describes: no codec schema, no document.
    case "custom": {
      const key = descriptor.durableCodec
      const encoded = typeof key === "string" && codecs !== undefined && Object.hasOwn(codecs, key) ? codecs[key]?.encodedSchema : undefined
      if (encoded === undefined) throw new ConfigurationError(`${where} uses durable codec "${String(key)}", which declares no encodedSchema; it cannot be described in an OpenAPI document. Fix: declare encodedSchema on the codec.`)
      const schema = { ...encoded } as Record<string, OpenApiJson>
      return { schema, jsonType: typeof schema.type === "string" ? schema.type : undefined }
    }
    case "string": return { schema: { type: "string" }, jsonType: "string" }
    case "uuid": return { schema: { type: "string", format: "uuid" }, jsonType: "string" }
    case "number": return { schema: { type: "number" }, jsonType: "number" }
    case "boolean": return { schema: { type: "boolean" }, jsonType: "boolean" }
    case "integer": {
      const scalar = descriptor.scalar?.type === "integer" ? descriptor.scalar : undefined
      return {
        schema: { type: "integer", ...(scalar?.minimum !== undefined ? { minimum: scalar.minimum } : {}), ...(scalar?.maximum !== undefined ? { maximum: scalar.maximum } : {}) },
        jsonType: "integer",
      }
    }
    case "decimal": return { schema: { type: "string", pattern: DECIMAL_PATTERN, description: `Decimal(${String(descriptor.precision)},${String(descriptor.scale)}) as a string.` }, jsonType: "string" }
    case "datetime": return { schema: { type: "string", format: "date-time" }, jsonType: "string" }
    case "date": return { schema: { type: "string", description: "ISO 8601 date (YYYY-MM-DD) or date-time." }, jsonType: "string" }
    case "enum": {
      const values = descriptor.enumValues
      if (!Array.isArray(values) || values.length === 0) throw new ConfigurationError(`${where} is an enum without values; it cannot be described in an OpenAPI document. Fix: declare at least one enum value.`)
      return { schema: { type: "string", enum: [...values] }, jsonType: "string" }
    }
    // Any JSON value, null included.
    case "json": return { schema: {}, jsonType: undefined }
    default: throw new ConfigurationError(`${where} has field type "${String(descriptor.type)}", which cannot be described in an OpenAPI document. Fix: use a field type the document supports.`)
  }
}

/** The JSON Schema of one entity field, as it travels in a JSON request or response body. */
export function fieldSchema(entity: string, field: string, descriptor: FieldDescriptor, codecs?: DurableCodecRegistry): OpenApiJsonObject {
  const { schema, jsonType } = baseSchema(entity, field, descriptor, codecs)
  if (descriptor.nullable !== true || jsonType === undefined) return schema
  const { type: _type, enum: enumValues, ...rest } = schema
  return { ...rest, type: [jsonType, "null"], ...(enumValues === undefined ? {} : { enum: [...(enumValues as readonly string[]), null] }) }
}
