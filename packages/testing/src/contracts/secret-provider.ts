import { inspect } from "node:util"
import { describe, expect, it } from "vitest"
import { CancelledError, NotFoundError, TimeoutError, UnavailableError, ValidationError } from "@xonava/core/domain"
import { secretReference, type SecretProvider, type SecretReference } from "@xonava/core/secrets"

/**
 * One provider over a store you have filled. Use a marker as every stored value, never a real secret. Each optional
 * part adds its tests; leave it out only when your store cannot do that.
 */
export interface SecretProviderHarness {
  readonly provider: SecretProvider
  /** The `provider` part of the references this provider answers. Omit for a provider that answers any name. */
  readonly providerName?: string
  readonly text: { readonly key: string; readonly value: string }
  readonly binary?: { readonly key: string; readonly value: Uint8Array }
  /** A well-formed key the store does not hold. */
  readonly missingKey: string
  /** A key with an old and a current version, both still stored. */
  readonly versioned?: { readonly key: string; readonly old: { readonly version: string; readonly value: string }; readonly current: { readonly version: string; readonly value: string } }
  /** Writes a new current value for `text.key` in the store and returns it. */
  readonly rotate?: () => Promise<string> | string
  /** A provider whose store fails while repeating `marker` in everything it sends back. */
  readonly failing?: { readonly provider: SecretProvider; readonly key: string; readonly marker: string }
  /** Requests the store has received. */
  readonly storeRequests?: () => number
  readonly close?: () => Promise<void> | void
}

/** Every way a thrown value or result is commonly written somewhere. */
function rendered(subject: unknown): string {
  const seen: string[] = [String(subject), inspect(subject, { depth: 12, showHidden: true }), JSON.stringify(subject) ?? ""]
  for (let error = subject; error instanceof Error; error = error.cause) {
    seen.push(error.message, error.stack ?? "", inspect(error, { depth: 12, showHidden: true }), inspect((error as { details?: unknown }).details, { depth: 12 }))
  }
  return seen.join("\n")
}

const rejection = async (work: Promise<unknown>): Promise<unknown> => {
  try { await work } catch (error) { return error }
  throw new Error("Expected the secret request to be refused")
}

const bytes = (value: string | Uint8Array): number[] => {
  expect(value).toBeInstanceOf(Uint8Array)
  return Array.from(value as Uint8Array)
}

/** The behaviour of `SecretProvider` in docs/spec/secrets.md, for any implementation. */
export function runSecretProviderConformanceTests(label: string, create: () => Promise<SecretProviderHarness> | SecretProviderHarness): void {
  describe(`${label}: secret provider conformance`, () => {
    const using = (run: (harness: SecretProviderHarness, reference: (key: string, version?: string) => SecretReference) => Promise<void>) => async () => {
      const harness = await create()
      try {
        await run(harness, (key, version) => secretReference(harness.providerName ?? "any", key, version))
      } finally {
        await harness.close?.()
      }
    }

    it("resolves text", using(async (harness, reference) => {
      const secret = await harness.provider.resolve(reference(harness.text.key))
      expect(secret.value).toBe(harness.text.value)
      expect(secret.expiresAt === undefined || secret.expiresAt.getTime() > Date.now()).toBe(true)
    }))

    it("does not show the value when the result is serialized or inspected", using(async (harness, reference) => {
      const secret = await harness.provider.resolve(reference(harness.text.key))
      expect(rendered(secret)).not.toContain(harness.text.value)
      expect(rendered({ ...secret })).not.toContain(harness.text.value)
    }))

    it("disposes safely, more than once, without affecting later reads", using(async (harness, reference) => {
      const first = await harness.provider.resolve(reference(harness.text.key))
      first.dispose?.()
      first.dispose?.()
      expect((await harness.provider.resolve(reference(harness.text.key))).value).toBe(harness.text.value)
    }))

    it("resolves binary as bytes, a copy for each caller", using(async (harness, reference) => {
      if (!harness.binary) return
      const first = await harness.provider.resolve(reference(harness.binary.key))
      const second = await harness.provider.resolve(reference(harness.binary.key))
      expect(bytes(first.value)).toEqual(Array.from(harness.binary.value))
      first.dispose?.()
      expect(bytes(second.value)).toEqual(Array.from(harness.binary.value))
    }))

    it("reports a missing secret as not found", using(async (harness, reference) => {
      expect(await rejection(harness.provider.resolve(reference(harness.missingKey)))).toBeInstanceOf(NotFoundError)
    }))

    it("refuses a reference that carries a value or names another provider", using(async (harness, reference) => {
      const hostile = { ...reference(harness.text.key), value: "wf-embedded-marker" }
      const refused = await rejection(harness.provider.resolve(hostile as SecretReference))
      expect(refused).toBeInstanceOf(ValidationError)
      expect(rendered(refused)).not.toContain("wf-embedded-marker")
      for (const bad of [null, "text", { provider: "", key: "k" }]) expect(await rejection(harness.provider.resolve(bad as unknown as SecretReference))).toBeInstanceOf(ValidationError)
      if (harness.providerName !== undefined) expect(await rejection(harness.provider.resolve(secretReference(`${harness.providerName}-other`, harness.text.key)))).toBeInstanceOf(ValidationError)
    }))

    it("starts no work for a cancelled or expired request", using(async (harness, reference) => {
      const before = harness.storeRequests?.()
      const controller = new AbortController()
      controller.abort()
      expect(await rejection(harness.provider.resolve(reference(harness.text.key), { signal: controller.signal }))).toBeInstanceOf(CancelledError)
      expect(await rejection(harness.provider.resolve(reference(harness.text.key), { deadline: Date.now() - 1 }))).toBeInstanceOf(TimeoutError)
      expect(await rejection(harness.provider.resolve(reference(harness.text.key), { deadline: Number.NaN }))).toBeInstanceOf(ValidationError)
      expect(harness.storeRequests?.()).toBe(before)
    }))

    it("accepts a live signal and a later deadline", using(async (harness, reference) => {
      const secret = await harness.provider.resolve(reference(harness.text.key), { signal: new AbortController().signal, deadline: Date.now() + 30_000 })
      expect(secret.value).toBe(harness.text.value)
    }))

    it("reads a named version and reports the version it read", using(async (harness, reference) => {
      if (!harness.versioned) return
      const { key, old, current } = harness.versioned
      for (const [asked, expected] of [[undefined, current], [old.version, old], [current.version, current]] as const) {
        const secret = await harness.provider.resolve(reference(key, asked))
        expect(secret.value).toBe(expected.value)
        expect(secret.version).toBe(expected.version)
      }
    }))

    it("serves the new value after a rotation", using(async (harness, reference) => {
      if (!harness.rotate) return
      await harness.provider.resolve(reference(harness.text.key))
      const next = await harness.rotate()
      expect((await harness.provider.resolve(reference(harness.text.key))).value).toBe(next)
    }))

    it("reports a failing store as unavailable without repeating what it sent", using(async (harness) => {
      if (!harness.failing) return
      const { provider, key, marker } = harness.failing
      const refused = await rejection(provider.resolve(secretReference(harness.providerName ?? "any", key)))
      expect(refused).toBeInstanceOf(UnavailableError)
      expect(rendered(refused)).not.toContain(marker)
    }))
  })
}
