import { z } from "zod"
import { MAX_LIST_PAGE_SIZE } from "@xonava/core/entity"
import type { AuditSink, OutboxSink } from "@xonava/core/events"
import type { CacheAdapter } from "@xonava/core/cache"
import type { PersistenceProvider } from "@xonava/core/persistence"
import type { RuntimeCapabilities } from "@xonava/core/bootstrap"
import type { ValidationSchema } from "@xonava/core/kernel"
import type { EntityVersion } from "@xonava/core/serialization"
import type {
  CapabilityCheckConfig,
  CrudLifecycle,
  EntityScopeDefinition,
} from "@xonava/core/entity"
import type { EntityDescriptor } from "@xonava/core/persistence"
import type { LoadedCommittedRecord } from "../committedRecord"
import type { RequestContext } from "@xonava/core/domain"
import type { FrameworkAdapterDeps, FrameworkRequestNormalization } from "../../server"
import type {
  CrudScopeConfig,
  ScopedFrameworkValidatedContext,
} from "../createFrameworkWriteHandler"
import type { FilterFieldMeta } from "@xonava/core/domain"
import type { CursorIntegrityPort } from "@xonava/core/query"

export type SelectableRow = Record<string, unknown>
export type AuditObject = Record<string, unknown>

export type CreateOperationInput<TCreateBody> = {
  body: TCreateBody
  originalBody: TCreateBody
  id: string
}
export type UpdateOperationInput<TRow, TUpdateBody> = {
  id: string
  patch: TUpdateBody
  originalPatch: TUpdateBody
  existing: TRow
  expectedVersion?: EntityVersion
}
export type DeleteOperationInput<TRow> = { id: string; existing: TRow; expectedVersion?: EntityVersion }
export type MutationOutsideReadScope = {
  success: true
  reason: "CREATED_OUTSIDE_READ_SCOPE" | "UPDATED_OUTSIDE_READ_SCOPE"
}
export type MutationResult<TRow> =
  | {
      record: TRow
      /**
       * The committed row as read inside the writing transaction (the only
       * connection that can see the uncommitted write), under the caller's read
       * scope and projection. The `after` hook builds the response from it. Absent
       * on the atomic-batch path, where the write has already been applied when
       * `after` runs and a fresh read sees it.
       */
      committedRead?: LoadedCommittedRecord<TRow & Record<string, unknown>>
      /**
       * The writing transaction's persistence, handed to the
       * `projectCommittedResult` hook (read-only and scoped by `toCrudContext`)
       * so it sees the row just written. Absent on the atomic-batch path, where
       * the hook receives a fresh persistence. Internal: `after` builds a new
       * result, so this never reaches the response, audit payload or afterCommit.
       */
      hookPersistence?: PersistenceProvider
    }
  | MutationOutsideReadScope

export type RateLimitConfigs = {
  list?: import("@xonava/core/entity").EntityRateLimitSetting
  detail?: import("@xonava/core/entity").EntityRateLimitSetting
  create?: import("@xonava/core/entity").EntityRateLimitSetting
  update?: import("@xonava/core/entity").EntityRateLimitSetting
  delete?: import("@xonava/core/entity").EntityRateLimitSetting
}
export type ValidationSchemas = {
  idParams?: ValidationSchema
  createBody?: ValidationSchema
  updateBody?: ValidationSchema
  listQuery?: ValidationSchema
}
export interface AuditConfig {
  resource: string
  enabled?: boolean
  emitOn?: ("create" | "update" | "delete")[]
  includeValues?: boolean
  readAudit?: boolean
  fallbackAuditGuarantee?: "best-effort"
  fieldClassification?: import("@xonava/core/events").AuditFieldClassifications
  valueLimits?: import("@xonava/core/events").AuditValueLimits
  required?: boolean
  auditGuarantee?: "atomic" | "durable" | "best-effort"
  /** `"transaction"`: link the sealed record into its chain with the write (needs `auditGuarantee: "atomic"`). */
  link?: "deferred" | "transaction"
  requiredStateSemantics?: "committed-state"
  /** Why the change was made, read from the operation input (the validated request body is part of it). */
  resolveReason?(args: { input: unknown }): string | null | undefined
  reasonRequired?: boolean
}
export type ListDefaults = { sortColumn?: string; sortDesc?: boolean }
export type ListPaginationConfig =
  | ({ strategy: "offset" } & import("@xonava/core/entity").ListPaginationSettings)
  | import("@xonava/core/entity").EntityPageSizeConfig & { strategy: "cursor"; integrity: CursorIntegrityPort; uniqueFields: readonly string[]; nullableFields?: readonly string[]; maxCursorBytes?: number; /** Opt-in cursor lifetime in milliseconds; issued cursors then carry an integrity-protected expiry. */ cursorTtlMs?: number; /** Set by `CRUD()`: `page` and `pageSize` are refused outright on the route, even without a cursor (a direct handler user keeps the lenient default). */ refuseOffsetParameters?: boolean }
export type OptimisticConcurrencyConfig<TRow extends SelectableRow> = {
  versionField?: keyof TRow & string
}
export interface CrudRoutesConfig {
  list: boolean
  detail: boolean
  create: boolean
  update: boolean
  delete: boolean
}

export interface ResolvedReadPersistence {
  readonly persistence: PersistenceProvider
  /** Must be issued by core's `selectReadSource` (`resolveRead` does); a literal, spread copy or cast is refused. */
  readonly selection: import("@xonava/core/persistence").ReadSourceSelection
}
export type ResolveReadPersistence = (args: {
  readonly context: RequestContext
  readonly declaration: import("@xonava/core/query").ReadConsistencyDeclaration
}) => Promise<ResolvedReadPersistence>

export type EntityQueryLimitsWithBytes = import("@xonava/core/entity").EntityQueryLimits & {
  maxFilterValueBytes?: number
}

export interface CrudOptions<
  TRow extends SelectableRow,
  TCreateBody = TRow,
  TUpdateBody = Partial<TRow>,
  TListRow extends SelectableRow = TRow,
  TDetailRow extends SelectableRow = TRow,
> {
  adapterDeps: FrameworkAdapterDeps
  requestNormalization: FrameworkRequestNormalization
  scope: CrudScopeConfig
  moduleKey: string
  entity: EntityDescriptor<TRow>
  entityScope?: EntityScopeDefinition
  policy: CapabilityCheckConfig
  cache: { enabled?: boolean } & import("@xonava/core/entity").EntityCacheConfig
  getCacheAdapter: () => Promise<CacheAdapter>
  getRateLimitStore?: () => Promise<import("@xonava/core/rate-limit").RateLimitStore>
  createPersistence: (context: RequestContext) => PersistenceProvider
  auditSinkFactory?: (context: RequestContext, persistence?: PersistenceProvider) => AuditSink
  outboxSinkFactory?: (context: RequestContext, persistence?: PersistenceProvider) => OutboxSink
  runtimeCapabilities: RuntimeCapabilities
  validation?: ValidationSchemas
  rateLimit?: RateLimitConfigs
  crud?: CrudLifecycle<TRow, TCreateBody, TUpdateBody, TListRow, TDetailRow>
  routes?: Partial<CrudRoutesConfig>
  audit?: AuditConfig
  searchableColumns?: string[]
  queryLimits?: EntityQueryLimitsWithBytes
  searchStrategy?: import("@xonava/core/entity").EntitySearchStrategy
  /** The provider a `fullText` searchStrategy reads its matching keys from. */
  searchPort?: import("@xonava/core/query").SearchPort
  filterableColumns?: string[]
  sortableColumns?: string[]
  filterFieldMeta?: Record<string, FilterFieldMeta>
  listDefaults?: ListDefaults
  pagination?: ListPaginationConfig
  /** Declared by the entity: how the list reads rows under an ABAC bundle (projection pushdown). Absent: full rows. */
  list?: import("@xonava/core/entity").EntityListReadConfig
  optimisticConcurrency?: OptimisticConcurrencyConfig<TRow>
  /**
   * Generic-update settings. `protectedFields` reserves entity fields for
   * business actions: a generic update whose patch contains one is refused
   * with ForbiddenError.
   */
  update?: { protectedFields?: readonly string[] }
  /** Declared by the entity: the classes each read route accepts, the lag floor and the fallback. */
  readConsistency?: import("@xonava/core/entity").EntityReadConsistencyConfig
  /**
   * Routes a read that declared a class to the source that proves it (typically `TrustedPersistenceRouter.resolveRead`),
   * returning the persistence to read through and the selection core issued. Absent: the read goes through
   * `createPersistence`, whose repositories prove the class against their own source.
   */
  resolveReadPersistence?: ResolveReadPersistence
  /** The entities this entity's `include` allowlists read; present only when an allowlist is non-empty. */
  includes?: import("./includes").CrudIncludeConfig
  /** Declared by the entity: the anonymous reads a route bound public may serve. Never taken from a request. */
  publicRead?: import("@xonava/core/entity").EntityPublicReadConfig
  /** Where committed writes signal the entity's live topics; absent: they do not. */
  live?: { readonly bus: import("@xonava/core/live").LiveBus }
}

/** Upper bound on the offset page number accepted from callers. */
export const MAX_LIST_PAGE = 1_000_000

export const defaultListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(MAX_LIST_PAGE).optional(),
  pageSize: z.coerce.number().int().min(1).max(MAX_LIST_PAGE_SIZE).optional(),
  sorting: z.string().max(64 * 1024).optional(),
  filters: z.string().max(64 * 1024).optional(),
  cursor: z.string().max(32 * 1024).optional(),
  before: z.string().max(32 * 1024).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_LIST_PAGE_SIZE).optional(),
  fields: z.string().max(16 * 1024).optional(),
})
export const defaultIdParams = z.object({ id: z.string().uuid() }).strict()
export type ReadQuery = {
  page: number
  pageSize: number
  sorting?: string
  filters?: string
  cursor?: string
  before?: string
  limit?: number
  fields?: string
  /** Resolved from the `consistency` and `maxLagMs` parameters against the route policy; never part of the (possibly custom) list-query schema. */
  consistency?: import("@xonava/core/query").ReadConsistencyDeclaration
}

export type CrudShared<
  TRow extends SelectableRow,
  TCreateBody,
  TUpdateBody,
  TListRow extends SelectableRow,
  TDetailRow extends SelectableRow,
> = {
  options: CrudOptions<TRow, TCreateBody, TUpdateBody, TListRow, TDetailRow>
  entity: EntityDescriptor<TRow>
  deps: FrameworkAdapterDeps
  idParamsSchema: ValidationSchema
  capabilityMode: { enabled: boolean; key: string | undefined }
  writeCapabilityConfig: CapabilityCheckConfig
  routes: CrudRoutesConfig
  writeRuntimeCapabilities: RuntimeCapabilities
  invalidateTags?: (
    validated: ScopedFrameworkValidatedContext,
    context: RequestContext,
    bundle: import("../../server").AbacBundle | null
  ) => string[] | Promise<string[]>
  /** The tags a cached read depends on; a detail read passes the row id. */
  buildReadTags: (context: RequestContext, id?: string, bundle?: import("../../server").AbacBundle | null) => string[]
  /** The live signal of this entity's write handlers; present when the entity opted in. */
  writeLive?: import("../createFrameworkWriteHandler").WriteHandlerLive<unknown>
  resolveDefaultSort: () =>
    import("@xonava/core/query").SortSpec[] | undefined
  enforceReadRateLimit: (
    route: "list" | "detail",
    config:
      import("@xonava/core/entity").EntityRateLimitSetting | undefined,
    request: Request,
    context: RequestContext
  ) => Promise<void>
  enforceReadAccess: (
    request: Request | undefined,
    context: RequestContext,
    /** Present for a public route: the read runs as the anonymous principal under the declared public policies. */
    publicAccess?: import("./publicRead").PublicReadAccess,
  ) => Promise<import("../../server").AbacBundle | undefined>
  buildReadScope: (bundle: import("../../server").AbacBundle | undefined) => {
    filter:
      import("@xonava/core/domain").PredicateNode | undefined
    cacheScopeKey?: string
  }
  resolveReadScopeForContext: (context: RequestContext) => Promise<{
    filter:
      import("@xonava/core/domain").PredicateNode | undefined
    cacheScopeKey?: string
  }>
}
