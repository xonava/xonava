/* eslint-disable @typescript-eslint/require-await */
import { assertNoLegacyIdempotencyScope, type ScopedFrameworkValidatedContext } from "./writeRoute"
import { createReadAdmission } from "./crudHandlers/readAdmission"
import { createListHandler } from "./crudHandlers/list"
import { createDetailHandler } from "./crudHandlers/detail"
import { createCreateHandler } from "./crudHandlers/create"
import { createUpdateHandler } from "./crudHandlers/update"
import { createDeleteHandler } from "./crudHandlers/delete"
import { assertCrudRouteBinding, buildCrudInvalidationTags, crudWriteLive, capabilityModeOf, resolveCacheInvalidation, createShared, crudRoutesOf } from "./crudHandlers/shared"
import { defaultIdParams, type CrudOptions, type CrudRoutesConfig, type CrudShared, type SelectableRow } from "./crudHandlers/types"
import type { RequestContext } from "@xonava/core/domain"
import type { RuntimeCapabilities } from "@xonava/core/bootstrap"
import type { SortSpec } from "@xonava/core/query"
import { frameworkJson } from "./handleFrameworkCoreError"

export type { CrudOptions }

export function createCrudHandlersInternal<TRow extends SelectableRow, TCreateBody = TRow, TUpdateBody = Partial<TRow>, TListRow extends SelectableRow = TRow, TDetailRow extends SelectableRow = TRow>(options: CrudOptions<TRow, TCreateBody, TUpdateBody, TListRow, TDetailRow>) {
  const capabilityMode = capabilityModeOf(options)
  const routes: CrudRoutesConfig = crudRoutesOf(options)
  // A write binding is read per request, so it is not required here, but a public one is refused now, like a public list or detail.
  for (const action of ["create", "update", "delete"] as const) if (routes[action]) assertCrudRouteBinding(options.requestNormalization, action, options.moduleKey, { required: false })
  const writeRuntimeCapabilities: RuntimeCapabilities = options.runtimeCapabilities
  const invalidateTags = options.cache.enabled !== true ? undefined : async (validated: ScopedFrameworkValidatedContext, context: RequestContext, bundle: import("../server").AbacBundle | null) => buildCrudInvalidationTags(options.cache.tag, context, resolveCacheInvalidation(options, bundle), (validated.validatedParams as { id?: unknown } | undefined)?.id)
  assertNoLegacyIdempotencyScope(options.scope)
  const base = { options, entity: options.entity, deps: options.adapterDeps, idParamsSchema: options.validation?.idParams ?? defaultIdParams, capabilityMode, writeCapabilityConfig: capabilityMode.enabled ? { customCapabilityKey: capabilityMode.key } : { skipCapabilityCheck: true }, routes, writeRuntimeCapabilities, ...(invalidateTags ? { invalidateTags } : {}), ...(options.live ? { writeLive: crudWriteLive(options, options.live.bus) } : {}), resolveDefaultSort: (): SortSpec[] | undefined => options.listDefaults?.sortColumn ? [{ field: options.listDefaults.sortColumn, direction: options.listDefaults.sortDesc ? "desc" : "asc" }] : undefined }
  const shared = { ...base, admitRead: createReadAdmission(options), ...createShared(options, routes, capabilityMode) } as CrudShared<TRow, TCreateBody, TUpdateBody, TListRow, TDetailRow>
  const list = createListHandler(shared); const detail = createDetailHandler(shared); // Write handlers are built only for enabled routes, so a disabled route needs no binding.
  const create = routes.create ? createCreateHandler(shared) : undefined; const update = routes.update ? createUpdateHandler(shared) : undefined; const deleteHandler = routes.delete ? createDeleteHandler(shared) : undefined
  return { list, detail, create: async (request: Request) => create ? create(request) : methodNotAllowed(), update: async (request: Request, context?: { params?: Promise<unknown> }) => update ? update(request, context) : methodNotAllowed(), delete: async (request: Request, context?: { params?: Promise<unknown> }) => deleteHandler ? deleteHandler(request, context) : methodNotAllowed() }
}

function methodNotAllowed(): Response { return frameworkJson({ error: "Method Not Allowed" }, { status: 405 }) }
