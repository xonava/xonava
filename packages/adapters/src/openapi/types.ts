import type { CompiledEntityDefinition, EntitySettingDefaults, ListPaginationSettings } from "@xonava/core/entity"
import type { CrudScopeConfig } from "../http/createFrameworkWriteHandler"
import type { CrudRouteBindings } from "../server"
import type { RouteContract } from "./routeContract"

/** A JSON value: what an OpenAPI document is made of. */
export type OpenApiJson = null | boolean | number | string | readonly OpenApiJson[] | { readonly [key: string]: OpenApiJson }
export type OpenApiJsonObject = { readonly [key: string]: OpenApiJson }

/**
 * One `CRUD()` module as the application mounts it: the compiled entity definition, the compiled route bindings the module's
 * request normalization is given (`requestNormalization.routeBindings`, keyed `list`/`detail`/`create`/`update`/`delete`), and the
 * `scope` and `update` runtime settings it passes to `CRUD()`.
 */
export interface OpenApiCrudResource {
  readonly definition: CompiledEntityDefinition<any, any, any, any, any, any, any>
  /** A binding for every route the entity enables, and none for a route it disables. */
  readonly routeBindings: CrudRouteBindings
  /** The `scope` given to `CRUD()`. CRUD writes always require `Idempotency-Key`: their operations declare `idempotency: { mode: "required" }`. */
  readonly scope: CrudScopeConfig
  /** The `update` runtime setting given to `CRUD()`: fields a generic update refuses. */
  readonly update?: { readonly protectedFields?: readonly string[] }
  /** The `defaults` and `pagination` runtime settings given to `CRUD()`, so the document states the limits the routes run with. */
  readonly defaults?: EntitySettingDefaults
  readonly pagination?: ListPaginationSettings
  /** Named examples, emitted in the document and checked against the schemas they illustrate when it is generated. */
  readonly examples?: OpenApiCrudExamples
}

/** An example is a JSON object; each one must satisfy the schema of the record or the body it illustrates, or generation fails. */
export type OpenApiExampleSet = Readonly<Record<string, Readonly<Record<string, unknown>>>>

/** Examples of one `CRUD()` resource. An example for a route the entity disables is a `ConfigurationError`. */
export interface OpenApiCrudExamples {
  /** A record as the detail, create and update routes return it. */
  readonly record?: OpenApiExampleSet
  /** A create request body. */
  readonly create?: OpenApiExampleSet
  /** An update request body. */
  readonly update?: OpenApiExampleSet
}

/**
 * A declared route (`defineRouteContract`) the document describes next to the CRUD routes. Give the compiled route binding that
 * serves it (`requestNormalization.routeBindings`) to have the generator check that it serves what the contract says.
 */
export type OpenApiOperationInput = RouteContract | {
  readonly contract: RouteContract
  readonly binding?: { readonly routeKey: string; readonly transport: string; readonly method: string; readonly pathTemplate: string; readonly exposure: string }
}

/** The routed surface an OpenAPI document is generated from. */
export interface OpenApiCompiledInput {
  readonly resources: readonly OpenApiCrudResource[]
  /** Custom operations and hand-written endpoints, each declared once with `defineRouteContract`. */
  readonly operations?: readonly OpenApiOperationInput[]
}

export interface OpenApiServer {
  readonly url: string
  readonly description?: string
}

/** An OpenAPI security scheme object (`{ type: "http", scheme: "bearer" }`, ...); copied into the document as given. */
export type OpenApiSecurityScheme = { readonly type: "apiKey" | "http" | "oauth2" | "openIdConnect" | "mutualTLS" } & OpenApiJsonObject

export interface OpenApiOptions {
  readonly title: string
  readonly version: string
  readonly description?: string
  readonly servers?: readonly OpenApiServer[]
  /**
   * How an authenticated route is authenticated. The framework resolves the session in host code, so the document cannot know
   * the scheme: it is required whenever any documented route is authenticated.
   */
  readonly securitySchemes?: Readonly<Record<string, OpenApiSecurityScheme>>
  /** Security requirement alternatives for authenticated routes. Defaults to each declared scheme alone (any one of them suffices). */
  readonly security?: readonly Readonly<Record<string, readonly string[]>>[]
}

export interface OpenApiDocument {
  readonly openapi: "3.1.0"
  readonly info: OpenApiJsonObject
  readonly servers?: readonly OpenApiJson[]
  readonly paths: { readonly [path: string]: { readonly [method: string]: OpenApiJsonObject } }
  readonly components: { readonly schemas: { readonly [name: string]: OpenApiJsonObject }; readonly responses?: { readonly [name: string]: OpenApiJsonObject }; readonly securitySchemes?: { readonly [name: string]: OpenApiJsonObject } }
}
