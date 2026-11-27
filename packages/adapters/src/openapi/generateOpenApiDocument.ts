import { ConfigurationError } from "@xonava/core/domain"
import { isCompiledEntityDefinition } from "@xonava/core/entity"
import { MAX_IDEMPOTENCY_KEY_LENGTH } from "../http/idempotency"
import { MAX_LIST_PAGE } from "../http/crudHandlers/types"
import { DEFAULT_MAX_QUERY_JSON_BYTES, DEFAULT_MAX_SORT_KEYS } from "../http/filterInterop"
import { DEFAULT_MAX_QUERY_PARAMETER_BYTES } from "../http/requestBody"
import { resolveCrudRoutes, type ResolvedCrudRoute } from "./crudRoutes"
import { ERROR_ISSUE_SCHEMA, ERROR_SCHEMA, ERROR_SCHEMA_NAME, errorResponse, errorShapes, successHeaders, type CrudAction, type ErrorShape } from "./errorResponses"
import { fieldSchema } from "./fieldSchema"
import type { OpenApiCompiledInput, OpenApiCrudResource, OpenApiDocument, OpenApiJson, OpenApiJsonObject, OpenApiOptions } from "./types"

const FILTER_OPERATORS = ["between", "contains", "endsWith", "eq", "gt", "gte", "in", "isEmpty", "isFalse", "isNotEmpty", "isNotNull", "isNull", "isTrue", "lt", "lte", "neq", "startsWith"]
const RESERVED_SCHEMA_NAMES: ReadonlySet<string> = new Set([ERROR_SCHEMA_NAME, "ErrorIssue", "Deleted", "CreatedOutsideReadScope", "UpdatedOutsideReadScope"])
const IF_MATCH_PATTERN = "^(?:\"(0|[1-9]\\d*)\"|(0|[1-9]\\d*))$"

type Mutable = Record<string, OpenApiJson>

function fail(message: string): never { throw new ConfigurationError(message) }

/** Object keys in code-unit order, recursively: the document is byte-identical for the same input. */
function sortKeys(value: OpenApiJson): OpenApiJson {
  if (Array.isArray(value)) return value.map(sortKeys)
  if (value === null || typeof value !== "object") return value
  const record = value as { readonly [key: string]: OpenApiJson }
  return Object.fromEntries(Object.keys(record).sort().map((key) => [key, sortKeys(record[key]!)]))
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort()
}

function writableFields(resource: OpenApiCrudResource, action: "create" | "update"): string[] {
  const { definition } = resource
  const { entity } = definition
  // Exactly the fields the handlers refuse or overwrite: getProtectedMutationFields() plus the scope and soft-delete columns.
  const reserved = new Set<string>([
    ...[entity.primaryKey, entity.tenantField, entity.versionField, definition.optimisticConcurrency?.versionField, entity.deletedAtField, (definition.entityScope as { readonly field?: string }).field,
      definition.lifecycle.kind === "soft-delete" ? definition.lifecycle.deletedAtField : undefined].filter((field): field is string => field !== undefined),
    ...(entity.immutableFields ?? []),
    ...(action === "update" ? resource.update?.protectedFields ?? [] : []),
  ])
  return Object.keys(entity.fields).filter((field) => !reserved.has(field)).sort()
}

function recordSchema(resource: OpenApiCrudResource): OpenApiJsonObject {
  const { entity } = resource.definition
  const properties: Mutable = {}
  for (const field of Object.keys(entity.fields).sort()) properties[field] = fieldSchema(entity.name, field, entity.fields[field]!)
  return {
    type: "object",
    description: "A record as the handlers return it. A field the caller may not read is left out or masked, and `fields` narrows the list to the fields asked for, so no property is required.",
    properties,
    additionalProperties: false,
  }
}

function inputSchema(resource: OpenApiCrudResource, action: "create" | "update"): OpenApiJsonObject {
  const { entity } = resource.definition
  const fields = writableFields(resource, action)
  const properties: Mutable = {}
  for (const field of fields) properties[field] = fieldSchema(entity.name, field, entity.fields[field]!)
  const required = action === "create" ? fields.filter((field) => entity.fields[field]!.nullable !== true) : []
  return {
    type: "object",
    description: action === "create"
      ? "The fields a client may set when creating a record. The primary key, tenant, version and immutable fields are assigned or refused by the handler."
      : "The fields a client may change in an update: any subset of the writable fields.",
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  }
}

function listQueryParameters(resource: OpenApiCrudResource): OpenApiJson[] {
  const { definition } = resource
  const { compiledQuery } = definition
  const sortable = sortedUnique(compiledQuery.sortableFields)
  const filterable = sortedUnique([
    ...compiledQuery.filterableFields,
    // A filter field name may be an alias the entity maps to one of its filterable columns.
    ...Object.entries(definition.filterFieldMeta ?? {}).filter(([, meta]) => typeof meta.columnName === "string" && compiledQuery.filterableFields.includes(meta.columnName)).map(([alias]) => alias),
  ])
  const searchable = sortedUnique(compiledQuery.searchableFields)
  const searchEnabled = searchable.length > 0 && definition.searchStrategy?.kind !== "fullText"
  const conditionProperties: Mutable = {
    field: { type: "string", enum: filterable },
    operator: { type: "string", enum: FILTER_OPERATORS },
    value: {},
    logic: { enum: ["AND", "OR"] },
    conditions: { type: "array" },
  }
  // The JSON limits (64 KiB) equal the query parameter limit, and an entity cannot lower them.
  const jsonLimit = Math.min(DEFAULT_MAX_QUERY_JSON_BYTES, DEFAULT_MAX_QUERY_PARAMETER_BYTES)
  const filtersSchema: OpenApiJsonObject = {
    type: "object",
    properties: {
      logic: { enum: ["AND", "OR"] },
      ...(searchEnabled ? { search: { type: "string", description: `Substring search over: ${searchable.join(", ")}.` } } : {}),
      conditions: filterable.length === 0
        ? { type: "array", maxItems: 0 }
        : { type: "array", items: { type: "object", properties: conditionProperties } },
    },
  }
  return [
    {
      name: "consistency", in: "query", required: false,
      description: "The read consistency the caller asks for.",
      schema: { type: "string", enum: ["eventual", "session", "strong"] },
    },
    {
      name: "fields", in: "query", required: false,
      description: "Comma-separated, unique field names to return; the response rows carry only these.",
      schema: { type: "string", minLength: 1, maxLength: 16 * 1024 },
    },
    {
      name: "filters", in: "query", required: false,
      description: "A JSON object with `logic`, `conditions` and `search`.",
      schema: { type: "string", maxLength: jsonLimit, contentMediaType: "application/json", contentSchema: filtersSchema },
    },
    {
      name: "page", in: "query", required: false,
      description: "The 1-based page number.",
      schema: { type: "integer", minimum: 1, maximum: MAX_LIST_PAGE, default: 1 },
    },
    {
      name: "pageSize", in: "query", required: false,
      description: "The number of rows per page.",
      schema: { type: "integer", minimum: 1, maximum: 100, default: 10 },
    },
    {
      name: "sorting", in: "query", required: false,
      description: "A JSON array of `{ id, desc? }` sort keys.",
      schema: {
        type: "string", maxLength: jsonLimit, contentMediaType: "application/json",
        contentSchema: {
          type: "array",
          maxItems: sortable.length === 0 ? 0 : DEFAULT_MAX_SORT_KEYS,
          items: { type: "object", properties: { id: sortable.length === 0 ? { type: "string" } : { type: "string", enum: sortable }, desc: { type: "boolean" } }, required: ["id"] },
        },
      },
    },
  ]
}

function idParameter(resource: OpenApiCrudResource): OpenApiJsonObject {
  return {
    name: "id", in: "path", required: true,
    description: "The record id.",
    // Without its own idParams schema an entity takes the framework default: a UUID.
    schema: resource.definition.validation.idParams === undefined ? { type: "string", format: "uuid" } : { type: "string", minLength: 1 },
  }
}

function versionFieldOf(resource: OpenApiCrudResource): string | undefined {
  return resource.definition.optimisticConcurrency?.versionField ?? resource.definition.entity.versionField
}

function idempotencyRequired(resource: OpenApiCrudResource): boolean {
  const idempotency = resource.scope.idempotency
  // CRUD() requires the header unless the scope says otherwise; a scope that names idempotency without `required` does not require it.
  return idempotency === undefined ? true : idempotency.required === true
}

function idempotencyParameter(required: boolean): OpenApiJsonObject {
  return {
    name: "Idempotency-Key", in: "header", required,
    description: "Makes the write replay-safe: the same key with the same request returns the first result.",
    schema: { type: "string", minLength: 1, maxLength: MAX_IDEMPOTENCY_KEY_LENGTH },
    ...(required ? { "x-xonava-missing-response": { status: 400, code: "REQUIRED_HEADER_MISSING" } } : {}),
  }
}

function ifMatchParameter(): OpenApiJsonObject {
  return {
    name: "If-Match", in: "header", required: true,
    description: "The record version the caller read, as a strong entity tag (`\"3\"` or `3`). A stale version is refused with 409.",
    schema: { type: "string", pattern: IF_MATCH_PATTERN },
    "x-xonava-missing-response": { status: 428, code: "PRECONDITION_REQUIRED" },
  }
}

function jsonContent(schema: OpenApiJsonObject): OpenApiJsonObject {
  return { "application/json": { schema } }
}

function ref(name: string): OpenApiJsonObject {
  return { $ref: `#/components/schemas/${name}` }
}

interface PlannedOperation {
  readonly resource: OpenApiCrudResource
  readonly route: ResolvedCrudRoute
  readonly shapes: readonly ErrorShape[]
}

function planOperation(resource: OpenApiCrudResource, route: ResolvedCrudRoute): PlannedOperation {
  return {
    resource,
    route,
    shapes: errorShapes({ action: route.action, authenticated: route.exposure === "authenticated", idempotencyRequired: idempotencyRequired(resource), versioned: versionFieldOf(resource) !== undefined, rateLimited: resource.definition.rateLimit[route.action] !== undefined }),
  }
}

function buildOperation(planned: PlannedOperation, security: readonly OpenApiJson[] | undefined, seenOperations: Set<string>): OpenApiJsonObject {
  const { resource, route } = planned
  const { definition } = resource
  const name = definition.entity.name
  const { action } = route
  const operationId = `${definition.moduleKey}.${action}`
  if (seenOperations.has(operationId)) fail(`Operation id "${operationId}" is used by two modules.`)
  seenOperations.add(operationId)
  const authenticated = route.exposure === "authenticated"
  const versionField = versionFieldOf(resource)
  const idempotency = idempotencyRequired(resource)
  const parameters: OpenApiJson[] = []
  if (action === "detail" || action === "update" || action === "delete") parameters.push(idParameter(resource))
  if (action === "list") parameters.push(...listQueryParameters(resource))
  if (action === "create" || action === "update" || action === "delete") parameters.push(idempotencyParameter(idempotency))
  if (action === "update" && versionField !== undefined) parameters.push(ifMatchParameter())
  if (action === "delete" && versionField !== undefined) parameters.push(ifMatchParameter())
  const rank = (parameter: OpenApiJson): string => {
    const { in: where, name: parameterName } = parameter as { in: string; name: string }
    return `${where === "path" ? 0 : where === "query" ? 1 : 2}:${parameterName}`
  }
  parameters.sort((left, right) => (rank(left) < rank(right) ? -1 : 1))

  const success: Record<CrudAction, { status: string; description: string; schema: OpenApiJsonObject }> = {
    list: { status: "200", description: "One page of records.", schema: ref(`${name}List`) },
    detail: { status: "200", description: "The record.", schema: ref(name) },
    create: { status: "201", description: "The created record, or `CREATED_OUTSIDE_READ_SCOPE` when the caller may not read it back.", schema: { oneOf: [ref(name), ref("CreatedOutsideReadScope")] } },
    update: { status: "200", description: "The updated record, or `UPDATED_OUTSIDE_READ_SCOPE` when the caller may not read it back.", schema: { oneOf: [ref(name), ref("UpdatedOutsideReadScope")] } },
    delete: { status: "200", description: "The record is deleted.", schema: ref("Deleted") },
  }
  const responses: Mutable = {
    [success[action].status]: { description: success[action].description, headers: successHeaders(), content: jsonContent(success[action].schema) },
  }
  for (const shape of planned.shapes) responses[String(shape.status)] = { $ref: `#/components/responses/${shape.name}` }
  const summaries: Record<CrudAction, string> = { list: "List", detail: "Get", create: "Create", update: "Update", delete: "Delete" }
  const csrf = action !== "list" && action !== "detail" && (resource.scope.csrfRequired ?? resource.scope.scope !== "public")
  return {
    operationId,
    summary: `${summaries[action]} ${name}`,
    ...(csrf ? { description: "Requires a valid CSRF token, as the application's `assertValidCsrf` defines it." } : {}),
    tags: [name],
    parameters,
    ...(action === "create" || action === "update" ? { requestBody: { required: true, content: jsonContent(ref(`${name}${action === "create" ? "Create" : "Update"}Input`)) } } : {}),
    responses,
    ...(authenticated && security !== undefined ? { security } : {}),
    "x-xonava-route": route.routeKey,
  }
}

function resolveSecurity(options: OpenApiOptions, anyAuthenticated: boolean): { schemes: Record<string, OpenApiJsonObject> | undefined; requirement: OpenApiJson[] | undefined } {
  const declared = options.securitySchemes === undefined ? [] : Object.keys(options.securitySchemes).sort()
  for (const scheme of declared) {
    const type = (options.securitySchemes![scheme] as { type?: unknown } | undefined)?.type
    if (typeof type !== "string") fail(`Security scheme "${scheme}" must be an object with a "type".`)
  }
  if (!anyAuthenticated) return { schemes: declared.length === 0 ? undefined : Object.fromEntries(declared.map((name) => [name, options.securitySchemes![name] as OpenApiJsonObject])), requirement: undefined }
  if (declared.length === 0) fail("Authenticated routes are documented, so options.securitySchemes must declare how a caller authenticates.")
  const requirement = (options.security ?? declared.map((name) => ({ [name]: [] as readonly string[] }))).map((alternative) => {
    const names = Object.keys(alternative)
    if (names.length === 0) fail("A security requirement must name at least one declared scheme; an empty requirement would make an authenticated route anonymous.")
    for (const name of names) if (!declared.includes(name)) fail(`Security requirement names "${name}", which options.securitySchemes does not declare.`)
    return Object.fromEntries(names.sort().map((name) => [name, [...alternative[name]!]]))
  })
  if (requirement.length === 0) fail("options.security must hold at least one requirement.")
  return { schemes: Object.fromEntries(declared.map((name) => [name, options.securitySchemes![name] as OpenApiJsonObject])), requirement }
}

function requireText(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") fail(`OpenAPI option "${name}" must be a non-empty string.`)
  return value
}

/**
 * Generates an OpenAPI 3.1 document, as plain JSON, for the routes `CRUD()` serves: every enabled list, detail, create, update and
 * delete route of the given modules, with the parameters, bodies, responses and error statuses the handlers have. Pure and
 * deterministic: the same input gives the same document, key for key. A field type that has no JSON Schema, a route binding
 * that does not match its handler, or a missing security scheme is a `ConfigurationError`, never a silently wrong document.
 */
export function generateOpenApiDocument(compiled: OpenApiCompiledInput, options: OpenApiOptions): OpenApiDocument {
  const title = requireText(options.title, "title")
  const version = requireText(options.version, "version")
  const servers = (options.servers ?? []).map((server) => ({ url: requireText(server.url, "servers[].url"), ...(server.description === undefined ? {} : { description: server.description }) }))
  const routesByResource = compiled.resources.map((resource) => {
    if (!isCompiledEntityDefinition(resource.definition)) fail("OpenAPI generation requires entity definitions created by defineEntity().")
    return resolveCrudRoutes(resource)
  })
  const anyAuthenticated = routesByResource.some((routes) => routes.some((route) => route.exposure === "authenticated"))
  const { schemes, requirement } = resolveSecurity(options, anyAuthenticated)

  const schemas: Record<string, OpenApiJsonObject> = {
    [ERROR_SCHEMA_NAME]: ERROR_SCHEMA,
    ErrorIssue: ERROR_ISSUE_SCHEMA,
    Deleted: { type: "object", properties: { message: { const: "Deleted" } }, required: ["message"], additionalProperties: false },
    CreatedOutsideReadScope: { type: "object", description: "The record was created; the caller's read scope does not include it.", properties: { success: { const: true }, reason: { const: "CREATED_OUTSIDE_READ_SCOPE" } }, required: ["success", "reason"], additionalProperties: false },
    UpdatedOutsideReadScope: { type: "object", description: "The record was updated; the caller's read scope does not include it.", properties: { success: { const: true }, reason: { const: "UPDATED_OUTSIDE_READ_SCOPE" } }, required: ["success", "reason"], additionalProperties: false },
  }
  const planned = compiled.resources.map((resource, index) => routesByResource[index]!.map((route) => planOperation(resource, route)))
  const responses: Record<string, OpenApiJsonObject> = {}
  for (const operation of planned.flat()) for (const shape of operation.shapes) responses[shape.name] = errorResponse(shape)
  const paths: Record<string, Record<string, OpenApiJsonObject>> = {}
  const seenOperations = new Set<string>()
  const tags = new Set<string>()
  compiled.resources.forEach((resource, index) => {
    const routes = routesByResource[index]!
    const name = resource.definition.entity.name
    if (routes.length === 0) return
    for (const schemaName of [name, `${name}List`, `${name}CreateInput`, `${name}UpdateInput`]) {
      if (RESERVED_SCHEMA_NAMES.has(schemaName) || Object.hasOwn(schemas, schemaName)) fail(`Entity "${name}" needs the schema name "${schemaName}", which is already taken.`)
    }
    schemas[name] = recordSchema(resource)
    schemas[`${name}List`] = {
      type: "object",
      description: "One page of records.",
      properties: {
        rows: { type: "array", items: ref(name) },
        rowCount: { type: "integer", minimum: 0, description: "The total number of matching rows." },
        page: { type: "integer", minimum: 1 },
        pageSize: { type: "integer", minimum: 1 },
      },
      required: ["rows", "page", "pageSize"],
      additionalProperties: false,
    }
    if (routes.some((route) => route.action === "create")) schemas[`${name}CreateInput`] = inputSchema(resource, "create")
    if (routes.some((route) => route.action === "update")) schemas[`${name}UpdateInput`] = inputSchema(resource, "update")
    tags.add(name)
    for (const operation of planned[index]!) {
      const { route } = operation
      const item = paths[route.path] ?? (paths[route.path] = {})
      const method = route.method.toLowerCase()
      if (Object.hasOwn(item, method)) fail(`Two routes answer ${route.method} ${route.path}.`)
      item[method] = buildOperation(operation, requirement, seenOperations)
    }
  })



  const document: Mutable = {
    openapi: "3.1.0",
    info: { title, version, ...(options.description === undefined ? {} : { description: options.description }) },
    ...(servers.length === 0 ? {} : { servers }),
    ...(tags.size === 0 ? {} : { tags: [...tags].sort().map((name) => ({ name })) }),
    paths,
    components: { schemas, ...(Object.keys(responses).length === 0 ? {} : { responses }), ...(schemes === undefined ? {} : { securitySchemes: schemes }) },
  }
  const { openapi, info, ...rest } = document
  const sorted = sortKeys(rest as OpenApiJson) as Record<string, OpenApiJson>
  return { openapi, info: sortKeys(info!) as OpenApiJsonObject, ...sorted } as unknown as OpenApiDocument
}
