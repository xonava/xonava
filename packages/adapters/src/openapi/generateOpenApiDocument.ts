import { ConfigurationError, settingValues } from "@xonava/core/domain"
import { assertPublicReadIncludes, DEFAULT_LIST_MAX_OFFSET, describeSettings, entityGateFor, includeBudgetOf, MAX_LIST_PAGE_SIZE, isCompiledEntityDefinition, resolveIncludeAllowlist, type EntitySettings, type IncludeRoute, type RelationTargetDefinition, type RouteFlagSetting } from "@xonava/core/entity"
import { readConsistencyRouteFor } from "../http/crudHandlers/publicRead"
import { MAX_BOUNDED_STALE_LAG_MS } from "@xonava/core/query"
import { MAX_LIST_PAGE } from "../http/crudHandlers/types"
import { crudIdempotencyMode, crudVersionField, resolveCrudRoutes, type ResolvedCrudRoute } from "./crudRoutes"
import { ERROR_ISSUE_SCHEMA, ERROR_SCHEMA, ERROR_SCHEMA_NAME, errorResponse, errorShapes, readSourceHeaders, successHeaders, type CrudAction, type ErrorShape } from "./errorResponses"
import { fieldSchema } from "./fieldSchema"
import { validateJsonSchema, type JsonSchema } from "@xonava/core/serialization"
import { buildRouteOperation, planRoute } from "./operationRoutes"
import { idempotencyParameter, ifMatchParameter, jsonContent, sortParameters } from "./parameters"
import type { OpenApiCompiledInput, OpenApiCrudExamples, OpenApiCrudResource, OpenApiDocument, OpenApiExampleSet, OpenApiJson, OpenApiJsonObject, OpenApiOptions } from "./types"

const FILTER_OPERATORS = ["between", "contains", "endsWith", "eq", "gt", "gte", "in", "isEmpty", "isFalse", "isNotEmpty", "isNotNull", "isNull", "isTrue", "lt", "lte", "neq", "startsWith"]
const RESERVED_SCHEMA_NAMES: ReadonlySet<string> = new Set([ERROR_SCHEMA_NAME, "ErrorIssue", "Deleted", "CreatedOutsideReadScope", "UpdatedOutsideReadScope"])

type Mutable = Record<string, OpenApiJson>

function fail(message: string): never { throw new ConfigurationError(`The OpenAPI document cannot be generated: ${message.replace(/\.$/, "")}. Fix: correct the entity, route binding or generation option the message names, then generate again.`) }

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

function recordProperties(definition: RelationTargetDefinition, only?: readonly string[]): Mutable {
  const { entity } = definition
  const properties: Mutable = {}
  for (const field of Object.keys(entity.fields).sort()) if (only === undefined || only.includes(field)) properties[field] = fieldSchema(entity.name, field, entity.fields[field]!, entity.durableCodecs)
  return properties
}

/**
 * The schemas of a route's include tree. Included rows are read through their own entity's authorization, so a field the
 * caller may not read is left out of them as well; every relation is optional because it is present only when asked for.
 * The root schema is a superset of the plain record, so it also describes a response without `include`. Each allowlisted
 * path gets a schema named after the root schema and the path (`UserDetailWithIncludes.posts.author`).
 */
function includeSchemas(resource: OpenApiCrudResource, route: IncludeRoute, rootName: string, schemas: Record<string, OpenApiJsonObject>, isPublic = false): void {
  const { definition } = resource
  const allowlist = resolveIncludeAllowlist(definition, route, includeBudgetOf(describeSettings(definition, resource)))
  // A public route documents only the projection each entity declares for the route its relation reads through.
  const visible = (owner: RelationTargetDefinition, ownerRoute: IncludeRoute): readonly string[] | undefined => isPublic ? owner.publicRead?.[ownerRoute]?.fields : undefined
  const build = (owner: RelationTargetDefinition, ownerRoute: IncludeRoute, prefix: string | undefined, name: string, description: string): void => {
    const properties = recordProperties(owner, visible(owner, ownerRoute))
    for (const [path, step] of [...allowlist.steps].sort(([left], [right]) => (left < right ? -1 : 1))) {
      const parent = path.includes(".") ? path.slice(0, path.lastIndexOf(".")) : undefined
      if (parent !== prefix) continue
      const childName = `${rootName}.${path}`
      const child: OpenApiJsonObject = ref(childName)
      properties[step.name] = step.kind === "one-to-many"
        ? { type: "array", items: child }
        : { oneOf: [child, { type: "null" }] }
      build(step.target, step.kind === "one-to-many" ? "list" : "detail", path, childName, `The ${step.target.entity.name} rows of the relation "${path}", each as its own read authorization exposes it.`)
    }
    schemas[name] = { type: "object", description, properties, additionalProperties: false }
  }
  build(definition, route, undefined, rootName, isPublic ? "A record as the public route returns it, with the relations asked for through `include`: only the projection each entity declares for anonymous reads, and no property is required." : "A record as the handlers return it, with the relations asked for through `include`. A field the caller may not read is left out or masked, and no property is required.")
}

function includePaths(resource: OpenApiCrudResource, route: IncludeRoute): string[] {
  return [...(resource.definition.includes?.[route] ?? [])].sort()
}

function includeParameter(resource: OpenApiCrudResource, route: IncludeRoute): OpenApiJsonObject {
  const budget = settingValues(describeSettings(resource.definition, resource).includeLimits, "given")
  return {
    name: "include", in: "query", required: false,
    description: "Comma-separated relation paths to include. Each included entity is read through its own read authorization: rows the caller may not read are omitted (a missing to-one relation is null, a to-many relation an empty array) and fields it may not read are left out. A caller who may not read an included entity at all is refused with 403.",
    style: "form", explode: false,
    schema: { type: "array", items: { type: "string", enum: includePaths(resource, route) }, uniqueItems: true },
    ...(Object.keys(budget).length === 0 ? {} : { "x-xonava-include-limits": Object.fromEntries(Object.keys(budget).sort().map((key) => [key, (budget as Record<string, number>)[key]!])) }),
  }
}

/** The record of a public route: only the projection the entity declares for anonymous reads, never a field outside it. */
function publicRecordSchema(resource: OpenApiCrudResource, action: "list" | "detail"): OpenApiJsonObject {
  const fields = resource.definition.publicRead![action]!.fields
  return {
    type: "object",
    description: `A record as the public ${action} route returns it: only the fields the entity declares for anonymous reads, and no property is required.`,
    properties: recordProperties(resource.definition, fields),
    additionalProperties: false,
  }
}

function recordSchema(resource: OpenApiCrudResource): OpenApiJsonObject {
  const { entity } = resource.definition
  const properties = recordProperties(resource.definition)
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
  for (const field of fields) properties[field] = fieldSchema(entity.name, field, entity.fields[field]!, entity.durableCodecs)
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

/**
 * The `properties` and `required` of a list page: an offset page reports `rowCount` (and `rowCountCapped` when the total is
 * bounded) or, when it ran no count, `pageInfo` with `hasNextPage`; a cursor page reports `pageInfo` and never a total.
 */
function listPageShape(resource: OpenApiCrudResource, rows: OpenApiJson): { properties: Mutable; required: string[] } {
  const rowsSchema: OpenApiJson = { type: "array", items: rows }
  const page: OpenApiJson = { type: "integer", minimum: 1 }
  const pageSize: OpenApiJson = { type: "integer", minimum: 1 }
  if (resource.definition.pagination?.strategy !== "cursor") {
    return {
      properties: {
        rows: rowsSchema,
        rowCount: { type: "integer", minimum: 0, description: "The number of matching rows: all of them when the total is exact, at most the route's `totalCap` when it is bounded (see `rowCountCapped`). Absent when the page ran no count (`total=none`), which reports `pageInfo` instead." },
        rowCountCapped: { type: "boolean", description: "Present with a bounded total: `true` when more rows match than `rowCount` counted, so `rowCount` is a lower bound." },
        page,
        pageSize,
        pageInfo: {
          type: "object",
          description: "Present when the page ran no count (`total=none`): the page read one row past itself to learn whether another page follows.",
          properties: {
            kind: { const: "offset" },
            hasNextPage: { type: "boolean" },
            hasPreviousPage: { type: "boolean" },
          },
          required: ["kind", "hasNextPage", "hasPreviousPage"],
          additionalProperties: false,
        },
      },
      required: ["rows", "page", "pageSize"],
    }
  }
  return {
    properties: {
      rows: rowsSchema,
      page,
      pageSize,
      pageInfo: {
        type: "object",
        description: "Cursor paging state. A cursor page carries no total.",
        properties: {
          kind: { const: "cursor" },
          startCursor: { type: "string", description: "Pass as `before` to read the page before this one. Absent when the page is empty." },
          endCursor: { type: "string", description: "Pass as `cursor` to read the page after this one. Absent when the page is empty." },
          hasNextPage: { type: "boolean" },
          hasPreviousPage: { type: "boolean" },
        },
        required: ["kind", "hasNextPage", "hasPreviousPage"],
        additionalProperties: false,
      },
    },
    required: ["rows", "page", "pageSize", "pageInfo"],
  }
}

/** The paging parameters of a list: `page` and `pageSize` for an offset route, `cursor`, `before` and `limit` for a cursor route. */
function pagingParameters(definition: OpenApiCrudResource["definition"], settings: EntitySettings["pagination"], publicLimits: { readonly maxPageSize: number; readonly maxOffset: number } | undefined): OpenApiJson[] {
  const maximum = Math.min(settings.maxPageSize.value!, publicLimits?.maxPageSize ?? MAX_LIST_PAGE_SIZE)
  const fallback = Math.min(settings.pageSize.value!, maximum)
  const depth = "maxOffset" in settings && settings.maxOffset.origin !== "default" ? `${settings.maxOffset.value} rows` : `the route's \`maxOffset\` rows (${DEFAULT_LIST_MAX_OFFSET} unless the entity or the application sets another)`
  if (definition.pagination?.strategy === "cursor") {
    const ttl = definition.pagination.cursorTtlMs === undefined ? "" : ` A cursor expires ${definition.pagination.cursorTtlMs} ms after it was issued.`
    const bound = "An opaque token from `pageInfo`: it is signed and bound to the route, the filters, the fields, the sort order and the caller's scope, so it is valid only for the request that would have produced it; a malformed, altered, expired or foreign cursor is refused with 400 (restart from the first page)."
    return [
      {
        name: "cursor", in: "query", required: false,
        description: `The \`endCursor\` of the page before: returns the rows after it. ${bound}${ttl} Cannot be combined with \`before\`; \`page\` and \`pageSize\` are refused on this route.`,
        schema: { type: "string", minLength: 1, maxLength: 32 * 1024 },
      },
      {
        name: "before", in: "query", required: false,
        description: `The \`startCursor\` of the page after: returns the rows before it. ${bound}${ttl} Cannot be combined with \`cursor\`; \`page\` and \`pageSize\` are refused on this route.`,
        schema: { type: "string", minLength: 1, maxLength: 32 * 1024 },
      },
      {
        name: "limit", in: "query", required: false,
        description: publicLimits === undefined ? "The number of rows per page." : `The number of rows per page, at most ${publicLimits.maxPageSize}.`,
        schema: { type: "integer", minimum: 1, maximum, default: fallback },
      },
    ]
  }
  return [
    {
      name: "page", in: "query", required: false,
      description: `The 1-based page number. A page starting deeper than ${publicLimits === undefined ? depth : `${publicLimits.maxOffset} rows`} is refused with 400; read deeper with a cursor route.`,
      schema: { type: "integer", minimum: 1, maximum: MAX_LIST_PAGE, default: 1 },
    },
    {
      name: "total", in: "query", required: false,
      description: "How much to count for this page, never more than the route is configured for: `exact` counts every match, `bounded` counts up to the route's `totalCap` and sets `rowCountCapped`, `none` runs no count and answers `pageInfo.hasNextPage` instead of `rowCount`. A value above the route's setting is ignored; an unknown value is refused with 400.",
      schema: { type: "string", enum: ["exact", "bounded", "none"] },
    },
    {
      name: "pageSize", in: "query", required: false,
      description: publicLimits === undefined ? "The number of rows per page." : `The number of rows per page, at most ${publicLimits.maxPageSize}. A page deeper than ${publicLimits.maxOffset} rows is refused with 400.`,
      schema: { type: "integer", minimum: 1, maximum, default: fallback },
    },
  ]
}

function listQueryParameters(resource: OpenApiCrudResource, isPublic: boolean): OpenApiJson[] {
  const { definition } = resource
  const { compiledQuery } = definition
  const { queryLimits, pagination } = describeSettings(definition, resource)
  // A public list can be filtered, searched and sorted only by its projected fields.
  const publicFields = isPublic ? definition.publicRead!.list!.fields : undefined
  const within = (field: string): boolean => publicFields === undefined || publicFields.includes(field)
  const publicLimits = isPublic ? definition.publicRead!.list!.limits : undefined
  const filterableColumns = compiledQuery.filterableFields.filter(within)
  const sortable = sortedUnique(compiledQuery.sortableFields.filter(within))
  const filterable = sortedUnique([
    ...filterableColumns,
    // A filter field name may be an alias the entity maps to one of its filterable columns.
    ...Object.entries(definition.filterFieldMeta ?? {}).filter(([, meta]) => typeof meta.columnName === "string" && filterableColumns.includes(meta.columnName)).map(([alias]) => alias),
  ])
  const searchable = sortedUnique(compiledQuery.searchableFields.filter(within))
  const searchEnabled = searchable.length > 0
  const conditionProperties: Mutable = {
    field: { type: "string", enum: filterable },
    operator: { type: "string", enum: FILTER_OPERATORS },
    value: {},
    logic: { enum: ["AND", "OR"] },
    conditions: { type: "array" },
  }
  const filtersSchema: OpenApiJsonObject = {
    type: "object",
    properties: {
      logic: { enum: ["AND", "OR"] },
      ...(searchEnabled ? { search: { type: "string", description: `${definition.searchStrategy?.kind === "contains" ? "Substring" : definition.searchStrategy?.kind === "fullText" ? "Full-text" : "Prefix"} search over: ${searchable.join(", ")}.` } } : {}),
      conditions: filterable.length === 0
        ? { type: "array", maxItems: 0 }
        : { type: "array", items: { type: "object", properties: conditionProperties } },
    },
  }
  return [
    {
      name: "fields", in: "query", required: false,
      description: publicFields === undefined ? "Comma-separated, unique field names to return; the response rows carry only these." : `Comma-separated, unique field names to return, from: ${[...publicFields].sort().join(", ")}; the response rows carry only these.`,
      schema: { type: "string", minLength: 1, maxLength: 16 * 1024 },
    },
    {
      name: "filters", in: "query", required: false,
      description: "A JSON object with `logic`, `conditions` and `search`.",
      schema: { type: "string", maxLength: queryLimits.maxFilterJsonBytes.value!, contentMediaType: "application/json", contentSchema: filtersSchema },
    },
    ...pagingParameters(definition, pagination, publicLimits),
    {
      name: "sorting", in: "query", required: false,
      description: definition.pagination?.strategy === "cursor" ? `A JSON array of \`{ id, desc? }\` sort keys; the last key must be one of ${definition.pagination.uniqueFields.join(", ")}, which identifies a row. Default: ${definition.listDefaults!.sortColumn!}${definition.listDefaults!.sortDesc === true ? " descending" : ""}.` : "A JSON array of `{ id, desc? }` sort keys.",
      schema: {
        type: "string", maxLength: queryLimits.maxSortJsonBytes.value!, contentMediaType: "application/json",
        contentSchema: {
          type: "array",
          maxItems: sortable.length === 0 ? 0 : Math.min(queryLimits.maxSortFields.value!, publicLimits?.maxSortFields ?? queryLimits.maxSortFields.value!),
          items: { type: "object", properties: { id: sortable.length === 0 ? { type: "string" } : { type: "string", enum: sortable }, desc: { type: "boolean" } }, required: ["id"] },
        },
      },
    },
  ]
}

/**
 * `consistency` and `maxLagMs` of a read route: the classes the route accepts (its allowlist) and, when it accepts
 * `bounded-stale`, the bound with the route's floor. A route that accepts no class documents neither parameter.
 * `fallbackToPrimary` is the route's decision and has no parameter.
 */
function consistencyParameters(resource: OpenApiCrudResource, action: "list" | "detail", isPublic: boolean): OpenApiJson[] {
  const route = readConsistencyRouteFor(resource.definition.readConsistency, action, isPublic)
  if (route.allow.length === 0) return []
  const parameters: OpenApiJson[] = [{
    name: "consistency", in: "query", required: false,
    description: "The read consistency the caller asks for. `transaction` is not available over HTTP." + (route.allow.includes("bounded-stale") ? " `bounded-stale` needs `maxLagMs`." : ""),
    schema: { type: "string", enum: [...route.allow].sort() },
  }]
  if (route.allow.includes("bounded-stale")) {
    parameters.push({
      name: "maxLagMs", in: "query", required: false,
      description: `With \`consistency=bounded-stale\`: the most the serving source may trail the primary, in milliseconds. A smaller value than ${route.minLagMs} is refused with 400. ${route.fallbackToPrimary ? "When no replica proves the bound the primary serves the read." : "When no replica proves the bound the read is refused with 503 and a Retry-After."}`,
      schema: { type: "integer", minimum: route.minLagMs!, maximum: MAX_BOUNDED_STALE_LAG_MS },
    })
  }
  return parameters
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
  return crudVersionField(resource.definition)
}

function ref(name: string): OpenApiJsonObject {
  return { $ref: `#/components/schemas/${name}` }
}

/** The named examples of a resource, as media-type `examples`, once they have been checked against their schemas. */
interface CheckedExamples {
  readonly record?: Mutable
  readonly create?: Mutable
  readonly update?: Mutable
}

/**
 * Checks each example of a resource against the schema it illustrates and returns it as OpenAPI media-type examples. An example
 * that does not match, or one for a route the entity disables, is a `ConfigurationError`: the document never carries a wrong example.
 */
function checkExamples(resource: OpenApiCrudResource, routes: readonly ResolvedCrudRoute[], schemas: Record<string, OpenApiJsonObject>): CheckedExamples {
  const examples: OpenApiCrudExamples | undefined = resource.examples
  if (examples === undefined) return {}
  const module = resource.definition.moduleKey
  const name = resource.definition.entity.name
  const unknown = Object.keys(examples).find((key) => key !== "record" && key !== "create" && key !== "update")
  if (unknown !== undefined) fail(`Module "${module}": examples has the unknown key "${unknown}".`)
  const has = (action: string): boolean => routes.some((route) => route.action === action)
  const check = (kind: "record" | "create" | "update", set: OpenApiExampleSet | undefined, schema: string | undefined): Mutable | undefined => {
    if (set === undefined) return undefined
    const names = Object.keys(set)
    if (names.length === 0) return undefined
    if (schema === undefined) fail(`Module "${module}": examples.${kind} is given, but the entity disables the route it illustrates.`)
    const result: Mutable = {}
    for (const exampleName of names.sort()) {
      if (!/^[A-Za-z0-9._-]{1,64}$/.test(exampleName)) fail(`Module "${module}": the example name "${exampleName}" must be letters, digits, ".", "_" or "-".`)
      const value = set[exampleName]
      let problems: string[]
      try { problems = validateJsonSchema(schemas[schema]! as JsonSchema, value, { resolve: (ref) => schemas[ref.slice("#/components/schemas/".length)] as JsonSchema | undefined }) } catch (error) { return fail(`Module "${module}": example "${exampleName}" cannot be checked: ${error instanceof Error ? error.message : String(error)}`) }
      if (problems.length > 0) fail(`Module "${module}": example "${exampleName}" of ${kind} does not match the ${schema} schema: ${problems.join("; ")}`)
      result[exampleName] = { value: value as OpenApiJson }
    }
    return result
  }
  const record = check("record", examples.record, routes.some((route) => route.action === "detail" || route.action === "create" || route.action === "update") ? name : undefined)
  const create = check("create", examples.create, has("create") ? `${name}CreateInput` : undefined)
  const update = check("update", examples.update, has("update") ? `${name}UpdateInput` : undefined)
  return { ...(record === undefined ? {} : { record }), ...(create === undefined ? {} : { create }), ...(update === undefined ? {} : { update }) }
}

interface PlannedOperation {
  readonly resource: OpenApiCrudResource
  readonly route: ResolvedCrudRoute
  readonly shapes: readonly ErrorShape[]
}

/** Whether the route answers 404 while its flag is off, which is the default. */
const hidesWhenOff = (flag: RouteFlagSetting | undefined): boolean => flag !== undefined && flag.offStatus !== 403

function planOperation(resource: OpenApiCrudResource, route: ResolvedCrudRoute): PlannedOperation {
  return {
    resource,
    route,
    shapes: errorShapes({ action: route.action, idempotencyRequired: crudIdempotencyMode(route.action) === "required", versioned: versionFieldOf(resource) !== undefined, rateLimited: describeSettings(resource.definition, resource).rateLimit[route.action]?.value !== undefined || entityGateFor(resource.definition.quota, route.action) !== undefined, flagged: hidesWhenOff(entityGateFor(resource.definition.flag, route.action)), boundedStale: (route.action === "list" || route.action === "detail") && readConsistencyRouteFor(resource.definition.readConsistency, route.action, route.exposure === "public").allow.includes("bounded-stale"), public: route.exposure === "public" }),
  }
}

function buildOperation(planned: PlannedOperation, security: readonly OpenApiJson[], seenOperations: Set<string>, examples: CheckedExamples = {}): OpenApiJsonObject {
  const { resource, route } = planned
  const { definition } = resource
  const name = definition.entity.name
  const { action } = route
  const operationId = `${definition.moduleKey}.${action}`
  if (seenOperations.has(operationId)) fail(`Operation id "${operationId}" is used by two modules.`)
  seenOperations.add(operationId)
  const versionField = versionFieldOf(resource)
  const idempotency = crudIdempotencyMode(action) === "required"
  const parameters: OpenApiJson[] = []
  if (action === "detail" || action === "update" || action === "delete") parameters.push(idParameter(resource))
  const isPublic = route.exposure === "public"
  if (action === "list") parameters.push(...listQueryParameters(resource, isPublic))
  if (action === "list" || action === "detail") parameters.push(...consistencyParameters(resource, action, isPublic))
  if ((action === "list" || action === "detail") && includePaths(resource, action).length > 0) parameters.push(includeParameter(resource, action))
  if (action === "create" || action === "update" || action === "delete") parameters.push(idempotencyParameter(idempotency))
  if (action === "update" && versionField !== undefined) parameters.push(ifMatchParameter())
  if (action === "delete" && versionField !== undefined) parameters.push(ifMatchParameter())
  sortParameters(parameters)

  // A public route has its own schemas, which carry only the projection the entity declares for anonymous reads.
  const infix = isPublic ? "Public" : ""
  const success: Record<CrudAction, { status: string; description: string; schema: OpenApiJsonObject }> = {
    list: { status: "200", description: isPublic ? "One page of records, as an anonymous caller sees them." : "One page of records.", schema: ref(`${name}${infix}List`) },
    detail: { status: "200", description: isPublic ? "The record, as an anonymous caller sees it." : "The record.", schema: ref(isPublic ? (includePaths(resource, "detail").length > 0 ? `${name}PublicDetailWithIncludes` : `${name}PublicDetail`) : includePaths(resource, "detail").length > 0 ? `${name}DetailWithIncludes` : name) },
    create: { status: "201", description: "The created record, or `CREATED_OUTSIDE_READ_SCOPE` when the caller may not read it back.", schema: { oneOf: [ref(name), ref("CreatedOutsideReadScope")] } },
    update: { status: "200", description: "The updated record, or `UPDATED_OUTSIDE_READ_SCOPE` when the caller may not read it back.", schema: { oneOf: [ref(name), ref("UpdatedOutsideReadScope")] } },
    delete: { status: "200", description: "The record is deleted.", schema: ref("Deleted") },
  }
  const recordExamples = action === "detail" || action === "create" || action === "update" ? examples.record : undefined
  const responses: Mutable = {
    [success[action].status]: {
      description: success[action].description,
      headers: action === "list" || action === "detail" ? { ...successHeaders(), ...readSourceHeaders() } : successHeaders(),
      content: recordExamples === undefined ? jsonContent(success[action].schema) : { "application/json": { schema: success[action].schema, examples: recordExamples } },
    },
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
    ...(action === "create" || action === "update"
      ? { requestBody: { required: true, content: { "application/json": { schema: ref(`${name}${action === "create" ? "Create" : "Update"}Input`), ...(examples[action] === undefined ? {} : { examples: examples[action] }) } } } }
      : {}),
    responses,
    // A public route has no requirement: an empty list says it needs no credentials, whatever the document's default.
    security: isPublic ? [] : security,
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

/** `/orders/{id}` and `/orders/{orderId}` are one route to OpenAPI: two operations may not answer the same method on one template. */
function assertDistinctRoutes(paths: Record<string, Record<string, OpenApiJsonObject>>): void {
  const seen = new Map<string, string>()
  for (const [path, item] of Object.entries(paths)) {
    const shape = path.replaceAll(/\{[^}]*\}/g, "{}")
    for (const method of Object.keys(item)) {
      const key = `${method} ${shape}`
      const other = seen.get(key)
      if (other !== undefined) fail(`Two routes answer ${method.toUpperCase()} ${other} and ${path}: they differ only in the name of a path parameter.`)
      seen.set(key, path)
    }
  }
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
  const plannedRoutes = (compiled.operations ?? []).map(planRoute)
  const anyAuthenticated = routesByResource.some((routes) => routes.some((route) => route.exposure === "authenticated")) || plannedRoutes.some((route) => route.contract.exposure === "authenticated")
  const { schemes, requirement } = resolveSecurity(options, anyAuthenticated)

  const schemas: Record<string, OpenApiJsonObject> = {
    [ERROR_SCHEMA_NAME]: ERROR_SCHEMA,
    ErrorIssue: ERROR_ISSUE_SCHEMA,
    Deleted: { type: "object", properties: { message: { const: "Deleted" } }, required: ["message"], additionalProperties: false },
    CreatedOutsideReadScope: { type: "object", description: "The record was created; the caller's read scope does not include it.", properties: { success: { const: true }, reason: { const: "CREATED_OUTSIDE_READ_SCOPE" } }, required: ["success", "reason"], additionalProperties: false },
    UpdatedOutsideReadScope: { type: "object", description: "The record was updated; the caller's read scope does not include it.", properties: { success: { const: true }, reason: { const: "UPDATED_OUTSIDE_READ_SCOPE" } }, required: ["success", "reason"], additionalProperties: false },
  }
  // A public route may include only entities that declare a public read for the relation: refused here, as CRUD() refuses it.
  compiled.resources.forEach((resource, index) => {
    for (const route of routesByResource[index]!) if (route.exposure === "public") assertPublicReadIncludes(resource.definition, route.action as IncludeRoute, includeBudgetOf(describeSettings(resource.definition, resource)))
  })
  const planned = compiled.resources.map((resource, index) => routesByResource[index]!.map((route) => planOperation(resource, route)))
  const responses: Record<string, OpenApiJsonObject> = {}
  for (const operation of planned.flat()) for (const shape of operation.shapes) responses[shape.name] = errorResponse(shape)
  for (const route of plannedRoutes) for (const shape of route.shapes) responses[shape.name] = errorResponse(shape)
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
    const authenticatedRoutes = routes.filter((route) => route.exposure === "authenticated")
    const publicRoutes = routes.filter((route) => route.exposure === "public")
    // The full record is documented only when an authenticated route returns it: a resource whose routes are all public never
    // names a field outside its projection.
    if (authenticatedRoutes.length > 0) {
      schemas[name] = recordSchema(resource)
      for (const route of ["list", "detail"] as const) {
        if (includePaths(resource, route).length === 0) continue
        const rootName = `${name}${route === "list" ? "List" : "Detail"}WithIncludes`
        if (RESERVED_SCHEMA_NAMES.has(rootName) || [...Object.keys(schemas)].some((existing) => existing === rootName || existing.startsWith(`${rootName}.`))) fail(`Entity "${name}" needs the schema name "${rootName}", which is already taken.`)
        includeSchemas(resource, route, rootName, schemas)
      }
      schemas[`${name}List`] = {
        type: "object",
        description: "One page of records.",
        ...listPageShape(resource, ref(includePaths(resource, "list").length > 0 ? `${name}ListWithIncludes` : name)),
        additionalProperties: false,
      }
    }
    for (const route of publicRoutes) {
      const action = route.action as "list" | "detail"
      const publicName = `${name}Public${action === "list" ? "List" : "Detail"}`
      const withIncludes = includePaths(resource, action).length > 0
      const taken = (candidate: string): boolean => RESERVED_SCHEMA_NAMES.has(candidate) || [...Object.keys(schemas)].some((existing) => existing === candidate || existing.startsWith(`${candidate}.`))
      for (const candidate of [publicName, `${publicName}Record`, `${publicName}WithIncludes`]) if (taken(candidate)) fail(`Entity "${name}" needs the schema name "${candidate}", which is already taken.`)
      if (withIncludes) includeSchemas(resource, action, `${publicName}WithIncludes`, schemas, true)
      if (action === "detail") {
        if (!withIncludes) schemas[publicName] = publicRecordSchema(resource, "detail")
      } else {
        const rowSchema = withIncludes ? ref(`${publicName}WithIncludes`) : ref(`${publicName}Record`)
        if (!withIncludes) schemas[`${publicName}Record`] = publicRecordSchema(resource, "list")
        schemas[publicName] = {
          type: "object",
          description: "One page of records, as an anonymous caller sees them.",
          ...listPageShape(resource, rowSchema),
          additionalProperties: false,
        }
      }
    }
    if (routes.some((route) => route.action === "create")) schemas[`${name}CreateInput`] = inputSchema(resource, "create")
    if (routes.some((route) => route.action === "update")) schemas[`${name}UpdateInput`] = inputSchema(resource, "update")
    tags.add(name)
    const examples = checkExamples(resource, routes, schemas)
    for (const operation of planned[index]!) {
      const { route } = operation
      const item = paths[route.path] ?? (paths[route.path] = {})
      const method = route.method.toLowerCase()
      if (Object.hasOwn(item, method)) fail(`Two routes answer ${route.method} ${route.path}.`)
      item[method] = buildOperation(operation, requirement!, seenOperations, examples)
    }
  })
  for (const route of plannedRoutes) {
    const { contract } = route
    const item = paths[contract.path] ?? (paths[contract.path] = {})
    const method = contract.method.toLowerCase()
    if (Object.hasOwn(item, method)) fail(`Two routes answer ${contract.method} ${contract.path}.`)
    item[method] = buildRouteOperation(route, requirement ?? [], seenOperations)
    for (const tag of contract.tags) tags.add(tag)
  }
  assertDistinctRoutes(paths)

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
