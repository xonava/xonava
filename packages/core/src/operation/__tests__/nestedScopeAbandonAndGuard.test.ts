import { describe, expect, it } from "vitest"
import { NESTED_ABANDON_GRACE_MS, guardPersistence, trackNestedInvocations } from "../nestedOperationScope"
import type { PersistenceProvider } from "../../persistence/provider"

function parentWith(expiresAt: Date) {
  return { signal: new AbortController().signal, deadline: { expiresAt }, services: { clock: { now: () => new Date() } }, effects: { onDispose: () => undefined } } as never
}

describe("nested scope abandon", () => {
  it("waits for a running child even when the parent's deadline has already passed", async () => {
    let childSettled = false
    const factory = () => () => new Promise<void>((resolve) => { setTimeout(() => { childSettled = true; resolve() }, 40) })
    const tracker = trackNestedInvocations(parentWith(new Date(Date.now() - 1_000)), factory as never, { joinTransaction: true, readOnly: false })
    void tracker.invoke!({ key: "child" } as never, undefined).catch(() => undefined)
    await tracker.abandon()
    expect(childSettled).toBe(true)
  })

  it("still gives up after the grace when a child never settles", async () => {
    const factory = () => () => new Promise<void>(() => undefined)
    const tracker = trackNestedInvocations(parentWith(new Date(Date.now() - 1_000)), factory as never, { joinTransaction: true, readOnly: false })
    void tracker.invoke!({ key: "child" } as never, undefined).catch(() => undefined)
    const started = Date.now()
    await tracker.abandon()
    const waited = Date.now() - started
    expect(waited).toBeGreaterThanOrEqual(NESTED_ABANDON_GRACE_MS - 20)
    expect(waited).toBeLessThan(NESTED_ABANDON_GRACE_MS + 1_000)
  })
})

describe("guardPersistence", () => {
  it("guards a method reached through its property descriptor, not only through a property read", () => {
    let open = true
    const assertOpen = () => { if (!open) throw new Error("scope closed") }
    const provider = { repository: (name: string) => ({ findMany: () => [name] }) } as unknown as PersistenceProvider
    const guarded = guardPersistence(provider, assertOpen)
    const viaDescriptor = Object.getOwnPropertyDescriptor(guarded, "repository")!.value as (name: string) => { findMany(): string[] }
    expect(viaDescriptor("orders").findMany()).toEqual(["orders"])
    const repository = viaDescriptor("orders")
    open = false
    expect(() => viaDescriptor("orders")).toThrow("scope closed")
    expect(() => repository.findMany()).toThrow("scope closed")
    expect(() => Object.getOwnPropertyDescriptor(guarded, "repository")).toThrow("scope closed")
    expect(Object.getOwnPropertyDescriptor(guarded, "missing")).toBeUndefined()
  })
})
