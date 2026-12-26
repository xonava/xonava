import type { CompiledRouteBinding } from "@xonava/core/bootstrap"
import { ConfigurationError } from "@xonava/core/domain"
import { assertEntitySettingDefaults } from "@xonava/core/entity"
import { generateOpenApiDocument } from "../openapi/generateOpenApiDocument"
import type { RouteContract } from "../openapi/routeContract"
import type { OpenApiCrudExamples, OpenApiDocument, OpenApiOptions } from "../openapi/types"
import { assertFrameworkAdapterDeps, type CrudRouteBindings, type FrameworkAdapterDeps } from "../server"
import { CRUD, type CrudRuntime } from "./crud"
import { createMutationHandler } from "./createMutationHandler"
import { createReadHandler, type CustomRouteHandler } from "./createReadHandler"
import { isDefinedMutation, type DefinedMutation } from "./defineMutation"
import { isDefinedRead, type DefinedRead } from "./defineRead"
import { assertEntityDefinition, type AnyEntityDefinition } from "./entityScopeKinds"
import { crudHttpRoutes, type HttpHandler } from "./frameworkAdapter"
import { resolveRequestMetadata } from "./requestBody"
import { bindEntity, bindRoute, type BindEntityOptions, type RequestNormalizationSettings, type ScopeResolverChoice } from "./routeBindings"
import { assertKeys, isObject } from "./routeDeclaration"
import { createRouteMatcher, routeShape } from "./routeMatcher"

/** One entity of an application: its definition, where it is served, and the settings `CRUD()` takes for it alone. */
export interface ApplicationEntity<TDefinition extends AnyEntityDefinition = AnyEntityDefinition> extends Pick<BindEntityOptions, "path" | "publicRoutes">, Pick<CrudRuntime, "update" | "pagination"> {
  readonly definition: TDefinition
  /** Examples for the API document. */
  readonly examples?: OpenApiCrudExamples
}

/** What the whole application shares: the runtime of `CRUD()`, without its route bindings and without what belongs to one entity. */
export type ApplicationRuntime = Omit<CrudRuntime, "requestNormalization" | "update" | "pagination" | "resources"> & { readonly requestNormalization: Omit<RequestNormalizationSettings, "routeBindings"> }

type Entities = Readonly<Record<string, ApplicationEntity>>
type Reads = Readonly<Record<string, DefinedRead<any>>>
type Mutations = Readonly<Record<string, DefinedMutation<any>>>

export interface ApplicationOptions<TEntities extends Entities, TReads extends Reads, TMutations extends Mutations> {
  readonly runtime: ApplicationRuntime
  readonly entities?: TEntities
  readonly reads?: TReads
  readonly mutations?: TMutations
  /** Names the scope resolver for a kind of scope, when the runtime has several that can resolve it. */
  readonly scopeResolvers?: ScopeResolverChoice
  /** Makes the API document. Leave it out for none. */
  readonly openapi?: OpenApiOptions
}

/** One route of an application, for a server that registers its routes one by one. */
export interface ApplicationRoute {
  /** `tasks.list` for an entity's route, or the name of the read or mutation. */
  readonly name: string
  readonly method: string
  /** The path with `:name` for each parameter. */
  readonly path: string
  readonly binding: CompiledRouteBinding
  readonly handler: HttpHandler
}

export type ApplicationHandlers<TEntities, TReads, TMutations> =
  & { readonly [K in keyof TEntities]: ReturnType<typeof CRUD> }
  & { readonly [K in keyof TReads | keyof TMutations]: CustomRouteHandler }

export interface Application<TEntities extends Entities, TReads extends Reads, TMutations extends Mutations> {
  /** The handlers by name, the same ones `CRUD()`, `createReadHandler()` and `createMutationHandler()` give. */
  readonly handlers: ApplicationHandlers<TEntities, TReads, TMutations>
  readonly routes: readonly ApplicationRoute[]
  /** Answers any request of the application. For every server that speaks `Request` and `Response`. */
  readonly handle: (request: Request) => Promise<Response>
  /** The API document, when `openapi` was given. */
  readonly openapi: OpenApiDocument | undefined
  /** What the typed clients take: `createCrudClient(resources, ...)` and `createOperationClient(operations, ...)`. */
  readonly clientContracts: {
    readonly resources: { readonly [K in keyof TEntities]: { readonly definition: TEntities[K]["definition"]; readonly routeBindings: CrudRouteBindings } }
    readonly operations: { readonly [K in keyof TReads]: TReads[K]["contract"] } & { readonly [K in keyof TMutations]: TMutations[K]["contract"] }
  }
}

const OPTION_KEYS: ReadonlySet<string> = new Set(["runtime", "entities", "reads", "mutations", "scopeResolvers", "openapi"])
const ENTITY_KEYS: ReadonlySet<string> = new Set(["definition", "path", "publicRoutes", "update", "pagination", "examples"])
const RUNTIME_KEYS: ReadonlySet<string> = new Set([
  "adapterDeps", "requestNormalization", "scope", "createPersistence", "getCacheAdapter", "resolveReadPersistence", "auditSinkFactory", "outboxSinkFactory", "runtimeCapabilities",
  "searchPorts", "cursorIntegrity", "schemaGuard", "live", "featureFlags", "quota", "defaults",
] satisfies readonly (keyof ApplicationRuntime)[])
const NORMALIZATION_KEYS: ReadonlySet<string> = new Set([
  "resolverBindings", "trustedHeaders", "readsRequestBody", "resolveTrustedSession", "resolveAdmissionEvidence", "verifyDelegationRevocation",
] satisfies readonly (keyof ApplicationRuntime["requestNormalization"])[])

const DEPS_KEYS: ReadonlySet<string> = new Set([
  "telemetry", "tracing", "metrics", "trustIncomingTrace", "getRateLimitStore", "resolveClientIp", "resolveHttpMetadata", "assertValidCsrf", "csrfReadsRequestBody", "resolveAbacBundle",
  "resolveModuleAuthorizationFacts", "createIdempotencyPort",
] satisfies readonly (keyof FrameworkAdapterDeps)[])

/**
 * Wires a whole application in one call. It adds no rule of its own: every entity goes through `CRUD()`, every read through
 * `createReadHandler()` and every mutation through `createMutationHandler()`, so any of them can be taken out and wired by hand.
 */
export function createApplication<const TEntities extends Entities = {}, const TReads extends Reads = {}, const TMutations extends Mutations = {}>(options: ApplicationOptions<TEntities, TReads, TMutations>): Application<TEntities, TReads, TMutations> {
  if (!isObject(options)) throw new ConfigurationError("createApplication() needs an object. Fix: pass { runtime, entities, reads, mutations }.")
  assertKeys("createApplication()", options, OPTION_KEYS)
  const { runtime, scopeResolvers, openapi } = options as ApplicationOptions<Entities, Reads, Mutations>
  if (!isObject(runtime) || !isObject(runtime.requestNormalization)) throw new ConfigurationError("createApplication() needs a runtime with adapterDeps, requestNormalization, scope, createPersistence and getCacheAdapter. Fix: pass the object you would give to CRUD(), without route bindings.")
  assertKeys("createApplication(): runtime", runtime, RUNTIME_KEYS)
  assertKeys("createApplication(): runtime.requestNormalization", runtime.requestNormalization, NORMALIZATION_KEYS)
  assertFrameworkAdapterDeps(runtime.adapterDeps)
  assertEntitySettingDefaults(runtime.defaults)
  assertKeys("createApplication(): runtime.adapterDeps", runtime.adapterDeps, DEPS_KEYS)
  const group = <T>(name: "entities" | "reads" | "mutations"): readonly (readonly [string, T])[] => {
    const value: unknown = options[name] ?? {}
    if (!isObject(value)) throw new ConfigurationError(`createApplication(): ${name} must be an object that gives each one a name. Fix: use ${name}: { name: ... }.`)
    return Object.entries(value) as [string, T][]
  }
  const entities = group<ApplicationEntity>("entities")
  const reads = group<DefinedRead<any>>("reads")
  const mutations = group<DefinedMutation<any>>("mutations")
  if (entities.length + reads.length + mutations.length === 0) throw new ConfigurationError("createApplication() has no entities, reads or mutations, so it would answer nothing. Fix: add one.")
  for (const [name, entry] of entities) {
    if (!isObject(entry)) throw new ConfigurationError(`createApplication(): entities.${name} must be { definition, path }. Fix: add where the entity is served.`)
    assertKeys(`createApplication(): entities.${name}`, entry, ENTITY_KEYS)
    assertEntityDefinition(`createApplication(): entities.${name}.definition`, entry.definition)
  }

  const handlers: Record<string, unknown> = {}
  const routes: ApplicationRoute[] = []
  const taken = { name: new Set<string>(), key: new Set<string>(), shape: new Map<string, string>() }
  const claim = (kind: "name" | "key", value: string, what: string): void => {
    if (taken[kind].has(value)) throw new ConfigurationError(`createApplication(): two declarations use the ${what} "${value}", so one would hide the other. Fix: give each its own.`)
    taken[kind].add(value)
  }
  const addRoute = (name: string, binding: CompiledRouteBinding, handler: HttpHandler): void => {
    claim("key", binding.routeKey, "route key")
    const route = Object.freeze({ name, method: binding.method, path: binding.pathTemplate, binding, handler })
    const shape = routeShape(route)
    const other = taken.shape.get(shape)
    if (other !== undefined) throw new ConfigurationError(`createApplication(): "${other}" and "${name}" both answer ${route.method} ${route.path}, so one would never be reached. Fix: give one another path or method.`)
    taken.shape.set(shape, name)
    routes.push(route)
  }

  const definitions = entities.map(([, { definition }]) => definition)
  const resources: Record<string, { readonly definition: AnyEntityDefinition; readonly routeBindings: CrudRouteBindings }> = {}
  for (const [name, { definition, path, publicRoutes, update, pagination }] of entities) {
    claim("name", name, "name")
    const bound = bindEntity(runtime, definition, { path, ...(publicRoutes ? { publicRoutes } : {}), ...(scopeResolvers ? { scopeResolvers } : {}) })
    const crud = CRUD(definition, { ...bound, resources: definitions, ...(update ? { update } : {}), ...(pagination ? { pagination } : {}) })
    const { routeBindings } = bound.requestNormalization
    handlers[name] = crud
    resources[name] = Object.freeze({ definition, routeBindings })
    const served = crudHttpRoutes(crud)
    for (const [index, route] of (["list", "detail", "create", "update", "delete"] as const).entries()) {
      const binding = routeBindings[route]
      if (binding) addRoute(`${name}.${route}`, binding, served[index]!.handler)
    }
  }

  const operations: Record<string, RouteContract> = {}
  const addDeclared = <T extends DefinedRead<any> | DefinedMutation<any>>(name: string, declaration: T, create: (runtime: CrudRuntime, declaration: T) => CustomRouteHandler): void => {
    claim("name", name, "name")
    const contract = declaration.contract as RouteContract
    const bound = bindRoute(runtime, declaration, scopeResolvers ? { scopeResolvers } : {})
    const handler = create(bound, declaration)
    handlers[name] = handler
    operations[name] = contract
    addRoute(name, bound.requestNormalization.routeBindings[contract.operationId]!, handler)
  }
  for (const [name, read] of reads) {
    if (!isDefinedRead(read)) throw new ConfigurationError(`createApplication(): reads.${name} was not made by defineRead(), so it was never checked. Fix: pass the object defineRead() returned.`)
    addDeclared(name, read, createReadHandler)
  }
  for (const [name, mutation] of mutations) {
    if (!isDefinedMutation(mutation)) throw new ConfigurationError(`createApplication(): mutations.${name} was not made by defineMutation(), so it was never checked. Fix: pass the object defineMutation() returned.`)
    addDeclared(name, mutation, createMutationHandler)
  }

  const document = openapi === undefined ? undefined : generateOpenApiDocument({
    resources: entities.map(([name, { update, pagination, examples }]) => ({ ...resources[name]!, scope: runtime.scope, ...(runtime.defaults ? { defaults: runtime.defaults } : {}), ...(pagination ? { pagination } : {}), ...(update ? { update } : {}), ...(examples ? { examples } : {}) })),
    operations: Object.entries(operations).map(([name, contract]) => ({ contract, binding: routes.find((route) => route.name === name)!.binding })),
  }, openapi)
  const { resolveClientIp, resolveHttpMetadata } = runtime.adapterDeps

  return Object.freeze({
    handlers: Object.freeze(handlers),
    routes: Object.freeze(routes),
    handle: createRouteMatcher(routes, (request) => resolveRequestMetadata(request, resolveClientIp, resolveHttpMetadata?.(request))),
    openapi: document,
    clientContracts: Object.freeze({ resources: Object.freeze(resources), operations: Object.freeze(operations) }),
  }) as unknown as Application<TEntities, TReads, TMutations>
}
