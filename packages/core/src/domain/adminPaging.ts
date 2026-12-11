import { ConfigurationError } from "./errors"

/** Page size of an operator listing when the caller names none. */
export const DEFAULT_ADMIN_PAGE_LIMIT = 50
/** Largest page an operator listing returns. */
export const MAX_ADMIN_PAGE_LIMIT = 200
/** Longest opaque cursor a listing accepts. */
export const MAX_ADMIN_CURSOR_LENGTH = 512

/** A resolved page request: a validated limit and an optional opaque cursor. */
export interface AdminPageRequest {
  readonly limit: number
  readonly cursor?: string
}

/**
 * Validates the limit and cursor of an operator listing. The limit is an integer from 1 to `MAX_ADMIN_PAGE_LIMIT`
 * (default `DEFAULT_ADMIN_PAGE_LIMIT`); the cursor is the opaque `nextCursor` of an earlier page, a non-empty string without
 * control characters. Anything else is a `ConfigurationError`, never clamped.
 */
export function validateAdminPage(args: { readonly limit?: number | undefined; readonly cursor?: string | undefined }): AdminPageRequest {
  const limit = args.limit ?? DEFAULT_ADMIN_PAGE_LIMIT
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_ADMIN_PAGE_LIMIT) throw new ConfigurationError(`List limit must be an integer from 1 to ${MAX_ADMIN_PAGE_LIMIT}`)
  if (args.cursor === undefined) return Object.freeze({ limit })
  // eslint-disable-next-line no-control-regex
  if (typeof args.cursor !== "string" || args.cursor.length === 0 || args.cursor.length > MAX_ADMIN_CURSOR_LENGTH || /[\u0000-\u001f\u007f]/.test(args.cursor)) throw new ConfigurationError("List cursor must be a non-empty string without control characters, as returned by a previous page")
  return Object.freeze({ limit, cursor: args.cursor })
}

/**
 * Splits `limit + 1` fetched rows into a page and its cursor: stores fetch one row more than the limit, and the extra row only
 * proves another page exists (the cursor is the last returned row's key).
 */
export function pageFromRows<T>(rows: readonly T[], limit: number, keyOf: (row: T) => string): { readonly items: T[]; readonly nextCursor: string | null } {
  if (rows.length <= limit) return { items: [...rows], nextCursor: null }
  const items = rows.slice(0, limit)
  return { items, nextCursor: keyOf(items[items.length - 1]!) }
}
