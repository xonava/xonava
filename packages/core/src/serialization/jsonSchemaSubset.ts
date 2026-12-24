/**
 * A pure JSON Schema (2020-12) validator for exactly the constructs `generateOpenApiDocument` emits (and the schemas of durable
 * codecs and route contracts, which use the same subset). The OpenAPI behaviour check in `@xonava/testing` and the example
 * validation at document generation run this one function. Any other keyword is refused
 * rather than skipped, so a schema the harness cannot check never passes silently.
 */
export type JsonSchema = boolean | { readonly [keyword: string]: unknown }

/** Keywords that describe but never constrain an instance. */
const annotations = (): ReadonlySet<string> => new Set(["description", "title", "default", "example", "examples", "contentMediaType", "contentSchema", "$comment"])
const assertions = (): ReadonlySet<string> => new Set([
  "$ref", "type", "enum", "const", "properties", "required", "additionalProperties", "items", "oneOf", "allOf",
  "minimum", "maximum", "minLength", "maxLength", "pattern", "format", "minItems", "maxItems", "discriminator",
])
/** `format` values that are asserted; the others are annotations. */
const uuidPattern = (): RegExp => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const dateTimePattern = (): RegExp => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i

export interface JsonSchemaContext {
  /** Resolves a local `$ref` (`#/components/schemas/Name`). */
  resolve(ref: string): JsonSchema | undefined
}

function isObject(value: unknown): value is { readonly [key: string]: unknown } {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function typeOf(value: unknown): string {
  if (value === null) return "null"
  if (Array.isArray(value)) return "array"
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number"
  return typeof value
}

function matchesType(value: unknown, type: string): boolean {
  const actual = typeOf(value)
  return actual === type || (type === "number" && actual === "integer")
}

function deepEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

/** The keywords in a schema that this validator neither asserts nor knows as annotations (including nested subschemas). */
export function unsupportedSchemaKeywords(schema: JsonSchema, path = "#"): string[] {
  if (typeof schema === "boolean") return []
  const problems: string[] = []
  for (const [keyword, value] of Object.entries(schema)) {
    if (assertions().has(keyword) || annotations().has(keyword) || keyword.startsWith("x-")) {
      const sub = keyword === "properties" && isObject(value) ? Object.entries(value).map(([name, child]) => [`${path}/properties/${name}`, child] as const)
        : keyword === "items" || keyword === "additionalProperties" ? [[`${path}/${keyword}`, value] as const]
        : (keyword === "oneOf" || keyword === "allOf") && Array.isArray(value) ? value.map((child, index) => [`${path}/${keyword}/${String(index)}`, child] as const)
        : []
      for (const [childPath, child] of sub) if (typeof child === "boolean" || isObject(child)) problems.push(...unsupportedSchemaKeywords(child, childPath))
      continue
    }
    problems.push(`${path}: keyword "${keyword}" is not supported by the harness`)
  }
  return problems
}

/** The reasons `instance` does not satisfy `schema`; empty when it does. */
export function validateJsonSchema(schema: JsonSchema, instance: unknown, context: JsonSchemaContext, path = "$"): string[] {
  if (typeof schema === "boolean") return schema ? [] : [`${path}: no value is allowed here`]
  const unsupported = Object.keys(schema).filter((keyword) => !assertions().has(keyword) && !annotations().has(keyword) && !keyword.startsWith("x-"))
  if (unsupported.length > 0) throw new Error(`${path}: schema keyword "${unsupported[0]!}" is not supported by the harness`)
  const problems: string[] = []
  if (typeof schema.$ref === "string") {
    const target = context.resolve(schema.$ref)
    if (target === undefined) throw new Error(`${path}: $ref "${schema.$ref}" does not resolve`)
    problems.push(...validateJsonSchema(target, instance, context, path))
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type as string[] : [schema.type as string]
    if (!types.some((type) => matchesType(instance, type))) problems.push(`${path}: expected ${types.join(" or ")}, received ${typeOf(instance)}`)
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((member) => deepEqual(member, instance))) problems.push(`${path}: ${JSON.stringify(instance)} is not one of ${JSON.stringify(schema.enum)}`)
  if (Object.hasOwn(schema, "const") && !deepEqual(schema.const, instance)) problems.push(`${path}: expected ${JSON.stringify(schema.const)}`)
  if (typeof instance === "number") {
    if (typeof schema.minimum === "number" && instance < schema.minimum) problems.push(`${path}: ${String(instance)} is below the minimum ${String(schema.minimum)}`)
    if (typeof schema.maximum === "number" && instance > schema.maximum) problems.push(`${path}: ${String(instance)} is above the maximum ${String(schema.maximum)}`)
  }
  if (typeof instance === "string") {
    if (typeof schema.minLength === "number" && instance.length < schema.minLength) problems.push(`${path}: shorter than ${String(schema.minLength)}`)
    if (typeof schema.maxLength === "number" && instance.length > schema.maxLength) problems.push(`${path}: longer than ${String(schema.maxLength)}`)
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern, "u").test(instance)) problems.push(`${path}: does not match ${schema.pattern}`)
    if (schema.format === "uuid" && !uuidPattern().test(instance)) problems.push(`${path}: not a UUID`)
    if (schema.format === "date-time" && !dateTimePattern().test(instance)) problems.push(`${path}: not a date-time`)
  }
  if (Array.isArray(instance)) {
    if (typeof schema.minItems === "number" && instance.length < schema.minItems) problems.push(`${path}: fewer than ${String(schema.minItems)} items`)
    if (typeof schema.maxItems === "number" && instance.length > schema.maxItems) problems.push(`${path}: more than ${String(schema.maxItems)} items`)
    if (schema.items !== undefined) instance.forEach((item, index) => problems.push(...validateJsonSchema(schema.items as JsonSchema, item, context, `${path}[${String(index)}]`)))
  }
  if (isObject(instance)) {
    const properties = isObject(schema.properties) ? schema.properties : {}
    for (const name of Array.isArray(schema.required) ? schema.required as string[] : []) if (!Object.hasOwn(instance, name)) problems.push(`${path}: missing required property "${name}"`)
    for (const [name, value] of Object.entries(instance)) {
      if (Object.hasOwn(properties, name)) problems.push(...validateJsonSchema(properties[name] as JsonSchema, value, context, `${path}.${name}`))
      else if (schema.additionalProperties === false) problems.push(`${path}: property "${name}" is not allowed`)
      else if (schema.additionalProperties !== undefined && schema.additionalProperties !== true) problems.push(...validateJsonSchema(schema.additionalProperties as JsonSchema, value, context, `${path}.${name}`))
    }
  }
  if (Array.isArray(schema.allOf)) for (const part of schema.allOf as JsonSchema[]) problems.push(...validateJsonSchema(part, instance, context, path))
  if (schema.discriminator !== undefined) problems.push(...validateDiscriminated(schema, instance, context, path))
  else if (Array.isArray(schema.oneOf)) {
    const matching = (schema.oneOf as JsonSchema[]).filter((option) => validateJsonSchema(option, instance, context, path).length === 0).length
    if (matching !== 1) problems.push(`${path}: matches ${String(matching)} of the oneOf alternatives, expected exactly one`)
  }
  return problems
}

/** The values a branch allows for its discriminator property: an `enum` or a `const` of strings. */
function discriminatorValues(branch: JsonSchema, propertyName: string, context: JsonSchemaContext): readonly unknown[] {
  if (typeof branch === "boolean") return []
  const target = typeof branch.$ref === "string" ? context.resolve(branch.$ref) : branch
  const properties = isObject(target) && isObject(target.properties) ? target.properties : {}
  const property = Object.hasOwn(properties, propertyName) ? properties[propertyName] : undefined
  if (!isObject(property)) return []
  return Array.isArray(property.enum) ? property.enum : Object.hasOwn(property, "const") ? [property.const] : []
}

/**
 * A `oneOf` with a `discriminator`: the value of the discriminator property picks the branch, and only that branch is checked.
 * The branches are not tried one by one, so a failure names what is wrong with the branch the caller meant.
 */
function validateDiscriminated(schema: { readonly [keyword: string]: unknown }, instance: unknown, context: JsonSchemaContext, path: string): string[] {
  const { discriminator, oneOf } = schema
  if (!isObject(discriminator) || typeof discriminator.propertyName !== "string" || Object.keys(discriminator).length !== 1 || !Array.isArray(oneOf)) {
    throw new Error(`${path}: a discriminator is supported only as { propertyName } next to oneOf`)
  }
  const name = discriminator.propertyName
  if (!isObject(instance)) return [`${path}: expected object, received ${typeOf(instance)}`]
  if (!Object.hasOwn(instance, name)) return [`${path}: missing required property "${name}"`]
  const branches = (oneOf as JsonSchema[]).filter((branch) => discriminatorValues(branch, name, context).includes(instance[name]))
  if (branches.length !== 1) return [`${path}.${name}: ${JSON.stringify(instance[name])} does not name exactly one oneOf alternative`]
  return validateJsonSchema(branches[0]!, instance, context, path)
}
