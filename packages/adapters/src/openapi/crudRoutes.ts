import { ConfigurationError } from "@xonava/core/domain"
import type { CrudAction } from "./errorResponses"
import type { OpenApiCrudResource } from "./types"

export const CRUD_ACTIONS: readonly CrudAction[] = ["list", "detail", "create", "update", "delete"]

const METHOD_BY_ACTION: Readonly<Record<CrudAction, string>> = { list: "GET", detail: "GET", create: "POST", update: "PATCH", delete: "DELETE" }
const ITEM_ACTIONS: ReadonlySet<CrudAction> = new Set(["detail", "update", "delete"])
const ID_SEGMENT = "/:id"
/** The literal path characters the framework compiler accepts in a route segment. */
const PATH_LITERAL = /^[A-Za-z0-9._~!$&'()*+,;=@%-]+$/

export interface ResolvedCrudRoute {
  readonly action: CrudAction
  readonly routeKey: string
  readonly method: string
  /** The path template with `{id}` for the record id. */
  readonly path: string
  readonly exposure: "authenticated" | "public"
}

function validateCollectionPath(where: string, path: string): void {
  if (!path.startsWith("/") || path === "/" || path.endsWith("/")) {
    throw new ConfigurationError(`${where}: path "${path}" must start with "/", name at least one segment and not end with "/".`)
  }
  for (const segment of path.slice(1).split("/")) {
    if (!PATH_LITERAL.test(segment) || segment === "." || segment === "..") {
      throw new ConfigurationError(`${where}: path "${path}" has segment "${segment}"; only literal segments are served, and the record id is the final ":id".`)
    }
  }
}

/**
 * The routes one CRUD() module serves, from its compiled route bindings, checked against what the handlers and the HTTP
 * routers do: collection routes (list, create) share one path, record routes (detail, update, delete) share that path plus
 * `/:id`, each with its own method, and a route the entity disables has no binding.
 */
export function resolveCrudRoutes(resource: OpenApiCrudResource): readonly ResolvedCrudRoute[] {
  const { definition, routeBindings } = resource
  const module = definition.moduleKey
  const resolved: Array<{ action: CrudAction; routeKey: string; method: string; path: string; exposure: "authenticated" | "public" }> = []
  for (const action of CRUD_ACTIONS) {
    const binding = Object.hasOwn(routeBindings, action) ? routeBindings[action] : undefined
    const where = `Module "${module}" route "${action}"`
    if (definition.routes[action] === false) {
      if (binding !== undefined) throw new ConfigurationError(`${where}: the entity disables this route but a route binding is given.`)
      continue
    }
    if (binding === undefined) throw new ConfigurationError(`${where}: the entity enables this route but no route binding is given.`)
    if (binding.transport !== "http") throw new ConfigurationError(`${where}: route binding "${binding.routeKey}" is not an HTTP route.`)
    // The handler runs its operation under this key, and a request bound to another operation is refused.
    if (binding.operationKey !== `${module}.${action}`) {
      throw new ConfigurationError(`${where}: route binding "${binding.routeKey}" is bound to operation "${binding.operationKey}", but the handler runs "${module}.${action}".`)
    }
    const method = binding.method.toUpperCase()
    if (method !== METHOD_BY_ACTION[action]) {
      throw new ConfigurationError(`${where}: route binding "${binding.routeKey}" uses ${method}, but the handler answers ${METHOD_BY_ACTION[action]}.`)
    }
    if (binding.exposure !== "authenticated" && binding.exposure !== "public") {
      throw new ConfigurationError(`${where}: route binding "${binding.routeKey}" has an unknown exposure.`)
    }
    if (binding.exposure === "public" && action !== "list" && action !== "detail") {
      throw new ConfigurationError(`${where}: route binding "${binding.routeKey}" is public, but the ${action} handler refuses an anonymous caller.`)
    }
    const template = binding.pathTemplate
    const item = ITEM_ACTIONS.has(action)
    if (item && !template.endsWith(ID_SEGMENT)) {
      throw new ConfigurationError(`${where}: path "${template}" must end with "${ID_SEGMENT}", the only path parameter the handler reads.`)
    }
    const collection = item ? template.slice(0, -ID_SEGMENT.length) : template
    validateCollectionPath(where, collection)
    resolved.push({ action, routeKey: binding.routeKey, method, path: collection, exposure: binding.exposure })
  }
  const collectionPaths = new Set(resolved.map((route) => route.path))
  if (collectionPaths.size > 1) {
    throw new ConfigurationError(`Module "${module}": its routes must share one collection path, but they use ${[...collectionPaths].sort().join(", ")}.`)
  }
  return resolved.map((route) => ({ ...route, path: ITEM_ACTIONS.has(route.action) ? `${route.path}/{id}` : route.path }))
}
