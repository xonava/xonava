/** A schema with Zod-style `parse` and `parseAsync` methods. Errors it throws are reported as validation failures. */
export interface ValidationSchema<T = unknown> {
  parse(input: unknown): T
  parseAsync(input: unknown): Promise<T>
}

/**
 * The Standard Schema v1 interface (https://standardschema.dev), declared here as the specification recommends so
 * core keeps no runtime or type dependency. Valibot, ArkType, Effect Schema and Zod implement it.
 */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly "~standard": StandardSchemaV1Props<Input, Output>
}

export interface StandardSchemaV1Props<Input = unknown, Output = Input> {
  readonly version: 1
  readonly vendor: string
  readonly validate: (value: unknown) => StandardSchemaV1Result<Output> | Promise<StandardSchemaV1Result<Output>>
  readonly types?: StandardSchemaV1Types<Input, Output> | undefined
}

export type StandardSchemaV1Result<Output> = StandardSchemaV1SuccessResult<Output> | StandardSchemaV1FailureResult

export interface StandardSchemaV1SuccessResult<Output> {
  readonly value: Output
  readonly issues?: undefined
}

export interface StandardSchemaV1FailureResult {
  readonly issues: ReadonlyArray<StandardSchemaV1Issue>
}

export interface StandardSchemaV1Issue {
  readonly message: string
  readonly path?: ReadonlyArray<PropertyKey | StandardSchemaV1PathSegment> | undefined
}

export interface StandardSchemaV1PathSegment {
  readonly key: PropertyKey
}

export interface StandardSchemaV1Types<Input = unknown, Output = Input> {
  readonly input: Input
  readonly output: Output
}

/**
 * What a definition accepts as a validation schema. A schema with `parse` and `parseAsync` is used as it is; any other
 * Standard Schema v1 is adapted by `toValidationSchema` from `@xonava/core/domain`.
 */
export type ValidationSchemaInput<T = unknown> = ValidationSchema<T> | StandardSchemaV1<unknown, T>
