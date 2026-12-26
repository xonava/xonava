import { ConfigurationError } from "../domain/errors"
import { toValidationSchemas } from "../domain/schemaValidation"
import type { ValidationSchema, ValidationSchemaInput } from "../kernel/validation"
import { isApprovalProtectedEntity } from "../operation/approvalEntities"
import type { EntityDescriptor } from "../persistence/provider"

const DEFAULT_IMPORT_MAX_BYTES = 100 * 1024 * 1024
const DEFAULT_IMPORT_MAX_ROW_BYTES = 64 * 1024
const DEFAULT_IMPORT_MAX_ERRORS = 500
const DEFAULT_EXPORT_PART_ROWS = 5000

export type BulkImportMode = "create" | "update" | "upsert"

export interface BulkImportOptions {
  readonly mode: BulkImportMode
  /** The field or fields that find the row to update; required for `update` and `upsert`, refused for `create`. */
  readonly key?: string | readonly string[]
  /** The columns a file may carry, by entity field name. */
  readonly fields: readonly string[]
  /** Columns a file may leave out. Every other listed column must be present. */
  readonly optional?: readonly string[]
  /** An extra check of each row, run before the entity's own validation. */
  readonly schema?: ValidationSchemaInput
  readonly maxRows: number
  /** Rows between two checks of the requester's rights and of cancellation. */
  readonly batchSize: number
  readonly onError: "stop" | "continue"
  readonly maxBytes?: number
  readonly maxRowBytes?: number
  /** Row errors kept for the report; more are only counted. */
  readonly maxErrors?: number
  /** How long an uploaded file is kept when no import of it succeeds. */
  readonly uploadLifetimeMs?: number
}

export interface BulkExportOptions {
  readonly fields: readonly string[]
  readonly maxRows: number
  /** Rows of one part file, at least. Raised so that an export never has more than `MAX_BULK_PARTS` parts. */
  readonly partRows?: number
  /** How long the files stay downloadable. */
  readonly lifetimeMs?: number
}

export interface BulkDefinitionInput {
  readonly import?: BulkImportOptions
  readonly export?: BulkExportOptions
}

export interface BulkImportDefinition {
  readonly mode: BulkImportMode
  readonly key: readonly string[]
  readonly fields: readonly string[]
  readonly required: readonly string[]
  readonly schema?: ValidationSchema
  readonly maxRows: number
  readonly batchSize: number
  readonly onError: "stop" | "continue"
  readonly maxBytes: number
  readonly maxRowBytes: number
  readonly maxErrors: number
  readonly uploadLifetimeMs: number
}

export type BulkExportDefinition = Readonly<Required<BulkExportOptions>>

export interface BulkDefinition {
  readonly moduleKey: string
  readonly entity: EntityDescriptor<Record<string, unknown>>
  readonly import?: BulkImportDefinition
  readonly export?: BulkExportDefinition
}

/** What `defineBulk` needs from a compiled entity definition. */
export interface BulkEntitySource {
  readonly moduleKey: string
  readonly entity: unknown
}

export const MAX_BULK_ROWS = 1_000_000
export const MAX_BULK_BATCH = 500
export const MAX_BULK_ERRORS = 800
export const MAX_BULK_PARTS = 200
const DEFAULT_EXPORT_LIFETIME_MS = 24 * 60 * 60 * 1000
const DEFAULT_UPLOAD_LIFETIME_MS = 7 * DEFAULT_EXPORT_LIFETIME_MS

/**
 * The one place where an entity's rules about bulk import are checked. An entity declared `approval: "required"` cannot be
 * imported: a row written by a job would not have been approved. The same registry guards every operation write, so an import
 * that reaches such an entity by another name is refused when it writes.
 */
function assertEntityAllowsBulkImport(moduleKey: string, entity: EntityDescriptor<Record<string, unknown>>): void {
  if (isApprovalProtectedEntity(entity)) {
    throw new ConfigurationError(`Bulk import refused for "${moduleKey}": the entity requires approval for writes. Fix: remove the import section, and propose the changes through approvals.`)
  }
}

/** Declares which entity may be imported and exported in bulk, and within which limits. Nothing is opened by default. */
export function defineBulk(source: BulkEntitySource, input: BulkDefinitionInput): BulkDefinition {
  const entity = source.entity as EntityDescriptor<Record<string, unknown>>
  const fail = (problem: string, fix: string): never => {
    throw new ConfigurationError(`Bulk definition of "${source.moduleKey}" ${problem}. Fix: change the bulk definition: ${fix}.`)
  }
  for (const key of Object.keys(input)) if (key !== "import" && key !== "export") fail(`has the unknown section "${key}"`, `use import and export`)
  if (input.import === undefined && input.export === undefined) fail("declares neither import nor export", "add one of them")

  const known = (section: string, value: object, keys: readonly string[]): void => {
    for (const key of Object.keys(value)) if (!keys.includes(key)) fail(`has the unknown ${section} option "${key}"`, `use one of ${keys.join(", ")}`)
  }
  const fieldList = (name: string, value: unknown): readonly string[] => {
    if (!Array.isArray(value) || value.length === 0) return fail(`needs ${name} as a non-empty list of field names`, `list the fields`)
    const list = value as readonly unknown[]
    if (new Set(list).size !== list.length) fail(`lists a field twice in ${name}`, `list each field once`)
    for (const field of list) if (typeof field !== "string" || !Object.hasOwn(entity.fields, field)) fail(`names the unknown field "${String(field)}" in ${name}`, `use declared entity fields`)
    return Object.freeze([...(list as readonly string[])])
  }
  const bounded = (name: string, value: unknown, max: number): number => {
    if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > max) fail(`needs ${name} between 1 and ${max}`, `set a value in that range`)
    return value as number
  }

  let importDefinition: BulkImportDefinition | undefined
  if (input.import !== undefined) {
    const options = input.import
    assertEntityAllowsBulkImport(source.moduleKey, entity)
    known("import", options, ["mode", "key", "fields", "optional", "schema", "maxRows", "batchSize", "onError", "maxBytes", "maxRowBytes", "maxErrors", "uploadLifetimeMs"])
    if (!["create", "update", "upsert"].includes(options.mode)) fail("needs import.mode", "use create, update or upsert")
    if (options.onError !== "stop" && options.onError !== "continue") fail("needs import.onError", "use stop or continue")
    const fields = fieldList("import.fields", options.fields)
    const primary = entity.primaryKey ?? "id"
    const reserved = new Set<string>([primary, entity.tenantField ?? "", entity.versionField ?? ""])
    const blocked = fields.filter((field) => reserved.has(field))
    if (blocked.length > 0) fail(`cannot import ${blocked.join(", ")}: the framework sets them`, `remove them from import.fields`)
    const key = options.key === undefined ? [] : typeof options.key === "string" ? [options.key] : [...options.key]
    if (options.mode === "create" && options.key !== undefined) fail("has import.key in create mode, which never looks for a row", "remove key, or use upsert")
    if (options.mode !== "create") {
      if (key.length === 0 || key.some((field) => !fields.includes(field))) fail(`needs import.key with fields from import.fields in ${options.mode} mode`, `name the columns that identify a row`)
    }
    const optional = options.optional === undefined ? [] : fieldList("import.optional", options.optional)
    if (optional.some((field) => !fields.includes(field) || key.includes(field))) fail("has an import.optional field that is not an importable, non-key field", "list only such fields")
    const { body } = toValidationSchemas({ body: options.schema }) as { body?: ValidationSchema }
    importDefinition = Object.freeze({
      mode: options.mode,
      key: Object.freeze(key),
      fields,
      required: Object.freeze(fields.filter((field) => !optional.includes(field))),
      ...(body === undefined ? {} : { schema: body }),
      maxRows: bounded("import.maxRows", options.maxRows, MAX_BULK_ROWS),
      batchSize: bounded("import.batchSize", options.batchSize, MAX_BULK_BATCH),
      onError: options.onError,
      maxBytes: bounded("import.maxBytes", options.maxBytes ?? DEFAULT_IMPORT_MAX_BYTES, 2 ** 32),
      maxRowBytes: bounded("import.maxRowBytes", options.maxRowBytes ?? DEFAULT_IMPORT_MAX_ROW_BYTES, 1024 * 1024),
      maxErrors: bounded("import.maxErrors", options.maxErrors ?? DEFAULT_IMPORT_MAX_ERRORS, MAX_BULK_ERRORS),
      uploadLifetimeMs: bounded("import.uploadLifetimeMs", options.uploadLifetimeMs ?? DEFAULT_UPLOAD_LIFETIME_MS, 30 * DEFAULT_EXPORT_LIFETIME_MS),
    })
  }

  let exportDefinition: BulkExportDefinition | undefined
  if (input.export !== undefined) {
    const options = input.export
    known("export", options, ["fields", "maxRows", "partRows", "lifetimeMs"])
    const maxRows = bounded("export.maxRows", options.maxRows, MAX_BULK_ROWS)
    exportDefinition = Object.freeze({
      fields: fieldList("export.fields", options.fields),
      maxRows,
      partRows: Math.max(bounded("export.partRows", options.partRows ?? DEFAULT_EXPORT_PART_ROWS, 100_000), Math.ceil(maxRows / MAX_BULK_PARTS)),
      lifetimeMs: bounded("export.lifetimeMs", options.lifetimeMs ?? DEFAULT_EXPORT_LIFETIME_MS, 30 * DEFAULT_EXPORT_LIFETIME_MS),
    })
  }

  return Object.freeze({
    moduleKey: source.moduleKey,
    entity,
    ...(importDefinition ? { import: importDefinition } : {}),
    ...(exportDefinition ? { export: exportDefinition } : {}),
  })
}
