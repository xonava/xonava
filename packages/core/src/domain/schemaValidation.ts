import type { StandardSchemaV1Issue, StandardSchemaV1Props, StandardSchemaV1Result, ValidationSchema, ValidationSchemaInput } from "../kernel/validation"
import { ConfigurationError, ValidationError } from "./errors"

/** One validation issue reported by a Standard Schema, with its path reduced to property keys. */
export interface SchemaValidationIssue {
  readonly message: string
  readonly path: readonly PropertyKey[]
}

/** A Standard Schema rejected its input. Transports answer it like any validation failure, with the issues. */
export class SchemaValidationError extends ValidationError {
  public readonly issues: readonly SchemaValidationIssue[]

  constructor(issues: readonly SchemaValidationIssue[]) {
    super("Schema validation failed")
    this.issues = Object.freeze(issues.map(issue => Object.freeze({ message: issue.message, path: Object.freeze([...issue.path]) })))
  }
}

/**
 * Returns a schema with `parse` and `parseAsync`. A schema that already has both methods is returned unchanged, so
 * Zod keeps reporting its own errors. Any other Standard Schema v1 is adapted: a failure throws
 * `SchemaValidationError`, and `parse` refuses a schema that validates asynchronously.
 */
export function toValidationSchema<T>(schema: ValidationSchemaInput<T>): ValidationSchema<T> {
  // Anything that is not an object is kept as given; validateEntity reports a missing required schema.
  if (!isObjectLike(schema) || hasParseMethods(schema)) return schema
  const props = standardProps(schema)
  // Untyped callers can pass anything else; it is kept as given, as before Standard Schema support.
  return props === undefined ? (schema as unknown as ValidationSchema<T>) : new StandardSchemaValidation(props as StandardSchemaV1Props<unknown, T>)
}

/** Adapts every schema of a definition's validation block; see {@link toValidationSchema}. */
export function toValidationSchemas<K extends string>(schemas: { readonly [P in K]?: ValidationSchemaInput | undefined }): Partial<Record<K, ValidationSchema>> {
  const result: Partial<Record<K, ValidationSchema>> = {}
  for (const [key, schema] of Object.entries(schemas) as Array<[K, ValidationSchemaInput | undefined]>) {
    if (schema !== undefined) result[key] = toValidationSchema(schema)
  }
  return result
}

function hasParseMethods<T>(schema: ValidationSchemaInput<T>): schema is ValidationSchema<T> {
  const candidate = schema as Partial<ValidationSchema<T>>
  return typeof candidate.parse === "function" && typeof candidate.parseAsync === "function"
}

function standardProps(schema: object): StandardSchemaV1Props | undefined {
  if (!("~standard" in schema)) return undefined
  const props = schema["~standard"] as Partial<StandardSchemaV1Props> | null | undefined
  if (props?.version !== 1 || typeof props.validate !== "function") {
    throw new ConfigurationError("Validation schema implements an unsupported Standard Schema version, and only version 1 is read. Fix: use a Standard Schema v1 validator.")
  }
  return props as StandardSchemaV1Props
}

function isObjectLike(value: unknown): value is object {
  return (typeof value === "object" && value !== null) || typeof value === "function"
}

class StandardSchemaValidation<T> implements ValidationSchema<T> {
  readonly #props: StandardSchemaV1Props<unknown, T>

  constructor(props: StandardSchemaV1Props<unknown, T>) {
    this.#props = props
  }

  parse(input: unknown): T {
    const result = this.#props.validate(input)
    if (isPromiseLike(result)) {
      // The result is abandoned; observe it so a rejection is not reported as unhandled.
      result.then(undefined, () => undefined)
      throw new ConfigurationError("Validation schema is asynchronous where synchronous validation is required; Fix: use a synchronous schema for path parameters and query strings.")
    }
    return unwrap(result)
  }

  async parseAsync(input: unknown): Promise<T> {
    return unwrap(await this.#props.validate(input))
  }
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof value === "object" && value !== null && typeof (value as { then?: unknown }).then === "function"
}

function unwrap<T>(result: StandardSchemaV1Result<T>): T {
  if (typeof result !== "object" || result === null) throw new ConfigurationError("Standard Schema validate returned no result object, so the input cannot be judged. Fix: make validate return { value } or { issues }.")
  if (result.issues === undefined) return result.value
  if (!Array.isArray(result.issues)) throw new ConfigurationError("Standard Schema validate returned issues that are not an array, so they cannot be reported. Fix: make validate return issues as an array.")
  throw new SchemaValidationError(result.issues.map(toIssue))
}

function toIssue(issue: StandardSchemaV1Issue): SchemaValidationIssue {
  const message = typeof issue?.message === "string" ? issue.message : "Invalid value"
  const segments = Array.isArray(issue?.path) ? issue.path : []
  return { message, path: segments.flatMap(pathKey) }
}

function pathKey(segment: unknown): PropertyKey[] {
  if (typeof segment === "string" || typeof segment === "number" || typeof segment === "symbol") return [segment]
  if (typeof segment === "object" && segment !== null && "key" in segment) {
    const key = segment.key
    if (typeof key === "string" || typeof key === "number" || typeof key === "symbol") return [key]
  }
  return []
}
