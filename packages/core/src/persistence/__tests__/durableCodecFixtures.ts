import type { DurableCodec, DurableCodecRegistry } from "../../serialization/durableCodec"
import type { DurableCodecEntity } from "../durableFields"

/** A non-negative amount of cents: a bigint, stored as 20 zero-padded digits so the stored text sorts like the number. */
export const centsCodec: DurableCodec<bigint, string> = {
  key: "cents",
  encode(value) {
    if (typeof value !== "bigint" || value < 0n || value >= 10n ** 20n) throw new RangeError("not a cents amount")
    return value.toString().padStart(20, "0")
  },
  decode(value) {
    if (typeof value !== "string" || !/^\d{20}$/.test(value)) throw new RangeError("not stored cents")
    return BigInt(value)
  },
  preserves: { equality: true, order: true },
  encodedSchema: { type: "string", pattern: "^\\d{20}$" },
}

/** An instant as an ISO string: equality and order are preserved by the fixed-width UTC form. */
export const instantCodec: DurableCodec<Date, string> = {
  key: "instant",
  encode: (value) => {
    if (!(value instanceof Date) || Number.isNaN(value.getTime())) throw new RangeError("not an instant")
    return value.toISOString()
  },
  decode: (value) => {
    const date = new Date(String(value))
    if (typeof value !== "string" || Number.isNaN(date.getTime()) || date.toISOString() !== value) throw new RangeError("not a stored instant")
    return date
  },
  preserves: { equality: true, order: true },
  encodedSchema: { type: "string", format: "date-time" },
}

/** A set of tags stored as one comma-joined text: nothing about the text says anything about the set, so nothing is preserved. */
export const tagsCodec: DurableCodec<readonly string[], string> = {
  key: "tags",
  encode: (value) => [...value].sort().join(","),
  decode: (value) => (value === "" ? [] : String(value).split(",")),
  encodedSchema: { type: "string" },
}

/** Keeps equality only: two currencies compare, but amounts of different currencies do not order. */
export const moneyCodec: DurableCodec<{ readonly amount: number; readonly currency: string }, string> = {
  key: "money",
  encode: (value) => `${value.currency}:${String(value.amount)}`,
  decode: (value) => {
    const [currency, amount] = String(value).split(":")
    return { amount: Number(amount), currency: currency! }
  },
  preserves: { equality: true },
  encodedSchema: { type: "string", pattern: "^[A-Z]{3}:\\d+$" },
}

/** Drops the fraction: a value does not survive encode then decode. */
export const lossyCodec: DurableCodec<number, number> = { key: "lossy", encode: (value) => Math.trunc(value), decode: (value) => value }
export const throwingEncodeCodec: DurableCodec<number, string> = { key: "throwEncode", encode: () => { throw new Error("boom: secret-detail") }, decode: (value) => Number(value) }
export const throwingDecodeCodec: DurableCodec<number, string> = { key: "throwDecode", encode: (value) => String(value), decode: () => { throw new Error("boom: secret-detail") } }

export const codecRegistry: DurableCodecRegistry = {
  cents: centsCodec as DurableCodec,
  instant: instantCodec as DurableCodec,
  tags: tagsCodec as DurableCodec,
  money: moneyCodec as DurableCodec,
  lossy: lossyCodec as DurableCodec,
  throwEncode: throwingEncodeCodec as DurableCodec,
  throwDecode: throwingDecodeCodec as DurableCodec,
}

export type LedgerRow = { id: string; tenantId: string; version: number; label: string; price: bigint | null; paidAt: Date; tags: readonly string[]; cost: { amount: number; currency: string } }

export function ledgerEntity(overrides: Partial<DurableCodecEntity> = {}): DurableCodecEntity & { fields: Record<string, { type: string; durableCodec?: string; nullable?: boolean }> } {
  return {
    name: "ledger",
    primaryKey: "id",
    tenantField: "tenantId",
    versionField: "version",
    fields: {
      id: { type: "string" },
      tenantId: { type: "string" },
      version: { type: "number" },
      label: { type: "string" },
      price: { type: "custom", durableCodec: "cents", nullable: true },
      paidAt: { type: "custom", durableCodec: "instant" },
      tags: { type: "custom", durableCodec: "tags" },
      cost: { type: "custom", durableCodec: "money" },
    },
    durableCodecs: codecRegistry,
    ...overrides,
  }
}
