import type { CompiledRouteBinding } from "@xonava/core/bootstrap"
import { ConfigurationError, createAnonymousPrincipal, type ExecutionScope } from "@xonava/core/domain"
import type { CrudRouteBindings, FrameworkRequestNormalization } from "../server"
import type { RouteContract } from "../openapi/routeContract"
import type { CrudRuntime } from "./crud"
import type { DefinedMutation } from "./defineMutation"
import { isDefinedMutation } from "./defineMutation"
import { isDefinedRead, type DefinedRead } from "./defineRead"
import { assertEntityDefinition, type AnyEntityDefinition } from "./entityScopeKinds"
import { isObject } from "./routeDeclaration"

/** Who the caller is and which scope they act in. The route bindings are made from the declarations. */
export type RequestNormalizationSettings = Omit<FrameworkRequestNormalization, "routeBindings"> & { readonly routeBindings?: FrameworkRequestNormalization["routeBindings"] }
/** The runtime of `CRUD()` before its routes are bound. */
export type UnboundRuntime = Omit<CrudRuntime, "requestNormalization"> & { readonly requestNormalization: RequestNormalizationSettings }

export type ScopeKind = ExecutionScope["kind"]
/** The key of the resolver to use for a kind of scope. Needed only when several resolvers can resolve it. */
export type ScopeResolverChoice = { readonly [K in ScopeKind]?: string }

export interface BindRouteOptions {
  readonly scopeResolvers?: ScopeResolverChoice
}

export interface BindEntityOptions extends BindRouteOptions {
  /** Where the entity is served, for example `/tasks`. A record is at `/tasks/:id`. */
  readonly path: string
  /** The routes that are open to anonymous callers. The entity must declare each in `publicRead`. */
  readonly publicRoutes?: readonly ("list" | "detail")[]
}

const CRUD_ROUTES = [["list", "GET", ""], ["detail", "GET", "/:id"], ["create", "POST", ""], ["update", "PATCH", "/:id"], ["delete", "DELETE", "/:id"]] as const

function scopeResolution(where: string, runtime: UnboundRuntime, kind: string, choice: ScopeResolverChoice | undefined): CompiledRouteBinding["scopeResolution"] {
  const able = [...runtime.requestNormalization.resolverBindings.values()].filter((resolver) => (resolver.allowedTargetKinds as readonly string[]).includes(kind)).map((resolver) => resolver.key)
  if (able.length === 0) throw new ConfigurationError(`${where} runs in a ${kind} scope, but no scope resolver of the runtime resolves one, so no request could be answered. Fix: add a resolver with allowedTargetKinds: ["${kind}"] to requestNormalization.resolverBindings.`)
  const chosen = choice?.[kind as ScopeKind]
  if (chosen === undefined && able.length > 1) throw new ConfigurationError(`${where} runs in a ${kind} scope, and the resolvers ${able.join(", ")} can all resolve one. Fix: name the one to use, as scopeResolvers: { ${kind}: "${able[0]!}" }.`)
  if (chosen !== undefined && !able.includes(chosen)) throw new ConfigurationError(`${where}: scopeResolvers names "${chosen}" for a ${kind} scope, but no such resolver resolves one. Fix: use ${able.join(" or ")}.`)
  return { kind: "resolver", resolverKey: chosen ?? able[0]!, allowedTargetKinds: [kind as ScopeKind] }
}

function binding(args: Pick<CompiledRouteBinding, "routeKey" | "method" | "pathTemplate" | "exposure" | "operationKey" | "scopeResolution"> & { readonly mutates: boolean; readonly moduleKey: string }): CompiledRouteBinding {
  const { mutates, moduleKey, ...route } = args
  return Object.freeze<CompiledRouteBinding>({
    ...route,
    definitionVersion: 1,
    transport: "http",
    anonymousPrincipal: route.exposure === "public" ? { allowed: true, principal: createAnonymousPrincipal() } : { allowed: false },
    inputPolicy: {},
    outputPolicy: {},
    mutation: { allowed: mutates },
    authorizationPlanKey: moduleKey,
  })
}

function withBindings(runtime: UnboundRuntime, added: CrudRouteBindings | Readonly<Record<string, CompiledRouteBinding>>): CrudRuntime {
  const { requestNormalization } = runtime
  return { ...runtime, requestNormalization: { ...requestNormalization, routeBindings: { ...requestNormalization.routeBindings, ...added } as FrameworkRequestNormalization["routeBindings"] } }
}

/** The kind of scope a read or a mutation runs in: that of the entities it names, or else the runtime's own. */
function scopeKindOf(declaration: DefinedRead<any> | DefinedMutation<any>, runtime: UnboundRuntime): string {
  const named: readonly AnyEntityDefinition[] = isDefinedRead(declaration)
    ? [...(declaration.returns === "plain" ? [] : [declaration.returns.entity]), ...(declaration.cache?.reads ?? [])]
    : Array.isArray(declaration.changes) ? declaration.changes as readonly AnyEntityDefinition[] : []
  return named[0]?.entityScope.kind ?? runtime.scope.scope
}

/**
 * The runtime with the route of a read or a mutation added, made from its contract. Give the result to `createReadHandler` or
 * `createMutationHandler`.
 */
export function bindRoute(runtime: UnboundRuntime, declaration: DefinedRead<any> | DefinedMutation<any>, options: BindRouteOptions = {}): CrudRuntime {
  if (!isDefinedRead(declaration) && !isDefinedMutation(declaration)) throw new ConfigurationError("bindRoute() needs what defineRead() or defineMutation() returned, because a copy or a cast was never checked. Fix: pass that object.")
  const contract = declaration.contract as RouteContract
  const mutates = isDefinedMutation(declaration)
  const where = `${mutates ? "Mutation" : "Read"} "${contract.operationId}"`
  return withBindings(runtime, {
    [contract.operationId]: binding({
      routeKey: contract.routeKey ?? contract.operationId,
      method: contract.method,
      pathTemplate: contract.path.replaceAll(/\{([^{}]+)\}/g, ":$1"),
      exposure: contract.exposure,
      operationKey: mutates ? declaration.operation.key : contract.operationId,
      scopeResolution: scopeResolution(where, runtime, scopeKindOf(declaration, runtime), options.scopeResolvers),
      mutates,
      moduleKey: declaration.moduleKey,
    }),
  })
}

/** The runtime with the routes of an entity added: one for each route the entity enables. Give the result to `CRUD()`. */
export function bindEntity(runtime: UnboundRuntime, definition: AnyEntityDefinition, options: BindEntityOptions): CrudRuntime {
  assertEntityDefinition("bindEntity(): the definition", definition)
  const where = `Entity "${definition.entity.name}"`
  if (!isObject(options) || typeof options.path !== "string" || !/^(\/[^/:{}?#\s]+)+$/.test(options.path)) throw new ConfigurationError(`${where} has no usable path, so no request could reach it. Fix: use a path that starts with "/" and has no parameters, such as "/tasks".`)
  const { path, publicRoutes = [], scopeResolvers } = options
  if (!Array.isArray(publicRoutes) || publicRoutes.some((route: unknown) => route !== "list" && route !== "detail")) throw new ConfigurationError(`${where}: publicRoutes may name only list and detail, because a write always needs a signed-in caller. Fix: correct it, or leave it out.`)
  const disabled = publicRoutes.find((route: "list" | "detail") => definition.routes[route] === false)
  if (disabled !== undefined) throw new ConfigurationError(`${where}: publicRoutes names ${String(disabled)}, which the entity turns off, so it would have no effect. Fix: remove it, or turn the route on.`)
  const resolution = scopeResolution(where, runtime, definition.entityScope.kind, scopeResolvers)
  const enabled = CRUD_ROUTES.filter(([route]) => definition.routes[route] !== false)
  if (enabled.length === 0) throw new ConfigurationError(`${where} turns every route off, so there is nothing to serve. Fix: turn a route on, or leave the entity out.`)
  // Its own routes replace those of any other entity: every CRUD() looks its routes up under the same five names.
  const others = Object.fromEntries(Object.entries(runtime.requestNormalization.routeBindings ?? {}).filter(([key]) => !CRUD_ROUTES.some(([route]) => route === key)))
  return withBindings({ ...runtime, requestNormalization: { ...runtime.requestNormalization, routeBindings: others as FrameworkRequestNormalization["routeBindings"] } }, Object.fromEntries(enabled.map(([route, method, suffix]) => [route, binding({
    routeKey: `${definition.moduleKey}.${route}`,
    method,
    pathTemplate: `${path}${suffix}`,
    exposure: (publicRoutes as readonly string[]).includes(route) ? "public" : "authenticated",
    operationKey: `${definition.moduleKey}.${route}`,
    scopeResolution: resolution,
    mutates: method !== "GET",
    moduleKey: definition.moduleKey,
  })])))
}
