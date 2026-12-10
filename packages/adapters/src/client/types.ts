import type { CompiledEntityDefinition } from "@xonava/core/entity"
import type { CrudRouteBindings } from "../server"

/** A mounted `CRUD()` module as the client reads it: the compiled entity definition and the compiled route bindings. */
export interface CrudClientResource<TDefinition extends CompiledEntityDefinition<any, any, any, any, any, any, any> = CompiledEntityDefinition<any, any, any, any, any, any, any>> {
  readonly definition: TDefinition
  /** A binding for every route the entity enables, as `CRUD()`'s request normalization holds them. */
  readonly routeBindings: CrudRouteBindings
}

export type CrudClientResources = Readonly<Record<string, CrudClientResource>>

export interface CrudClientOptions {
  /** Where the routes are served, without a trailing path the bindings already carry: `https://api.example.com`. */
  readonly baseUrl: string
  /** The Fetch implementation. Defaults to the global `fetch`, looked up on every call. */
  readonly fetch?: (input: string, init: RequestInit) => Promise<Response>
  /** Headers sent with every request (an `Authorization` token, a CSRF token). A function is called once per request. The client's own headers win. */
  readonly headers?: Readonly<Record<string, string>> | (() => Readonly<Record<string, string>> | Promise<Readonly<Record<string, string>>>)
  /** Generates the `Idempotency-Key` of a write that needs one. Defaults to `crypto.randomUUID()`. */
  readonly idempotencyKey?: () => string
  /** Sent as the Fetch `credentials` mode; set `"include"` for a cookie session on another origin. */
  readonly credentials?: RequestCredentials
}

/** Options every call takes. */
export interface CrudCallOptions {
  readonly signal?: AbortSignal
}

/**
 * Options of a read. `include` names relation paths the entity allowlists for that route (`posts`, `posts.author`); the client
 * refuses a path the entity does not allowlist before sending. The relations that come back are typed through the optional
 * `TRelations` type argument of `get` and `list` (see {@link CrudRecordWith}), because a relation's target type is not part of
 * the entity definition's type.
 */
export interface CrudReadOptions extends CrudCallOptions {
  readonly include?: readonly string[]
  /**
   * The read consistency to ask for. `bounded-stale` takes the most the serving source may trail the primary; the route
   * refuses a bound below its floor and decides by itself whether the primary may serve it (there is no `fallbackToPrimary`
   * to ask for). `transaction` is not available over HTTP. The result's `readSource` says what served the read.
   */
  readonly consistency?: CrudReadConsistency
}

/** A read consistency an HTTP caller may ask for. */
export type CrudReadConsistency = "strong" | "session" | "eventual" | { readonly class: "bounded-stale"; readonly maxLagMs: number }

/** What served a read that asked for a consistency, as the response headers report it. */
export interface CrudReadSource {
  readonly source: "primary" | "replica"
  /** The lag in milliseconds the source was proven to be within, for a `bounded-stale` read. */
  readonly lagMs: number | undefined
  /** A `bounded-stale` read no replica could prove was served by the primary because the route allows it. */
  readonly fellBackToPrimary: boolean
}

/** A to-one relation as it arrives: the related record the caller may read, or `null`. */
export type CrudRelationOne<TTarget> = CrudRecord<TTarget> | null
/** A to-many relation as it arrives: the related records the caller may read, possibly none. */
export type CrudRelationMany<TTarget> = readonly CrudRecord<TTarget>[]
/** A record with the relations that were asked for: `get<{ posts: CrudRelationMany<Post> }>(id, { include: ["posts"] })`. */
export type CrudRecordWith<TRow, TRelations extends object = object> = CrudRecord<TRow> & { readonly [K in keyof TRelations]?: TRelations[K] }

/** Options of a write that needs an `Idempotency-Key`: pass the key of an earlier attempt to retry it. */
export interface CrudWriteOptions extends CrudCallOptions {
  readonly idempotencyKey?: string
}

/**
 * Options of an update or a delete. `version` is required: an entity that enables update or delete routes must have a version
 * field (`defineEntity` refuses it otherwise), and the handler answers 428 without `If-Match`. Pass the `version` value of the
 * record you read.
 */
export interface CrudVersionedWriteOptions extends CrudWriteOptions {
  readonly version: number
}

export interface CrudFilterCondition {
  readonly field: string
  readonly operator: string
  readonly value?: unknown
  readonly logic?: "AND" | "OR"
  readonly conditions?: readonly CrudFilterCondition[]
}

/** The list query the framework's default list schema reads. An entity with its own `listQuery` schema is typed from that schema instead. */
export interface CrudDefaultListQuery {
  readonly page?: number
  readonly pageSize?: number
  readonly sorting?: readonly { readonly id: string; readonly desc?: boolean }[]
  readonly filters?: { readonly logic?: "AND" | "OR"; readonly search?: string; readonly conditions?: readonly CrudFilterCondition[] }
  /** Field names to return; sent comma-separated. */
  readonly fields?: readonly string[]
  readonly cursor?: string
  readonly before?: string
  readonly limit?: number
}

/**
 * A record as a caller receives it. Every field is optional because field-level read policy can omit any field and `fields`
 * narrows a list to the fields asked for. A field the policy masks arrives as a masked string (`j***@example.com`, `***1234`)
 * whatever its declared type, so each field is its declared type or `string`.
 */
export type CrudRecord<TRow> = { readonly [K in keyof TRow]?: TRow[K] | string }

export interface CrudPage<TRow, TRelations extends object = object> {
  readonly rows: readonly CrudRecordWith<TRow, TRelations>[]
  /** Offset pages only. */
  readonly rowCount?: number
  readonly page: number
  readonly pageSize: number
  /** Cursor pagination state, when the route paginates by cursor. */
  readonly pageInfo?: { readonly kind: string; readonly [key: string]: unknown }
}

/** The body of a create or update the caller may not read back: the write was applied. */
export interface CreatedOutsideReadScope { readonly success: true; readonly reason: "CREATED_OUTSIDE_READ_SCOPE" }
export interface UpdatedOutsideReadScope { readonly success: true; readonly reason: "UPDATED_OUTSIDE_READ_SCOPE" }

/** The parts of a response every result carries. */
export interface CrudResponseMeta {
  readonly status: number
  readonly headers: Headers
  /** The `x-request-id` the server assigned, when it sent one. */
  readonly requestId: string | undefined
  /** What served the read, when the request asked for a consistency and the server reported it. */
  readonly readSource: CrudReadSource | undefined
}

/** A response with an HTTP error status, decoded from the error envelope. The client does not throw for these. */
export interface CrudFailure extends CrudResponseMeta {
  readonly ok: false
  readonly error: { readonly code: string; readonly message: string; readonly details: unknown }
  /** Seconds from `Retry-After` (429, 503), when the server sent a number. */
  readonly retryAfterSeconds: number | undefined
}

export type CrudSuccess<TOutcome extends string, TData> = CrudResponseMeta & { readonly ok: true; readonly outcome: TOutcome; readonly data: TData }

/** The `Idempotency-Key` a write was sent with: reuse it to retry the same write. */
export interface CrudWriteKey { readonly idempotencyKey: string }

export type CrudListResult<TRow, TRelations extends object = object> = CrudSuccess<"page", CrudPage<TRow, TRelations>> | CrudFailure
export type CrudGetResult<TRow, TRelations extends object = object> = CrudSuccess<"record", CrudRecordWith<TRow, TRelations>> | CrudFailure
export type CrudCreateResult<TRow> = (CrudSuccess<"record", CrudRecord<TRow>> | CrudSuccess<"outside-read-scope", CreatedOutsideReadScope> | CrudFailure) & CrudWriteKey
export type CrudUpdateResult<TRow> = (CrudSuccess<"record", CrudRecord<TRow>> | CrudSuccess<"outside-read-scope", UpdatedOutsideReadScope> | CrudFailure) & CrudWriteKey
export type CrudDeleteResult = (CrudSuccess<"deleted", { readonly message: "Deleted" }> | CrudFailure) & CrudWriteKey

type DefinitionParts<TResource> = TResource extends { readonly definition: CompiledEntityDefinition<infer TRow, infer TCreate, infer TUpdate, infer TList, infer TDetail, infer TId, infer TQuery> }
  ? { row: TRow; create: TCreate; update: TUpdate; list: TList; detail: TDetail; id: TId; query: TQuery }
  : never

/** The id argument: the `id` of the entity's own `idParams` schema when it has one, otherwise a string. */
export type CrudIdOf<TId> = unknown extends TId ? string : TId extends { readonly id: infer TIdValue } ? TIdValue : string
/** The list query argument: the entity's own `listQuery` schema type when it has one, otherwise the default query. */
export type CrudListQueryOf<TQuery> = unknown extends TQuery ? CrudDefaultListQuery : TQuery

/** `list(query?, options?)`; the query is required when the entity's own `listQuery` schema has a required field. */
export type CrudListArgs<TQuery> = object extends CrudListQueryOf<TQuery>
  ? [query?: CrudListQueryOf<TQuery>, options?: CrudReadOptions]
  : [query: CrudListQueryOf<TQuery>, options?: CrudReadOptions]

/** What the client offers for one `CRUD()` module. A route the entity disables throws {@link CrudClientMisuseError} when called. */
export interface CrudResourceClient<TResource extends CrudClientResource> {
  list<TRelations extends object = object>(...args: CrudListArgs<DefinitionParts<TResource>["query"]>): Promise<CrudListResult<DefinitionParts<TResource>["list"], TRelations>>
  get<TRelations extends object = object>(id: CrudIdOf<DefinitionParts<TResource>["id"]>, options?: CrudReadOptions): Promise<CrudGetResult<DefinitionParts<TResource>["detail"], TRelations>>
  create(body: DefinitionParts<TResource>["create"], options?: CrudWriteOptions): Promise<CrudCreateResult<DefinitionParts<TResource>["detail"]>>
  update(id: CrudIdOf<DefinitionParts<TResource>["id"]>, patch: DefinitionParts<TResource>["update"], options: CrudVersionedWriteOptions): Promise<CrudUpdateResult<DefinitionParts<TResource>["detail"]>>
  delete(id: CrudIdOf<DefinitionParts<TResource>["id"]>, options: CrudVersionedWriteOptions): Promise<CrudDeleteResult>
}

export type CrudClient<TResources extends CrudClientResources> = { readonly [K in keyof TResources]: CrudResourceClient<TResources[K]> }
