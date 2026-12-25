import { ConfigurationError, ValidationError } from "../domain/errors"
import { toValidationSchema } from "../domain/schemaValidation"
import { upcastEventPayload, type EventUpcaster } from "../events/eventVersion"
import { cloneAndFreezeDefinition } from "../kernel/definitionIntegrity"
import type { ValidationSchema, ValidationSchemaInput } from "../kernel/validation"
import { canonicalJsonString } from "../serialization/canonicalJson"

/** The channel the framework keeps itself: the recipient's own list. Every other channel is a port of the application. */
export const INBOX_CHANNEL = "inbox"
/** Largest stored payload, as UTF-8 JSON. A notification names what happened; the application reads the rest when it shows it. */
export const MAX_NOTIFICATION_PAYLOAD_BYTES = 8 * 1024
/** Channels one type may use, the inbox included. */
export const MAX_NOTIFICATION_CHANNELS = 8
const MAX_RETENTION_DAYS = 3650

const TYPE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/
const CHANNEL = /^[a-z][a-z0-9-]{0,49}$/

export interface NotificationDefinitionInput<TPayload = unknown> {
  /** Stable name, at most 100 characters of `A-Z a-z 0-9 . _ : -`. */
  readonly type: string
  /** Version of the payload, from 1. Raise it with an upcaster when the payload changes shape. */
  readonly version: number
  readonly payload: ValidationSchemaInput<TPayload>
  /** The channels of this type and whether each is on for a recipient who chose nothing. `inbox` is the framework's own. */
  readonly channels: Readonly<Record<string, "on" | "off">>
  /** A recipient cannot switch any channel of this type off. Every channel must then be `"on"`. */
  readonly mandatory?: boolean
  /** How long a notification of this type is kept. Default: the service's `retentionDays`. */
  readonly retention?: { readonly days: number }
  /** One step for every version before this one, so that a stored payload can always be read. */
  readonly upcasters?: readonly EventUpcaster[]
}

export interface NotificationDefinition<TPayload = unknown> {
  readonly type: string
  readonly version: number
  readonly payload: ValidationSchema<TPayload>
  readonly channels: Readonly<Record<string, "on" | "off">>
  readonly mandatory: boolean
  readonly retention?: { readonly days: number }
  readonly upcasters: readonly EventUpcaster[]
}

const issued = new WeakSet<object>()

/** True only for a value `defineNotification` returned: a copy, a cast or a JSON round trip was not validated. */
export const isNotificationDefinition = (value: unknown): value is NotificationDefinition => issued.has(value as object)

const refuse = (type: string, message: string, fix: string): never => { throw new ConfigurationError(`The definition of notification ${type} is refused: it ${message} Fix: in its definition, ${fix}.`) }

/** Whole days within the limit, for a definition or the service default. */
export function assertRetentionDays(days: unknown, owner: string): number {
  if (typeof days !== "number" || !Number.isSafeInteger(days) || days < 1 || days > MAX_RETENTION_DAYS) throw new ConfigurationError(`${owner} needs a retention of 1 to ${MAX_RETENTION_DAYS} whole days.`)
  return days
}

/** Declares a notification type. The result is validated, copied and frozen. */
export function defineNotification<TPayload>(input: NotificationDefinitionInput<TPayload>): NotificationDefinition<TPayload> {
  const { type, version, channels, mandatory = false, retention, upcasters = [] } = input
  if (typeof type !== "string" || !TYPE.test(type)) throw new ConfigurationError("A notification type must be 1 to 100 characters of A-Z, a-z, 0-9, '.', '_', ':' and '-', starting with a letter or a digit.")
  if (!Number.isSafeInteger(version) || version < 1) refuse(type, "needs a version that is a positive whole number.", "start at 1 and raise it by 1 with each change of the payload")
  const names = Object.keys(channels ?? {})
  if (names.length === 0 || names.length > MAX_NOTIFICATION_CHANNELS) refuse(type, `needs 1 to ${MAX_NOTIFICATION_CHANNELS} channels.`, "declare the channels it uses, such as inbox")
  for (const name of names) {
    if (!CHANNEL.test(name)) refuse(type, "has a channel name that is not 1 to 50 characters of a-z, 0-9 and '-', starting with a letter.", "rename the channel")
    if (channels[name] !== "on" && channels[name] !== "off") refuse(type, `must set channel ${name} to "on" or "off".`, "write its default for people who made no choice")
  }
  if (typeof mandatory !== "boolean") refuse(type, "needs mandatory to be true or false.", "pass a boolean or leave it out")
  if (mandatory && names.some((name) => channels[name] === "off")) refuse(type, 'is mandatory and has a channel that is off by default, so nobody could switch it on.', 'set every channel of a mandatory type to "on"')
  if (retention !== undefined) assertRetentionDays(retention.days, `Notification ${type}`)
  if (upcasters.length !== version - 1 || upcasters.some((step) => typeof step.upcast !== "function" || step.to !== step.from + 1) || new Set(upcasters.map((step) => step.from)).size !== upcasters.length || upcasters.some((step) => !Number.isSafeInteger(step.from) || step.from < 1 || step.from >= version)) {
    refuse(type, `version ${version} needs exactly one upcaster for each step from version 1, so that a stored payload can always be read.`, "add the missing upcasters and remove the others")
  }
  const payload = toValidationSchema(input.payload)
  if (typeof payload?.parseAsync !== "function") refuse(type, "needs a payload schema with parse and parseAsync, or a Standard Schema.", "pass the schema itself, for example a zod object")
  const definition = cloneAndFreezeDefinition({
    type, version, channels: { ...channels }, mandatory, payload,
    ...(retention === undefined ? {} : { retention: { days: retention.days } }), upcasters: upcasters.map(({ from, to, upcast }) => ({ from, to, upcast })),
  }) as NotificationDefinition<TPayload>
  issued.add(definition)
  return definition
}

/** Validates a new payload and returns its stored JSON text. */
export async function encodeNotificationPayload(definition: NotificationDefinition, payload: unknown): Promise<string> {
  const value: unknown = await definition.payload.parseAsync(payload)
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ValidationError(`The payload of notification ${definition.type} must be an object.`)
  let json: string
  try {
    json = canonicalJsonString(value)
  } catch {
    throw new ValidationError(`The payload of notification ${definition.type} must hold JSON values only. Fix: send a date as text and leave undefined values out.`)
  }
  if (new TextEncoder().encode(json).byteLength > MAX_NOTIFICATION_PAYLOAD_BYTES) throw new ValidationError(`The payload of notification ${definition.type} exceeds ${MAX_NOTIFICATION_PAYLOAD_BYTES} bytes. Fix: store ids and read the rest when it is shown.`)
  return json
}

/** A stored payload at the definition's current version. Throws when a step or the schema refuses it, or a newer deployment wrote it. */
export async function decodeNotificationPayload(definition: NotificationDefinition, version: number, json: string): Promise<unknown> {
  const stored: unknown = JSON.parse(json)
  if (version === definition.version) return stored
  return definition.payload.parseAsync(upcastEventPayload(stored, version, definition.version, definition.upcasters))
}
