import { CancelledError, ConfigurationError, FrameworkCoreError, TimeoutError, UnavailableError } from "@xonava/core/domain"
import type { SecretProvider, SecretReference, SecretValue } from "@xonava/core/secrets"
import { bounded } from "./http"
import { assertLive, assertReference, positiveInteger, type SecretResolveOptions } from "./request"
import { createSecretValue } from "./secretValue"

export interface CachingSecretProviderOptions {
  /** How long a value is reused before it is read again. The provider's own expiry shortens it. Default 300000. */
  readonly ttlMs?: number
  /** Most secrets held; the least recently used is dropped first. Default 100. */
  readonly maxEntries?: number
  /** Limit for one read from the wrapped provider. Default 10000. */
  readonly loadTimeoutMs?: number
  /**
   * Opt-in: for this long after `ttlMs`, answer with the last value when reading again fails because the store is
   * unavailable or too slow. Never after the value's own expiry, and never when the store refuses the request or no
   * longer has the secret. Default 0 (off).
   */
  readonly staleIfUnavailableMs?: number
  /** Told each time a stale value is served. A failure in it is ignored. */
  readonly onStale?: (event: { readonly reference: SecretReference; readonly staleForMs: number }) => void
  readonly now?: () => number
}

export interface CachingSecretProvider extends SecretProvider {
  /**
   * Reads from the wrapped provider now, for a rotation. Later `resolve` calls get the new value. A failure is
   * reported, never answered with the old value.
   */
  refresh(reference: SecretReference, options?: SecretResolveOptions): Promise<SecretValue>
  /** Forgets one secret, or all of them. */
  invalidate(reference?: SecretReference): void
}

interface Entry { readonly value: string | Uint8Array; readonly version: string | undefined; readonly expiresAt: number | undefined; readonly freshUntil: number }
interface Flight {
  readonly result: Promise<Entry>
  readonly controller: AbortController
  waiters: number
  /** Set by refresh and invalidate: the read may predate a rotation, so it is neither joined nor stored. */
  superseded: boolean
}

const wipe = (entry: Entry): void => { if (entry.value instanceof Uint8Array) entry.value.fill(0) }
/** Every caller gets its own copy, so disposing one changes neither the cache nor another caller's value. */
const copy = (entry: Entry): SecretValue => createSecretValue({
  value: entry.value,
  ...(entry.version !== undefined ? { version: entry.version } : {}),
  ...(entry.expiresAt !== undefined ? { expiresAt: new Date(entry.expiresAt) } : {}),
})

/**
 * A bounded, expiring cache in front of a secret provider, with one read in flight per secret. Failures are not cached.
 * Keys hold the reference only. `ttlMs` bounds how long a rotated or revoked value keeps being served.
 */
export function createCachingSecretProvider(provider: SecretProvider, options: CachingSecretProviderOptions = {}): CachingSecretProvider {
  if (!provider || typeof provider.resolve !== "function") throw new ConfigurationError("A caching secret provider needs a provider to wrap.")
  const ttlMs = positiveInteger(options.ttlMs, 300_000, "ttlMs")
  const maxEntries = positiveInteger(options.maxEntries, 100, "maxEntries")
  const loadTimeoutMs = positiveInteger(options.loadTimeoutMs, 10_000, "loadTimeoutMs")
  const staleMs = positiveInteger(options.staleIfUnavailableMs, 0, "staleIfUnavailableMs", 0)
  const now = options.now ?? Date.now
  const { onStale } = options
  const entries = new Map<string, Entry>()
  const flights = new Map<string, Flight>()

  const idOf = (reference: SecretReference): string => JSON.stringify([reference.provider, reference.key, reference.version ?? null])
  const live = (entry: Entry): boolean => entry.expiresAt === undefined || entry.expiresAt > now()
  const drop = (id: string): void => {
    const entry = entries.get(id)
    if (entry) { entries.delete(id); wipe(entry) }
  }
  const store = (id: string, entry: Entry): void => {
    drop(id)
    entries.set(id, { ...entry, value: typeof entry.value === "string" ? entry.value : new Uint8Array(entry.value) })
    while (entries.size > maxEntries) drop(entries.keys().next().value!)
  }

  async function read(reference: SecretReference, signal: AbortSignal): Promise<Entry> {
    const resolved = await provider.resolve(reference, { signal })
    try {
      const value = resolved.value
      const expiresAt = resolved.expiresAt?.getTime()
      if (expiresAt !== undefined && !(expiresAt > now())) throw new UnavailableError("The secret provider returned a value that has already expired")
      return {
        value: typeof value === "string" ? value : new Uint8Array(value),
        version: resolved.version,
        expiresAt,
        freshUntil: Math.min(now() + ttlMs, expiresAt ?? Number.POSITIVE_INFINITY),
      }
    } finally {
      resolved.dispose?.()
    }
  }

  function start(id: string, reference: SecretReference): Flight {
    const controller = new AbortController()
    // A provider outside this package may put a value or credential in its errors, so only framework errors pass.
    const guarded = bounded({ signal: controller.signal }, loadTimeoutMs, now, (signal) => read(reference, signal)).catch((error: unknown) => {
      throw error instanceof FrameworkCoreError ? error : new UnavailableError("The secret provider failed")
    })
    const flight: Flight = {
      controller,
      waiters: 0,
      superseded: false,
      result: guarded.then(
        (entry) => {
          if (!flight.superseded) store(id, entry)
          if (flights.get(id) === flight) flights.delete(id)
          return entry
        },
        (error: unknown) => {
          if (flights.get(id) === flight) flights.delete(id)
          // The store says the secret is gone or refused: an older value must not outlive that answer.
          if (!flight.superseded && !isOutage(error)) drop(id)
          throw error
        },
      ),
    }
    // A caller whose deadline passes before it starts to wait leaves nobody listening when the read is cancelled. Every
    // caller that does wait still gets the rejection.
    flight.result.catch(() => undefined)
    flights.set(id, flight)
    return flight
  }

  /** Waits within the caller's own limits. The shared read is cancelled only when nobody waits for it any more. */
  async function join(id: string, flight: Flight, request: SecretResolveOptions): Promise<Entry> {
    flight.waiters++
    try {
      return await bounded(request, loadTimeoutMs, now, () => flight.result)
    } finally {
      if (--flight.waiters === 0) {
        flight.controller.abort()
        // Removed now, not when the cancellation settles, so a new caller does not join a cancelled read.
        if (flights.get(id) === flight) flights.delete(id)
      }
    }
  }

  async function load(id: string, reference: SecretReference, request: SecretResolveOptions): Promise<Entry> {
    for (;;) {
      const current = flights.get(id)
      if (current === undefined) return join(id, start(id, reference), request)
      if (!current.superseded) return join(id, current, request)
      // A superseded read may hold the old value. Wait it out, so there is still one read at a time, then read again.
      await bounded(request, loadTimeoutMs, now, () => current.result.then(() => undefined, () => undefined))
    }
  }

  const supersede = (id: string): void => {
    const flight = flights.get(id)
    if (flight) flight.superseded = true
  }

  return Object.freeze({
    async resolve(reference: SecretReference, request: SecretResolveOptions = {}): Promise<SecretValue> {
      assertReference(reference)
      assertLive(request, now())
      const id = idOf(reference)
      const hit = entries.get(id)
      if (hit && live(hit) && hit.freshUntil > now()) {
        entries.delete(id)
        entries.set(id, hit)
        return copy(hit)
      }
      // Copied before the read, which may drop or wipe the entry it came from.
      const fallback = hit && staleMs > 0 ? { ...hit, value: typeof hit.value === "string" ? hit.value : new Uint8Array(hit.value) } : undefined
      if (hit && (!live(hit) || now() >= hit.freshUntil + staleMs)) drop(id)
      try {
        return copy(await load(id, reference, request))
      } catch (error) {
        // Only while the entry is still held: an invalidate or eviction during the read ends the fallback.
        if (!fallback || !entries.has(id) || !isOutage(error) || request.signal?.aborted || (request.deadline !== undefined && request.deadline <= now()) || !live(fallback) || now() >= fallback.freshUntil + staleMs) throw error
        try { onStale?.({ reference, staleForMs: now() - fallback.freshUntil }) } catch { /* An observer cannot change the answer. */ }
        return copy(fallback)
      } finally {
        if (fallback) wipe(fallback)
      }
    },
    async refresh(reference: SecretReference, request: SecretResolveOptions = {}): Promise<SecretValue> {
      assertReference(reference)
      assertLive(request, now())
      const id = idOf(reference)
      supersede(id)
      return copy(await load(id, reference, request))
    },
    invalidate(reference?: SecretReference): void {
      if (reference !== undefined) assertReference(reference)
      const ids = reference === undefined ? [...new Set([...entries.keys(), ...flights.keys()])] : [idOf(reference)]
      for (const id of ids) { supersede(id); drop(id) }
    },
  })
}

/** A failure that says nothing about the secret itself. */
function isOutage(error: unknown): boolean {
  return error instanceof UnavailableError || error instanceof TimeoutError || error instanceof CancelledError
}
