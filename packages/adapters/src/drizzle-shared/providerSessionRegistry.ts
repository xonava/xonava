import { ConfigurationError } from "@xonava/core/domain"
import { persistenceRoot, type PersistenceProvider } from "@xonava/core/persistence"

/**
 * The single `provider -> Drizzle session` lookup of a dialect. Sessions are registered against the provider's root identity,
 * which the framework shares with every attenuated view of that provider (tenant-scoped, plan-constrained, deadline-guarded).
 *
 * Two readers, one map:
 * - `exact` is the public accessor (`getDrizzleSession`). It answers only for the provider the adapter built: handing user
 *   code the raw session through an attenuated view would bypass the attenuation.
 * - `resolve` is for the adapter's own durable-effect stores (idempotency, audit, outbox, tag generations), which the framework
 *   invokes with the operation's attenuated transaction provider and which write only their own tables.
 */
export interface ProviderSessionRegistry<TSession> {
  register(provider: PersistenceProvider, session: TSession): void
  exact(provider: PersistenceProvider): TSession
  resolve(provider: PersistenceProvider): TSession
}

export function createProviderSessionRegistry<TSession>(missingMessage: string): ProviderSessionRegistry<TSession> {
  const sessions = new WeakMap<object, TSession>()
  const lookup = (provider: PersistenceProvider, allowDerived: boolean): TSession => {
    const root = persistenceRoot(provider)
    const session = allowDerived || !root.derived ? sessions.get(root.key) : undefined
    if (session === undefined) throw new ConfigurationError(allowDerived
      ? `${missingMessage}, so its session cannot be resolved. Fix: pass the persistence provider the adapter created, or a view derived from it.`
      : `${missingMessage}, so its session cannot be handed out. Fix: pass the persistence provider the adapter created; a derived view (tenant-scoped, plan-constrained or deadline-guarded) has no accessor to the raw session.`)
    return session
  }
  return {
    register: (provider, session) => { sessions.set(persistenceRoot(provider).key, session) },
    exact: (provider) => lookup(provider, false),
    resolve: (provider) => lookup(provider, true),
  }
}
