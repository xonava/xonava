import { ConfigurationError, ForbiddenError, createAbacAuthorizer, type RequestContext } from "@xonava/core/domain"
import { isCompiledEntityDefinition, type CompiledEntityDefinition } from "@xonava/core/entity"
import type { CacheAdapter } from "@xonava/core/cache"
import type { LiveEntityAccess } from "@xonava/core/live"
import { withSchemaGuard } from "@xonava/core/bootstrap"
import { applicationCacheService } from "../cache/applicationCacheService"
import type { CrudRuntime } from "./crud"
import { crudOptionsFor } from "./crudHandlers/options"
import { buildScopeCacheTags, buildStructuralScope, capabilityModeOf, createShared, crudRoutesOf, loadExistingRecord } from "./crudHandlers/shared"
import { defaultIdParams } from "./crudHandlers/types"

type AnyDefinition = CompiledEntityDefinition<any, any, any, any, any, any, any>

function assertDefinition(definition: AnyDefinition, caller: string): void {
  if (!isCompiledEntityDefinition(definition)) throw new ConfigurationError(`${caller} requires an entity definition created by defineEntity().`)
}

/**
 * Who may be told that an entity changed: those who may read it. Pass the definition and the runtime given to `CRUD()`. The list
 * check is the admission of the generated list route, and the record check reads the record as the detail route does, with the same
 * capability, policies, row scope and tenant scope. A read route the entity disables admits nobody. No rate limit is applied and no
 * read audit is written, because no data is given out; the hub bounds the checks.
 */
export function entityLiveAccess(definition: AnyDefinition, runtime: CrudRuntime): LiveEntityAccess {
  assertDefinition(definition, "entityLiveAccess()")
  const options = crudOptionsFor(definition, runtime, undefined)
  const routes = crudRoutesOf(options)
  const { enforceReadAccess } = createShared(options, routes, capabilityModeOf(options))
  const primaryKey = options.entity.primaryKey ?? "id"

  /** The row scope of the caller. Throws when the caller may not read the entity at all. */
  const readScope = async (context: RequestContext, signal: AbortSignal) => {
    const bundle = await enforceReadAccess(undefined, context)
    signal.throwIfAborted()
    if (bundle === undefined) throw new ForbiddenError("ABAC authorization bundle unavailable")
    return createAbacAuthorizer(bundle).assertCollectionAction("read").scope
  }

  const checks = withSchemaGuard({
    async list(context: RequestContext, { signal }: { readonly signal: AbortSignal }): Promise<boolean> {
      if (!routes.list) return false
      await readScope(context, signal)
      // Refuses a scope the entity has no rows in, as the list route does.
      buildStructuralScope(options.entity, context, options.entityScope)
      return true
    },
    async record(context: RequestContext, id: string, { signal }: { readonly signal: AbortSignal }): Promise<boolean> {
      if (!routes.detail || !accepts(options.validation?.idParams ?? defaultIdParams, id)) return false
      const scope = await readScope(context, signal)
      const row = await loadExistingRecord(options, id, context, scope) as Record<string, unknown> | null
      // Signals name the stored id. A subscription to another spelling of it would be admitted and never hear anything.
      return row !== null && String(row[primaryKey]) === id
    },
  }, runtime.schemaGuard)
  return Object.freeze({ entity: { moduleKey: definition.moduleKey, entity: definition.entity }, list: checks.list, record: checks.record })
}

/** Whether the detail route would look for exactly this id. */
function accepts(schema: { parse(value: unknown): unknown }, id: string): boolean {
  try { return (schema.parse({ id }) as { id?: unknown }).id === id } catch { return false }
}

/**
 * Retires every cached list and detail answer of an entity in one scope, for a write that does not go through its generated routes.
 * Pass it as `invalidate` to `liveChangeEffect`. It does nothing for an entity whose cache is off.
 */
export async function invalidateEntityCache(args: {
  readonly definition: AnyDefinition
  readonly context: RequestContext
  readonly getCacheAdapter: () => Promise<CacheAdapter>
}): Promise<void> {
  assertDefinition(args.definition, "invalidateEntityCache()")
  const { cache } = args.definition
  if (cache === false) return
  await applicationCacheService(await args.getCacheAdapter(), true).invalidateTags(buildScopeCacheTags(cache.tag, args.context))
}
