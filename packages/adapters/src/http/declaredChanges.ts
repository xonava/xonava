import { ConfigurationError, type RequestContext } from "@xonava/core/domain"
import { liveEntityMessages, type LiveBus, type LiveEntityChange } from "@xonava/core/live"
import type { CacheAdapter } from "@xonava/core/cache"
import type { CompiledRouteBinding } from "@xonava/core/bootstrap"
import type { ScopedFrameworkValidatedContext } from "./writeRoute"
import { buildScopeCacheTags } from "./crudHandlers/shared"
import { assertEntityDefinition, assertSameScope, type AnyEntityDefinition } from "./entityScopeKinds"

/**
 * One entity a write changes, and the ids of the records when they are known before the write. Or the cache tags the application
 * itself filed answers under with the cache domain.
 */
export type DeclaredChange =
  | { readonly entity: AnyEntityDefinition; readonly ids?: readonly string[] }
  | { readonly tags: readonly string[] }

/**
 * The entities a write changes: a list, or a function of the validated request. The function runs before the write and again when a
 * crashed write is retried, so it must give the same answer for the same request.
 */
export type MutationChanges<TRequest = any> =
  | readonly AnyEntityDefinition[]
  | ((args: { readonly input: TRequest; readonly context: RequestContext }) => readonly DeclaredChange[] | Promise<readonly DeclaredChange[]>)

export interface CompiledChanges {
  /** Whether the write may owe the cache something, so a cache must be there before it runs. */
  readonly clearsCache: boolean
  resolve(validated: ScopedFrameworkValidatedContext, context: RequestContext): Promise<{ readonly tags: string[]; readonly signals: readonly LiveEntityChange[] }>
}

interface ChangesArgs {
  readonly moduleKey: string
  readonly changes?: MutationChanges
  readonly live?: { readonly bus: LiveBus; readonly changed?: unknown }
  readonly invalidateTags?: unknown
  readonly getCacheAdapter?: () => Promise<CacheAdapter>
}

/** Checks `changes` when the handler is built, and turns it into the cache tags to clear and the live signals to send. */
export function compileDeclaredChanges(args: ChangesArgs, binding: CompiledRouteBinding, idempotent: boolean): CompiledChanges | undefined {
  const { changes, live } = args
  const where = `Write handler for "${args.moduleKey}"`
  if (changes === undefined) return undefined
  for (const [name, value] of [["invalidateTags", args.invalidateTags], ["live.changed", live?.changed]] as const) {
    if (value !== undefined) throw new ConfigurationError(`${where} declares both changes and ${name}, so one write would be announced twice or in the wrong order. Fix: remove ${name}; changes clears the cache and then signals.`)
  }
  const check = (entity: AnyEntityDefinition): void => {
    assertEntityDefinition(`${where}: each entity in changes`, entity)
    assertSameScope(`${where}: changes`, entity, binding)
  }
  if (typeof changes !== "function") {
    if (!Array.isArray(changes) || changes.length === 0) throw new ConfigurationError(`${where} declares changes that name no entity, so nothing would be cleared. Fix: pass a list such as [orders], or a function.`)
    for (const entity of changes) {
      check(entity)
      // A name no live topic can hold is refused now, not after the first write.
      if (live) liveEntityMessages({ entity })
    }
    if (new Set(changes).size !== changes.length) throw new ConfigurationError(`${where} lists an entity twice in changes. Fix: list each entity once.`)
  }
  const clearsCache = typeof changes === "function" ? args.getCacheAdapter !== undefined : changes.some((entity) => entity.cache !== false)
  if (clearsCache && !idempotent) throw new ConfigurationError(`${where} declares changes on an operation with idempotency mode "forbidden", so a crash after the commit would leave old cached answers. Fix: declare idempotency "required" or "derived" on the operation.`)
  if (clearsCache && !args.getCacheAdapter) throw new ConfigurationError(`${where} declares changes without a cache adapter provider, so nothing could be cleared. Fix: pass getCacheAdapter.`)

  return {
    clearsCache,
    async resolve(validated, context) {
      const declared: readonly DeclaredChange[] = typeof changes === "function" ? await changes({ input: { params: validated.validatedParams, query: validated.validatedQuery, body: validated.validatedBody }, context }) : changes.map((entity) => ({ entity }))
      const tags = new Set<string>()
      const signals: LiveEntityChange[] = []
      for (const change of declared) {
        if ("tags" in change) {
          if (!clearsCache) throw new ConfigurationError(`${where}: changes named cache tags, but the handler has no cache adapter provider. Fix: pass getCacheAdapter.`)
          for (const tag of change.tags) tags.add(tag)
          continue
        }
        const { entity, ids } = change
        if (typeof changes === "function") check(entity)
        if (entity.cache !== false) {
          if (!clearsCache) throw new ConfigurationError(`${where}: changes named the entity "${entity.entity.name}", whose answers are cached, but the handler has no cache adapter provider. Fix: pass getCacheAdapter.`)
          for (const tag of buildScopeCacheTags(entity.cache.tag, context)) tags.add(tag)
        }
        signals.push({ entity: { moduleKey: entity.moduleKey, entity: entity.entity }, ...(ids ? { ids } : {}) })
      }
      return { tags: [...tags], signals }
    },
  }
}
