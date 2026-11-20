/**
 * What each dialect cannot store faithfully through its driver, shared by the predicate pushdown scenarios' drivers. A value the
 * dialect cannot store is skipped by the scenario (with the recorded reason); these rules make the skip a declared fact, so a
 * value that is silently mis-stored, or a rule that went stale, fails the scenario.
 */
import type { PredicatePushdownDriver, PushdownColumn } from "./predicatePushdown.js"

type Rule = PredicatePushdownDriver["unstorable"][number]
const isNumber = (value: unknown): value is number => typeof value === "number"

/** NaN, +Infinity and -Infinity. */
export const nonFinite = (value: unknown): boolean => isNumber(value) && !Number.isFinite(value)
/** +Infinity and -Infinity only. */
export const infinite = (value: unknown): boolean => isNumber(value) && !Number.isNaN(value) && !Number.isFinite(value)
export const outsideInt32 = (value: unknown): boolean => isNumber(value) && (value > 2147483647 || value < -2147483648)
export const outsideInt64 = (value: unknown): boolean => typeof value === "bigint" && (value > 9223372036854775807n || value < -9223372036854775808n)
/** Past what a JavaScript number holds exactly: a driver that returns integers as numbers cannot round-trip it. */
export const beyondSafeInteger = (value: unknown): boolean => typeof value === "bigint" && (value > BigInt(Number.MAX_SAFE_INTEGER) || value < -BigInt(Number.MAX_SAFE_INTEGER))
/** DECIMAL(24, 4): twenty integer digits and four decimals; anything else is rounded or rejected. */
export const outsideDecimal24x4 = (value: unknown): boolean => isNumber(value) && Number.isFinite(value) && (Math.abs(value) >= 1e20 || Number(value.toFixed(4)) !== value)
export const hasNul = (value: unknown): boolean => typeof value === "string" && value.includes("\u0000")
export const rule = (column: PushdownColumn, why: string, when: (value: unknown) => boolean): Rule => ({ column, why, when })

/** Predicate-semantics vectors whose record value is not a scalar (an object or an array): no column kind stores them, on any dialect. */
export const NOT_SCALAR_VECTORS = ["object-gt-is-unknown", "array-eq-is-unknown", "in-array-field-is-unknown"] as const
/** Beyond 64 bits: no integer column stores it. */
export const BEYOND_INT64_VECTORS = ["bigint-huge-gt-safe-number"] as const
/** Records holding NaN or an infinity, on a dialect whose floating point columns cannot store them. */
export const NON_FINITE_VECTORS = [
  "nan-lte-is-unknown", "nan-gte-is-unknown", "nan-between-is-unknown", "nan-neq-is-unknown", "between-nan-with-nan-bound-is-unknown", "not-nan-lte-is-unknown", "nan-row-gt-is-unknown", "nan-row-lt-is-unknown",
  "nan-row-eq-nan-literal-is-unknown", "not-nan-row-gt-is-unknown", "nan-row-in-is-unknown", "infinity-gt-finite", "negative-infinity-lt-finite", "infinity-eq-infinity", "infinity-gt-negative-infinity", "infinity-gt-nan-literal-is-unknown",
] as const
/** Records holding an integer beyond 2^53, on a dialect whose driver returns integers as JavaScript numbers. */
export const BEYOND_2_53_VECTORS = [
  "bigint-eq-bigint-beyond-2-53", "bigint-adjacent-beyond-2-53-differ", "bigint-gt-adjacent-beyond-2-53", "bigint-vs-unsafe-number-is-unknown", "bigint-vs-unsafe-number-eq-is-unknown", "not-bigint-vs-unsafe-number-is-unknown",
] as const
