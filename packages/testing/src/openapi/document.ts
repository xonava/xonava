import { unsupportedSchemaKeywords, type JsonSchema, type JsonSchemaContext } from "./jsonSchema"

export type JsonObject = { readonly [key: string]: unknown }
export const HTTP_METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"] as const

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Resolves a local `$ref` (`#/a/b`) against the document, or `undefined`. */
export function resolveLocalRef(document: unknown, ref: string): unknown {
  if (!ref.startsWith("#/")) return undefined
  let node: unknown = document
  for (const segment of ref.slice(2).split("/")) {
    const key = segment.replaceAll("~1", "/").replaceAll("~0", "~")
    if (!isJsonObject(node) || !Object.hasOwn(node, key)) return undefined
    node = node[key]
  }
  return node
}

/** A node, or what its local `$ref` points at. */
export function deref(document: unknown, node: unknown): unknown {
  return isJsonObject(node) && typeof node.$ref === "string" ? resolveLocalRef(document, node.$ref) : node
}

export function schemaContext(document: unknown): JsonSchemaContext {
  return { resolve: (ref) => resolveLocalRef(document, ref) as JsonSchema | undefined }
}

export interface DocumentedOperation {
  readonly path: string
  readonly method: string
  readonly operation: JsonObject
}

export function documentedOperations(document: unknown): DocumentedOperation[] {
  const operations: DocumentedOperation[] = []
  const paths = isJsonObject(document) && isJsonObject(document.paths) ? document.paths : {}
  for (const [path, item] of Object.entries(paths)) {
    if (!isJsonObject(item)) continue
    for (const method of HTTP_METHODS) {
      const operation = item[method]
      if (isJsonObject(operation)) operations.push({ path, method: method.toUpperCase(), operation })
    }
  }
  return operations
}

function isPlainJson(value: unknown): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true
  if (typeof value === "number") return Number.isFinite(value)
  if (Array.isArray(value)) return value.every(isPlainJson)
  if (typeof value !== "object") return false
  const prototype = Object.getPrototypeOf(value) as unknown
  return (prototype === Object.prototype || prototype === null) && Object.values(value).every(isPlainJson)
}

function collectRefs(node: unknown, found: string[]): void {
  if (Array.isArray(node)) { for (const item of node) collectRefs(item, found); return }
  if (!isJsonObject(node)) return
  for (const [key, value] of Object.entries(node)) {
    if (key === "$ref" && typeof value === "string") found.push(value)
    else collectRefs(value, found)
  }
}

/**
 * A structural check of an OpenAPI 3.1 document: the parts a client generator depends on. It is not a full validator of the
 * OpenAPI schema; it checks what `generateOpenApiDocument` promises (and that the document is plain JSON).
 */
export function validateOpenApiDocument(document: unknown): string[] {
  const problems: string[] = []
  if (!isJsonObject(document)) return ["the document is not an object"]
  if (!isPlainJson(document)) problems.push("the document is not plain JSON")
  if (typeof document.openapi !== "string" || !/^3\.1\.\d+$/.test(document.openapi)) problems.push(`openapi must be 3.1.x, received ${JSON.stringify(document.openapi)}`)
  const info = document.info
  if (!isJsonObject(info) || typeof info.title !== "string" || info.title === "" || typeof info.version !== "string" || info.version === "") problems.push("info needs a title and a version")
  if (!isJsonObject(document.paths)) { problems.push("paths must be an object"); return problems }
  const components = isJsonObject(document.components) ? document.components : {}
  const securitySchemes = isJsonObject(components.securitySchemes) ? components.securitySchemes : {}
  const operationIds = new Set<string>()
  for (const { path, method, operation } of documentedOperations(document)) {
    const where = `${method} ${path}`
    if (!path.startsWith("/")) problems.push(`${where}: a path must start with "/"`)
    if (typeof operation.operationId !== "string" || operation.operationId === "") problems.push(`${where}: operationId is missing`)
    else if (operationIds.has(operation.operationId)) problems.push(`${where}: operationId ${operation.operationId} is used twice`)
    else operationIds.add(operation.operationId)
    const parameters = Array.isArray(operation.parameters) ? operation.parameters : []
    const seen = new Set<string>()
    const pathParameters = new Set<string>()
    for (const parameter of parameters) {
      if (!isJsonObject(parameter) || typeof parameter.name !== "string" || !["path", "query", "header", "cookie"].includes(parameter.in as string)) { problems.push(`${where}: a parameter needs a name and a location`); continue }
      const id = `${String(parameter.in)}:${parameter.name}`
      if (seen.has(id)) problems.push(`${where}: parameter ${id} is declared twice`)
      seen.add(id)
      if (parameter.in === "path") { pathParameters.add(parameter.name); if (parameter.required !== true) problems.push(`${where}: path parameter ${parameter.name} must be required`) }
      if (!isJsonObject(parameter.schema)) problems.push(`${where}: parameter ${id} has no schema`)
    }
    const templated = [...path.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]!)
    for (const name of templated) if (!pathParameters.has(name)) problems.push(`${where}: path parameter {${name}} is not declared`)
    for (const name of pathParameters) if (!templated.includes(name)) problems.push(`${where}: path parameter ${name} is not in the path`)
    if (!isJsonObject(operation.responses) || Object.keys(operation.responses).length === 0) problems.push(`${where}: no responses`)
    else for (const [status, raw] of Object.entries(operation.responses)) {
      const response = deref(document, raw)
      if (!/^(?:[1-5]\d\d|default)$/.test(status)) problems.push(`${where}: response key ${status} is not a status`)
      if (!isJsonObject(response) || typeof response.description !== "string") problems.push(`${where}: response ${status} needs a description`)
      else if (status === "204" && response.content !== undefined) problems.push(`${where}: response 204 cannot have content`)
    }
    if (operation.requestBody !== undefined && (!isJsonObject(operation.requestBody) || !isJsonObject(operation.requestBody.content))) problems.push(`${where}: requestBody needs content`)
    for (const requirement of Array.isArray(operation.security) ? operation.security : []) {
      for (const name of isJsonObject(requirement) ? Object.keys(requirement) : []) if (!Object.hasOwn(securitySchemes, name)) problems.push(`${where}: security scheme ${name} is not declared`)
    }
  }
  const refs: string[] = []
  collectRefs(document, refs)
  for (const ref of new Set(refs)) if (resolveLocalRef(document, ref) === undefined) problems.push(`$ref ${ref} does not resolve`)
  const schemas = isJsonObject(components.schemas) ? components.schemas : {}
  for (const [name, schema] of Object.entries(schemas)) problems.push(...unsupportedSchemaKeywords(schema as JsonSchema, `#/components/schemas/${name}`))
  const mediaSchemas = (container: unknown): unknown[] => {
    const content = isJsonObject(container) && isJsonObject(container.content) ? Object.values(container.content) : []
    return content.map((media) => isJsonObject(media) ? media.schema : undefined)
  }
  for (const [name, response] of Object.entries(isJsonObject(components.responses) ? components.responses : {})) {
    for (const schema of mediaSchemas(response)) if (isJsonObject(schema) || typeof schema === "boolean") problems.push(...unsupportedSchemaKeywords(schema, `#/components/responses/${name}`))
  }
  for (const { path, method, operation } of documentedOperations(document)) {
    const inline: unknown[] = [...(Array.isArray(operation.parameters) ? operation.parameters : []).map((parameter) => isJsonObject(parameter) ? parameter.schema : undefined)]
    for (const response of isJsonObject(operation.responses) ? Object.values(operation.responses) : []) inline.push(...mediaSchemas(response))
    inline.push(...mediaSchemas(operation.requestBody))
    for (const schema of inline) if (isJsonObject(schema) || typeof schema === "boolean") problems.push(...unsupportedSchemaKeywords(schema, `${method} ${path}`))
  }
  return problems
}
