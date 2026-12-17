import { guardIo } from "../operation/ioGuard"
import { SEQUENCE_STORE_IO } from "../operation/ioPorts"
import { ConfigurationError } from "../domain"
import type { SequenceAllocation, SequenceAllocationRequest, SequenceDefinition, SequenceResetPeriod, SequenceStore } from "./types"

const KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const PREFIX = /^[A-Za-z0-9._/: -]{0,64}$/
const periods: readonly SequenceResetPeriod[] = ["never", "year", "month", "day"]

const SEPARATOR = /^[A-Za-z0-9._/: -]{0,4}$/

type ValidatedSequenceDefinition = Readonly<Required<Pick<SequenceDefinition, "name" | "padding" | "reset" | "timeZone" | "periodFormat" | "periodSeparator">> & Pick<SequenceDefinition, "prefix">>

const formatters = new Map<string, Intl.DateTimeFormat>()
const MAX_CACHED_TIME_ZONES = 64

function zonedFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone)
  if (!formatter) {
    try {
      // The era is requested so a year before 1 CE (which Intl reports as an era year, e.g. 44 BC -> "44") is never aliased onto the CE year.
      formatter = new Intl.DateTimeFormat("en-US", { timeZone, era: "short", year: "numeric", month: "2-digit", day: "2-digit", hourCycle: "h23" })
    } catch {
      throw new ConfigurationError("Sequence time zone is invalid: it must be an IANA time zone name of at most 64 characters. Fix: use a name such as UTC or Europe/Berlin.")
    }
    // Bounded cache: time zones come from definitions, but never trust that blindly.
    if (formatters.size >= MAX_CACHED_TIME_ZONES) formatters.delete(formatters.keys().next().value!)
    formatters.set(timeZone, formatter)
  }
  return formatter
}

export function validateSequenceDefinition(value: SequenceDefinition): ValidatedSequenceDefinition {
  if (!value || typeof value.name !== "string" || !KEY.test(value.name)) throw new ConfigurationError("Sequence name is invalid: it must be 1 to 128 characters that start with a letter or digit and use only letters, digits and . _ : -. Fix: rename the sequence to match.")
  const padding = value.padding ?? 0, reset = value.reset ?? "never"
  if (!Number.isSafeInteger(padding) || padding < 0 || padding > 32) throw new ConfigurationError("Sequence padding must be an integer from 0 to 32")
  if (!periods.includes(reset)) throw new ConfigurationError("Sequence reset period is invalid: it must be never, year, month or day. Fix: set reset to one of those.")
  // RegExp#test coerces its argument, so a non-string (an array, null, a number) must be rejected before matching.
  if (value.prefix !== undefined && (typeof value.prefix !== "string" || !PREFIX.test(value.prefix))) throw new ConfigurationError("Sequence prefix is invalid: it must be a string of at most 64 letters, digits and . _ / : space or -. Fix: shorten the prefix or remove other characters.")
  const timeZone = value.timeZone ?? "UTC"
  if (typeof timeZone !== "string" || timeZone.length > 64) throw new ConfigurationError("Sequence time zone is invalid: it must be an IANA time zone name of at most 64 characters. Fix: use a name such as UTC or Europe/Berlin.")
  zonedFormatter(timeZone)
  // A resetting counter restarts at 1 each period, so its formatted values repeat unless they carry the period.
  // The format is never defaulted for such a counter: a silent default would either repeat identifiers or change
  // an existing series' format on upgrade. `"none"` is an explicit choice (the period is shown elsewhere).
  if (reset !== "never" && value.periodFormat === undefined)
    throw new ConfigurationError("A resetting sequence must declare periodFormat; use \"compact\" or \"iso\" to keep formatted values unique, or \"none\" if the period is carried elsewhere")
  const periodFormat = value.periodFormat ?? "none"
  if (!["none", "compact", "iso"].includes(periodFormat)) throw new ConfigurationError("Sequence period format is invalid: it must be none, compact or iso. Fix: set periodFormat to one of those.")
  if (periodFormat !== "none" && reset === "never") throw new ConfigurationError("A sequence without a reset period has no period to embed, so periodFormat must stay none. Fix: set a reset period (year, month or day), or set periodFormat to none.")
  const periodSeparator = value.periodSeparator ?? "-"
  if (typeof periodSeparator !== "string" || !SEPARATOR.test(periodSeparator)) throw new ConfigurationError("Sequence period separator is invalid: it must be at most 4 letters, digits and . _ / : space or -. Fix: shorten the separator or remove other characters.")
  return Object.freeze({ name: value.name, padding, reset, timeZone, periodFormat, periodSeparator, ...(value.prefix === undefined ? {} : { prefix: value.prefix }) })
}

/** The reset period containing `at`, evaluated in `timeZone` (default UTC). */
export function sequencePeriod(reset: SequenceResetPeriod, at: Date, timeZone = "UTC"): string {
  if (!(at instanceof Date) || Number.isNaN(at.getTime())) throw new ConfigurationError("Sequence allocation time is invalid: it must be a valid Date within the years 1 to 9999. Fix: pass a valid Date, or omit it to use the clock.")
  if (reset === "never") return "all"
  const parts = Object.fromEntries(zonedFormatter(timeZone).formatToParts(at).filter((part) => part.type !== "literal").map((part) => [part.type, part.value]))
  // Years 1..9999 only: a fifth year digit makes compact tokens ambiguous (2026+"305" = 20263+"05" with an empty separator).
  if (parts.era !== "AD" || Number(parts.year) > 9999) throw new ConfigurationError("Sequence allocation time is invalid: it must be a valid Date within the years 1 to 9999. Fix: pass a valid Date, or omit it to use the clock.")
  const year = String(parts.year).padStart(4, "0")
  if (reset === "year") return year
  if (reset === "month") return `${year}-${parts.month}`
  return `${year}-${parts.month}-${parts.day}`
}

export async function allocateSequence(store: SequenceStore, request: SequenceAllocationRequest, now: () => Date = () => new Date()): Promise<SequenceAllocation> {
  if (!request || typeof request.scopeId !== "string" || !request.scopeId || request.scopeId.length > 1024 || /[\0\r\n]/.test(request.scopeId)) throw new ConfigurationError("Sequence scope is invalid: scopeId must be a non-empty string of at most 1024 characters without NUL or line breaks. Fix: pass a scopeId in that form.")
  const definition = validateSequenceDefinition(request.definition)
  const period = sequencePeriod(definition.reset, request.at ?? now(), definition.timeZone)
  const value = await guardIo(store, SEQUENCE_STORE_IO, { clock: { now }, ...(request.io !== undefined ? { io: request.io } : {}) }).next(request.scopeId, definition.name, period)
  if (!Number.isSafeInteger(value) || value < 1) throw new ConfigurationError("Sequence store returned an invalid value: an allocation must be an integer of at least 1. Fix: make the store return the next positive safe integer for the scope, name and period.")
  const periodToken = definition.periodFormat === "none" ? "" : `${definition.periodFormat === "compact" ? period.replaceAll("-", "") : period}${definition.periodSeparator}`
  const formatted = `${definition.prefix ?? ""}${periodToken}${String(value).padStart(definition.padding, "0")}`
  return Object.freeze({ scopeId: request.scopeId, name: definition.name, period, value, formatted })
}
