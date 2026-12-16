import { ConfigurationError } from "@xonava/core/domain"
import type { FieldDescriptor } from "@xonava/core/persistence"
import { fieldSchema } from "./fieldSchema"
import type { OpenApiJson, OpenApiJsonObject } from "./types"

/**
 * The schemas a route contract declares its input and output with. A scalar is an entity field descriptor
 * (`FieldDescriptor`), so it is described in a document exactly as an entity field is (`fieldSchema`): one machinery for entity
 * fields and for operation bodies. Objects and arrays compose them. The same declaration gives the JSON Schema of the document
 * and the TypeScript type of the client, so the two cannot disagree.
 */

declare const VALUE: unique symbol
declare const OPTIONAL: unique symbol

const schemaRegistry = new WeakSet<object>()
const MAX_DEPTH = 16
const MAX_PROPERTIES = 256

/** The shape a schema compiles from: plain data, so a contract is inspectable and JSON-serializable. */
export type ContractNode =
  | { readonly kind: "field"; readonly descriptor: FieldDescriptor; readonly keywords: Readonly<Record<string, number | string>> }
  | { readonly kind: "array"; readonly item: ContractSchemaLike; readonly nullable: boolean; readonly minItems?: number; readonly maxItems?: number }
  | { readonly kind: "object"; readonly properties: Readonly<Record<string, ContractSchemaLike>>; readonly nullable: boolean }

/** A schema whose value type is `T`. `O` is `true` for a property that may be absent. */
export interface ContractSchema<T = unknown, O extends boolean = boolean> {
  readonly node: ContractNode
  readonly isOptional: boolean
  readonly [VALUE]?: T
  readonly [OPTIONAL]?: O
  /** The value may also be `null`. */
  nullable(): ContractSchema<T | null, O>
  /** The property may be absent from the object that holds it. */
  optional(): ContractSchema<T, true>
}
export type ContractSchemaLike = ContractSchema<any, boolean>

/** The TypeScript type a schema describes: what the client sends for an input schema and receives for an output schema. */
export type InferContractSchema<S> = S extends ContractSchema<infer T, any> ? T : never
type Simplify<T> = { [K in keyof T]: T[K] } & {}
type OptionalKeys<P> = { [K in keyof P]: P[K] extends ContractSchema<any, true> ? K : never }[keyof P]
export type InferContractObject<P extends Readonly<Record<string, ContractSchemaLike>>> = Simplify<
  { [K in Exclude<keyof P, OptionalKeys<P>>]: InferContractSchema<P[K]> } & { [K in OptionalKeys<P>]?: InferContractSchema<P[K]> }
>
/** Any JSON value, as a `json` schema describes it. */
export type ContractJson = null | boolean | number | string | readonly ContractJson[] | { readonly [key: string]: ContractJson }

function build<T, O extends boolean>(node: ContractNode, isOptional: boolean): ContractSchema<T, O> {
  const schema: ContractSchema<T, O> = {
    node,
    isOptional,
    nullable: () => build<T | null, O>(node.kind === "field" ? { ...node, descriptor: { ...node.descriptor, nullable: true } } : { ...node, nullable: true }, isOptional),
    optional: () => build<T, true>(node, true),
  }
  schemaRegistry.add(schema)
  return Object.freeze(schema)
}

function field<T>(descriptor: FieldDescriptor, keywords: Record<string, number | string> = {}): ContractSchema<T, false> {
  return build<T, false>({ kind: "field", descriptor: Object.freeze({ ...descriptor }), keywords: Object.freeze({ ...keywords }) }, false)
}

function nonNegativeInteger(name: string, value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new ConfigurationError(`${name} must be a non-negative integer.`)
  return value
}

function finiteNumber(name: string, value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new ConfigurationError(`${name} must be a finite number.`)
  return value
}

function bounds(options: { readonly minimum?: number; readonly maximum?: number } | undefined, label: string, integer: boolean): { minimum?: number; maximum?: number } {
  const result: { minimum?: number; maximum?: number } = {}
  const check = (name: string, value: unknown): number => {
    const number = finiteNumber(`${label} ${name}`, value)
    if (integer && !Number.isSafeInteger(number)) throw new ConfigurationError(`${label} ${name} must be a safe integer.`)
    return number
  }
  if (options?.minimum !== undefined) result.minimum = check("minimum", options.minimum)
  if (options?.maximum !== undefined) result.maximum = check("maximum", options.maximum)
  if (result.minimum !== undefined && result.maximum !== undefined && result.minimum > result.maximum) throw new ConfigurationError(`${label} minimum must not exceed its maximum.`)
  return result
}

/** The builders. Each returns a schema with `.nullable()` and `.optional()`. */
export const contractSchema = {
  string(options?: { readonly minLength?: number; readonly maxLength?: number; readonly pattern?: string }): ContractSchema<string, false> {
    const keywords: Record<string, number | string> = {}
    if (options?.minLength !== undefined) keywords.minLength = nonNegativeInteger("string minLength", options.minLength)
    if (options?.maxLength !== undefined) keywords.maxLength = nonNegativeInteger("string maxLength", options.maxLength)
    if (typeof keywords.minLength === "number" && typeof keywords.maxLength === "number" && keywords.minLength > keywords.maxLength) throw new ConfigurationError("string minLength must not exceed its maxLength.")
    if (options?.pattern !== undefined) {
      if (typeof options.pattern !== "string") throw new ConfigurationError("string pattern must be a string.")
      try { new RegExp(options.pattern, "u") } catch { throw new ConfigurationError(`string pattern "${options.pattern}" is not a valid regular expression. Fix: pass a pattern that compiles with the "u" flag.`) }
      keywords.pattern = options.pattern
    }
    return field<string>({ type: "string" }, keywords)
  },
  uuid: (): ContractSchema<string, false> => field<string>({ type: "uuid" }),
  number(options?: { readonly minimum?: number; readonly maximum?: number }): ContractSchema<number, false> {
    return field<number>({ type: "number" }, bounds(options, "number", false))
  },
  integer(options?: { readonly minimum?: number; readonly maximum?: number }): ContractSchema<number, false> {
    return field<number>({ type: "integer", scalar: { type: "integer", ...bounds(options, "integer", true) } })
  },
  boolean: (): ContractSchema<boolean, false> => field<boolean>({ type: "boolean" }),
  /** A decimal travels as a string, as the SQL drivers return it. */
  decimal: (options: { readonly precision: number; readonly scale: number }): ContractSchema<string, false> => field<string>({ type: "decimal", precision: options.precision, scale: options.scale }),
  datetime: (): ContractSchema<string, false> => field<string>({ type: "datetime" }),
  date: (): ContractSchema<string, false> => field<string>({ type: "date" }),
  enum<const TValues extends readonly [string, ...string[]]>(values: TValues): ContractSchema<TValues[number], false> {
    if (!Array.isArray(values) || values.length === 0 || values.some((value) => typeof value !== "string") || new Set(values).size !== values.length) {
      throw new ConfigurationError("An enum schema needs at least one string value, each once.")
    }
    return field<TValues[number]>({ type: "enum", enumValues: [...values] })
  },
  /** Any JSON value. */
  json: (): ContractSchema<ContractJson, false> => field<ContractJson>({ type: "json" }),
  array<TItem extends ContractSchemaLike>(item: TItem, options?: { readonly minItems?: number; readonly maxItems?: number }): ContractSchema<readonly InferContractSchema<TItem>[], false> {
    assertSchema(item, "An array item")
    if (item.isOptional) throw new ConfigurationError("An array item cannot be optional, because a JSON array has no absent items. Fix: declare the item schema without optional().")
    const minItems = options?.minItems === undefined ? undefined : nonNegativeInteger("array minItems", options.minItems)
    const maxItems = options?.maxItems === undefined ? undefined : nonNegativeInteger("array maxItems", options.maxItems)
    if (minItems !== undefined && maxItems !== undefined && minItems > maxItems) throw new ConfigurationError("array minItems must not exceed its maxItems.")
    return build<readonly InferContractSchema<TItem>[], false>({ kind: "array", item, nullable: false, ...(minItems === undefined ? {} : { minItems }), ...(maxItems === undefined ? {} : { maxItems }) }, false)
  },
  /** An object that refuses any property it does not declare, on the way in and on the way out. */
  object<const TProps extends Readonly<Record<string, ContractSchemaLike>>>(properties: TProps): ContractSchema<InferContractObject<TProps>, false> {
    if (typeof properties !== "object" || properties === null || Array.isArray(properties)) throw new ConfigurationError("An object schema needs a record of property schemas.")
    const names = Object.keys(properties)
    if (names.length > MAX_PROPERTIES) throw new ConfigurationError(`An object schema has at most ${String(MAX_PROPERTIES)} properties, to keep the document bounded. Fix: split the object into smaller nested objects.`)
    for (const name of names) {
      if (name === "" || name === "__proto__") throw new ConfigurationError(`An object schema cannot declare a property named "${name}", because that key is reserved. Fix: rename the property.`)
      assertSchema(properties[name], `Property "${name}"`)
    }
    return build<InferContractObject<TProps>, false>({ kind: "object", properties: Object.freeze({ ...properties }), nullable: false }, false)
  },
} as const

/** A schema is only what the builders return: a copy, a deserialized object or a cast is refused. */
export function isContractSchema(value: unknown): value is ContractSchemaLike {
  return typeof value === "object" && value !== null && schemaRegistry.has(value)
}

function assertSchema(value: unknown, where: string): asserts value is ContractSchemaLike {
  if (!isContractSchema(value)) throw new ConfigurationError(`${where} must be a schema made with contractSchema.`)
}

/** The schema as JSON Schema 2020-12, as the document carries it. `entity` and `path` name the declaration in a failure. */
export function compileContractSchema(schema: ContractSchemaLike, entity: string, path = "$", depth = 0): OpenApiJsonObject {
  assertSchema(schema, `${entity} ${path}`)
  if (depth > MAX_DEPTH) throw new ConfigurationError(`${entity} ${path} nests deeper than ${String(MAX_DEPTH)} levels, to keep the document bounded. Fix: flatten the schema or split it into smaller ones.`)
  const { node } = schema
  if (node.kind === "field") return { ...fieldSchema(entity, path, node.descriptor), ...node.keywords } as OpenApiJsonObject
  if (node.kind === "array") {
    return {
      type: node.nullable ? ["array", "null"] : "array",
      items: compileContractSchema(node.item, entity, `${path}[]`, depth + 1),
      ...(node.minItems === undefined ? {} : { minItems: node.minItems }),
      ...(node.maxItems === undefined ? {} : { maxItems: node.maxItems }),
    }
  }
  const names = Object.keys(node.properties).sort()
  const properties: Record<string, OpenApiJson> = {}
  for (const name of names) properties[name] = compileContractSchema(node.properties[name]!, entity, `${path}.${name}`, depth + 1)
  const required = names.filter((name) => !node.properties[name]!.isOptional)
  return { type: node.nullable ? ["object", "null"] : "object", properties, ...(required.length > 0 ? { required } : {}), additionalProperties: false }
}
