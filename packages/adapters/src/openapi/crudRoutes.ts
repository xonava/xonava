import { ConfigurationError } from "@xonava/core/domain"
import type { CrudAction } from "./errorResponses"
import type { OpenApiCrudResource } from "./types"

/** The idempotency policy modes an operation declares (`idempotency` on its definition). */
export type CrudIdempotencyMode = "required" | "derived" | "forbidden"

/**
 * The idempotency policy of a built-in CRUD operation: every write (create, update, delete) declares `{ mode: "required" }`,
 * and reads are not idempotent operations. The OpenAPI generator and the typed client both read the policy here, so a document
 * and a client cannot disagree about whether `Idempotency-Key` is sent.
 */
export function crudIdempotencyMode(action: CrudAction): CrudIdempotencyMode | undefined {
  return action === "create" || action === "update" || action === "delete" ? "required" : undefined
}

/** The field an entity's optimistic concurrency uses, when it has one: `If-Match` carries its value on update and delete. */
export function crudVersionField(definition: CrudRouteSource["definition"]): string | undefined {
  return definition.optimisticConcurrency?.versionField ?? definition.entity.versionField
}

/** What route resolution reads of a mounted `CRUD()` module: its compiled definition and route bindings. */
export type CrudRouteSource = Pick<OpenApiCrudResource, "definition" | "routeBindings">

export const CRUD_ACTIONS: readonly CrudAction[] = ["list", "detail", "create", "update", "delete"]

const METHOD_BY_ACTION: Readonly<Record<CrudAction, string>> = { list: "GET", detail: "GET", create: "POST", update: "PATCH", delete: "DELETE" }
const ITEM_ACTIONS: ReadonlySet<CrudAction> = new Set(["detail", "update", "delete"])
const ID_SEGMENT = "/:id"
/** The literal path characters the framework compiler accepts in a route segment. */
export const PATH_LITERAL = /^[A-Za-z0-9._~!$&'()*+,;=@%-]+$/

export interface ResolvedCrudRoute {
  readonly action: CrudAction
  readonly routeKey: string
  readonly method: string
  /** The path template with `{id}` for the record id. */
  readonly path: string
  /** `public` only for a list or detail route whose entity declares the anonymous read and whose binding is compiled public. */
  readonly exposure: "authenticated" | "public"
}

function validateCollectionPath(where: string, path: string): void {
  if (!path.startsWith("/") || path === "/" || path.endsWith("/")) {
    throw new ConfigurationError(`${where}: path "${path}" must start with "/", name at least one segment and not end with "/".`)
  }
  for (const segment of path.slice(1).split("/")) {
    if (!PATH_LITERAL.test(segment) || segment === "." || segment === "..") {
      throw new ConfigurationError(`${where}: path "${path}" has segment "${segment}"; only literal segments are served, and the record id is the final ":id". Fix: use only literal segments in the collection path.`)
    }
  }
}

/**
 * The routes one CRUD() module serves, from its compiled route bindings, checked against what the handlers and the HTTP
 * routers do: collection routes (list, create) share one path, record routes (detail, update, delete) share that path plus
 * `/:id`, each with its own method, and a route the entity disables has no binding.
 */
export function resolveCrudRoutes(resource: CrudRouteSource): readonly ResolvedCrudRoute[] {
  const { definition, routeBindings } = resource
  const module = definition.moduleKey
  const resolved: Array<{ action: CrudAction; routeKey: string; method: string; path: string; exposure: "authenticated" | "public" }> = []
  for (const action of CRUD_ACTIONS) {
    const binding = Object.hasOwn(routeBindings, action) ? routeBindings[action] : undefined
    const where = `Module "${module}" route "${action}"`
    if (definition.routes[action] === false) {
      if (binding !== undefined) throw new ConfigurationError(`${where}: the entity disables this route but a route binding is given, so the route would document something never served. Fix: remove the route binding or enable the route on the entity.`)
      continue
    }
    if (binding === undefined) throw new ConfigurationError(`${where}: the entity enables this route but no route binding is given, so it cannot be documented. Fix: add a route binding for this route.`)
    if (binding.transport !== "http") throw new ConfigurationError(`${where}: route binding "${binding.routeKey}" is not an HTTP route, and OpenAPI documents only HTTP routes. Fix: bind this route over the HTTP transport.`)
    // The handler runs its operation under this key, and a request bound to another operation is refused.
    if (binding.operationKey !== `${module}.${action}`) {
      throw new ConfigurationError(`${where}: route binding "${binding.routeKey}" is bound to operation "${binding.operationKey}", but the handler runs "${module}.${action}", so the document would describe another operation. Fix: bind the route to the operation the handler runs.`)
    }
    const method = binding.method.toUpperCase()
    if (method !== METHOD_BY_ACTION[action]) {
      throw new ConfigurationError(`${where}: route binding "${binding.routeKey}" uses ${method}, but the handler answers ${METHOD_BY_ACTION[action]}, so the document would describe a method the handler refuses. Fix: change the route binding method to ${METHOD_BY_ACTION[action]}.`)
    }
    if (binding.exposure !== "authenticated" && binding.exposure !== "public") {
      throw new ConfigurationError(`${where}: route binding "${binding.routeKey}" has an unknown exposure, so its access cannot be documented. Fix: set the exposure to "authenticated" or "public".`)
    }
    if (binding.exposure === "public") {
      // Only a read the entity declares as an anonymous read may be public, and a write never may.
      if ((action !== "list" && action !== "detail") || definition.publicRead?.[action] === undefined) {
        throw new ConfigurationError(action === "list" || action === "detail"
          ? `${where}: route binding "${binding.routeKey}" is public, but the entity declares no public ${action} read (publicRead.${action}), so an anonymous read would be unauthorized. Fix: declare publicRead.${action} on the entity, or make the route binding authenticated.`
          : `${where}: route binding "${binding.routeKey}" is public; only list and detail can be public, a write needs an authenticated route. Fix: change the route binding exposure to authenticated.`)
      }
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
