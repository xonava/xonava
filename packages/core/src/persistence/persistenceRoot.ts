import type { PersistenceProvider } from "./provider"

/**
 * An opaque identity shared by an adapter's provider and every attenuated view the framework derives from it. It is not the
 * provider and cannot be turned back into one: it only lets an adapter find the session it registered for the provider it
 * built when a store is handed one of those views.
 */
export interface PersistenceRootKey {
  readonly persistenceRootKey: unique symbol
}

// Module-private: callers can neither enumerate these maps nor add an object to them. Only core attenuation code reaches
// `registerDerivedPersistenceProvider`, by importing this module directly; it is deliberately absent from the barrel.
const keys = new WeakMap<object, PersistenceRootKey>()
const derivedProviders = new WeakSet<object>()

function keyOf(provider: object): PersistenceRootKey {
  let key = keys.get(provider)
  if (key === undefined) {
    key = Object.freeze({}) as PersistenceRootKey
    keys.set(provider, key)
  }
  return key
}

/**
 * Framework-internal. Records that `derived` is an attenuated view of `source` (tenant-scoped, plan-constrained or
 * deadline-guarded), so both resolve to the same root key. A view is derived once: it never moves to another root.
 */
export function registerDerivedPersistenceProvider(derived: object, source: object): void {
  if (keys.has(derived)) return
  keys.set(derived, keyOf(source))
  derivedProviders.add(derived)
}

/**
 * The root identity of `provider`: the same `key` for an adapter provider and for each attenuated view of it, and `derived`
 * telling which of the two this is. The key grants nothing by itself: it names no provider and exposes no session, so an
 * adapter keeps its own `key -> session` map and decides, per accessor, whether a view may use the root's session.
 */
export function persistenceRoot(provider: PersistenceProvider): { readonly key: PersistenceRootKey; readonly derived: boolean } {
  return Object.freeze({ key: keyOf(provider), derived: derivedProviders.has(provider) })
}
