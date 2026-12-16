import { ConfigurationError, encodeExecutionScopeId } from "@xonava/core/domain"
import {
  assertDatasourceReadCapabilities,
  assertReadSourceSelection,
  selectReadSource,
  type DatasourceCapabilities,
  type DatasourceKey,
  type DatasourceRoutingRequest,
  type PersistenceRouter,
  type ReadSourceCandidate,
  type ReadSourceSelection,
  type ReadTransactionState,
  type SourceLagPort,
} from "@xonava/core/persistence"
import type { ScopedPersistenceProvider } from "@xonava/core/persistence"
import type { ExecutionScope } from "@xonava/core/domain"
import type { IoContext } from "@xonava/core/operation"
import { ReadConsistencyUnprovableError, type ReadConsistencyDeclaration } from "@xonava/core/query"

export interface PersistenceRouteBinding {
  readonly capabilities: DatasourceCapabilities
  readonly resolve: (request: DatasourceRoutingRequest) => ScopedPersistenceProvider<ExecutionScope> | Promise<ScopedPersistenceProvider<ExecutionScope>>
  /** How far this source trails its primary. Required for a replica that proves `bounded-stale`; a primary needs none. */
  readonly lag?: SourceLagPort
}

/** A read to route: the sources that may serve it, the class it declares, and the transaction it runs in, if any. */
export interface ReadRoutingRequest {
  readonly scope: ExecutionScope
  readonly sources: readonly DatasourceKey[]
  readonly consistency: ReadConsistencyDeclaration
  /** Supplied by trusted infrastructure when the read runs inside the operation's transaction. */
  readonly transaction?: ReadTransactionState
  readonly io?: IoContext
  readonly now?: () => number
}

export interface RoutedRead {
  readonly provider: ScopedPersistenceProvider<ExecutionScope>
  readonly selection: ReadSourceSelection
}

function scopeIdOrUndefined(scope: ExecutionScope | undefined): string | undefined {
  if (!scope) return undefined
  try {
    return encodeExecutionScopeId(scope)
  } catch {
    return undefined
  }
}

/** Closed registry of trusted logical sources; callers cannot inject physical shard names. */
export class TrustedPersistenceRouter implements PersistenceRouter {
  readonly #bindings: ReadonlyMap<DatasourceKey, PersistenceRouteBinding>
  constructor(bindings: Readonly<Record<string, PersistenceRouteBinding>>) {
    this.#bindings = new Map(Object.entries(bindings) as [DatasourceKey, PersistenceRouteBinding][])
    if (this.#bindings.size === 0) throw new ConfigurationError("Persistence router requires at least one trusted datasource binding.")
    for (const [source, binding] of this.#bindings) {
      try { assertDatasourceReadCapabilities(binding.capabilities, binding.lag) } catch (error) { throw new ConfigurationError(`Datasource '${source}' is misconfigured: ${(error as Error).message} Fix: correct the datasource capabilities and lag port passed to the router.`) }
    }
  }

  /**
   * Resolves one named source for a class it lists. `transaction` and `bounded-stale` are refused here: the first needs the
   * transaction, the second a lag proof, and only `resolveRead` has them.
   */
  async resolve(request: DatasourceRoutingRequest): Promise<ScopedPersistenceProvider<ExecutionScope>> {
    if (request.consistency === "transaction" || request.consistency === "bounded-stale") {
      throw new ReadConsistencyUnprovableError(request.consistency, "source-not-proven", "resolve the read through resolveRead")
    }
    return this.#resolveBinding(request)
  }

  /** Chooses the source that proves a declared class for a read, then resolves its provider through the same checks as `resolve`. */
  async resolveRead(request: ReadRoutingRequest): Promise<RoutedRead> {
    const candidates: ReadSourceCandidate[] = request.sources.map(source => {
      const binding = this.#bindings.get(source)
      if (!binding) throw new ConfigurationError(`Datasource '${source}' is not registered with the persistence router. Fix: register it in the router datasources, or use a registered key.`)
      return { source, capabilities: binding.capabilities, ...(binding.lag ? { lag: binding.lag } : {}) }
    })
    const selection = await selectReadSource({
      declaration: request.consistency,
      candidates,
      ...(request.transaction ? { transaction: request.transaction } : {}),
      ...(request.io ? { io: request.io } : {}),
      ...(request.now ? { clock: { now: () => new Date(request.now!()) } } : {}),
    })
    return { provider: await this.resolveSelected(selection, request.scope, request.now), selection }
  }

  /**
   * Resolves the provider of a selection. Only a selection issued by core is accepted (a literal, spread copy, JSON round trip
   * or cast is refused), and a replica selection stops proving its bound once `expiresAtMs` passes.
   */
  async resolveSelected(selection: ReadSourceSelection, scope: ExecutionScope, now: () => number = Date.now): Promise<ScopedPersistenceProvider<ExecutionScope>> {
    assertReadSourceSelection(selection)
    if (selection.expiresAtMs !== undefined && now() > selection.expiresAtMs) {
      throw new ReadConsistencyUnprovableError(selection.requested, "lag-exceeded", "the selection no longer proves its bound")
    }
    return this.#resolveBinding({ source: selection.source, scope, access: "read", consistency: selection.effective })
  }

  async #resolveBinding(request: DatasourceRoutingRequest): Promise<ScopedPersistenceProvider<ExecutionScope>> {
    const binding = this.#bindings.get(request.source)
    if (!binding) throw new ConfigurationError(`Datasource '${request.source}' is not registered with the persistence router. Fix: register it in the router datasources, or use a registered key.`)
    if (request.access === "write" && !binding.capabilities.writable) throw new ConfigurationError(`Datasource '${request.source}' is read-only and cannot take a write. Fix: write through a writable datasource, or mark this one writable if it is a primary.`)
    if (!binding.capabilities.readConsistency.includes(request.consistency)) throw new ConfigurationError(`Datasource '${request.source}' does not prove ${request.consistency} consistency, so the read is refused rather than weakened. Fix: read from a datasource that proves it, or declare a class this one proves.`)
    const provider = await binding.resolve(Object.freeze({ ...request }))
    // Compare full scope identity (kind AND tenant/system key), not just kind:
    // a binding must never hand tenant-b's provider to a tenant-a request.
    if (scopeIdOrUndefined(provider?.scope) === undefined || scopeIdOrUndefined(provider.scope) !== scopeIdOrUndefined(request.scope)) {
      throw new ConfigurationError(`Datasource '${request.source}' returned a provider for a different execution scope than the request, so rows of another scope could be read. Fix: make the datasource resolver return a provider scoped to the requested scope.`)
    }
    return provider
  }
}
