import { describe, expect, it } from "vitest"
import { z } from "zod"
import { ConfigurationError, ValidationError } from "../../domain/errors"
import { decodeNotificationPayload, defineNotification, encodeNotificationPayload, isNotificationDefinition, MAX_NOTIFICATION_PAYLOAD_BYTES, type NotificationDefinitionInput } from "../definition"

const payload = z.object({ orderId: z.string() })
const base = { type: "order.shipped", version: 1, payload, channels: { inbox: "on", email: "off" } } as const satisfies NotificationDefinitionInput
const define = (patch: Record<string, unknown> = {}) => defineNotification({ ...base, ...patch } as never)
const step = (from: number, to = from + 1) => ({ from, to, upcast: (value: unknown) => ({ ...(value as object), [`v${to}`]: true }) })

describe("defineNotification", () => {
  it("returns a frozen copy with the defaults", () => {
    const channels: Record<string, "on" | "off"> = { inbox: "on" }
    const definition = defineNotification({ ...base, channels })
    channels.sms = "on"
    expect(definition).toMatchObject({ type: "order.shipped", version: 1, channels: { inbox: "on" }, mandatory: false, upcasters: [] })
    expect(definition).not.toHaveProperty("retention")
    expect(Object.keys(definition.channels)).toEqual(["inbox"])
    expect(Object.isFrozen(definition)).toBe(true)
    expect(Object.isFrozen(definition.channels)).toBe(true)
    expect(define({ retention: { days: 7 } })).toMatchObject({ retention: { days: 7 } })
  })

  it("recognizes only what it returned", () => {
    const definition = define()
    expect(isNotificationDefinition(definition)).toBe(true)
    expect(isNotificationDefinition({ ...definition })).toBe(false)
    expect(isNotificationDefinition(JSON.parse(JSON.stringify(definition)))).toBe(false)
    expect(isNotificationDefinition(base)).toBe(false)
  })

  it.each([
    ["an empty type", { type: "" }, /must be 1 to 100 characters/],
    ["a type that is no text", { type: 5 }, /must be 1 to 100 characters/],
    ["a type with a space", { type: "a b" }, /must be 1 to 100 characters/],
    ["a type that starts with a dot", { type: ".a" }, /must be 1 to 100 characters/],
    ["a type of 101 characters", { type: "a".repeat(101) }, /must be 1 to 100 characters/],
    ["version 0", { version: 0 }, /order\.shipped is refused: it needs a version/],
    ["version 1.5", { version: 1.5 }, /order\.shipped is refused: it needs a version/],
    ["no channels", { channels: {} }, /needs 1 to 8 channels/],
    ["channels left out", { channels: undefined }, /needs 1 to 8 channels/],
    ["nine channels", { channels: Object.fromEntries([..."abcdefghi"].map((name) => [name, "on"])) }, /needs 1 to 8 channels/],
    ["a channel in capitals", { channels: { Email: "on" } }, /channel name/],
    ["a channel of 51 characters", { channels: { ["a".repeat(51)]: "on" } }, /channel name/],
    ["a channel that is true", { channels: { inbox: true } }, /must set channel inbox to "on" or "off"/],
    ["mandatory that is text", { mandatory: "yes" }, /needs mandatory to be true or false/],
    ["mandatory with a channel off", { mandatory: true }, /is mandatory and has a channel that is off/],
    ["retention of 0 days", { retention: { days: 0 } }, /order\.shipped needs a retention of 1 to 3650 whole days/],
    ["retention of 3651 days", { retention: { days: 3651 } }, /needs a retention/],
    ["retention of 1.5 days", { retention: { days: 1.5 } }, /needs a retention/],
    ["retention as text", { retention: { days: "7" } }, /needs a retention/],
    ["a missing upcaster", { version: 2 }, /version 2 needs exactly one upcaster/],
    ["an upcaster too many", { upcasters: [step(1)] }, /version 1 needs exactly one upcaster/],
    ["the same step twice", { version: 3, upcasters: [step(1), step(1)] }, /version 3 needs exactly one upcaster/],
    ["a step that skips", { version: 2, upcasters: [step(1, 3)] }, /version 2 needs exactly one upcaster/],
    ["a step outside the versions", { version: 2, upcasters: [step(2)] }, /version 2 needs exactly one upcaster/],
    ["a step from version 0", { version: 2, upcasters: [step(0)] }, /version 2 needs exactly one upcaster/],
    ["a step from version 0.5", { version: 2, upcasters: [step(0.5)] }, /version 2 needs exactly one upcaster/],
    ["a step without a function", { version: 2, upcasters: [{ from: 1, to: 2 }] }, /version 2 needs exactly one upcaster/],
    ["no payload schema", { payload: undefined }, /./],
    ["a payload schema that cannot parse", { payload: { parse: () => ({}) } }, /./],
  ])("refuses %s", (_name, patch, message) => {
    expect(() => define(patch)).toThrow(ConfigurationError)
    expect(() => define(patch)).toThrow(message)
  })

  it("accepts the limits themselves", () => {
    expect(define({ type: "a".repeat(100), channels: { ["a".repeat(50)]: "on" }, retention: { days: 3650 }, mandatory: true }).mandatory).toBe(true)
    expect(define({ channels: Object.fromEntries([..."abcdefgh"].map((name) => [name, "on"])), retention: { days: 1 } }).channels).toHaveProperty("h")
    expect(define({ version: 3, upcasters: [step(2), step(1)] }).upcasters).toHaveLength(2)
  })
})

describe("payloads", () => {
  it("stores the validated payload as canonical JSON", async () => {
    const definition = define({ payload: z.object({ b: z.number(), a: z.string() }) })
    expect(await encodeNotificationPayload(definition, { b: 1, a: "é", extra: true })).toBe('{"a":"é","b":1}')
    await expect(encodeNotificationPayload(definition, { b: "1" })).rejects.toThrow()
  })

  it.each([["an array", []], ["null", null], ["text", "x"]])("refuses %s", async (_name, value) => {
    await expect(encodeNotificationPayload(define({ payload: z.any() }), value)).rejects.toThrow(/must be an object/)
  })

  it("refuses values JSON cannot hold", async () => {
    await expect(encodeNotificationPayload(define({ payload: z.any() }), { at: 1n })).rejects.toThrow(/JSON values only/)
  })

  it("limits the bytes, not the characters", async () => {
    const definition = define({ payload: z.any() })
    const room = MAX_NOTIFICATION_PAYLOAD_BYTES - '{"a":""}'.length
    expect(await encodeNotificationPayload(definition, { a: "x".repeat(room) })).toHaveLength(MAX_NOTIFICATION_PAYLOAD_BYTES)
    await expect(encodeNotificationPayload(definition, { a: "x".repeat(room + 1) })).rejects.toThrow(ValidationError)
    await expect(encodeNotificationPayload(definition, { a: "é".repeat(room / 2 + 1) })).rejects.toThrow(/exceeds 8192 bytes/)
  })

  it("brings an old payload to the current version, and refuses a newer one", async () => {
    const definition = define({ version: 3, payload: z.object({ v2: z.boolean(), v3: z.boolean() }), upcasters: [step(1), step(2)] })
    expect(await decodeNotificationPayload(definition, 1, "{}")).toEqual({ v2: true, v3: true })
    expect(await decodeNotificationPayload(definition, 3, '{"kept":1}')).toEqual({ kept: 1 })
    await expect(decodeNotificationPayload(definition, 2, "{}")).rejects.toThrow()
    await expect(decodeNotificationPayload(definition, 4, "{}")).rejects.toThrow()
  })
})
