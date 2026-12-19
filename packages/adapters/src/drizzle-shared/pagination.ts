import type { OffsetPaginationPlan } from "@xonava/core/query"
import { ValidationError } from "@xonava/core/domain"

export const DEFAULT_PAGE_SIZE = 20
export const DEFAULT_MAX_PAGE_SIZE = 100

function validatePaginationValue(name: "page" | "pageSize", value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new ValidationError(`${name} must be a finite positive integer`)
  }
  return value
}

export function resolvePagination(
  pagination: OffsetPaginationPlan | undefined,
  maxPageSize: number,
  maxOffset?: number,
): { page: number; pageSize: number; offset: number } {
  const page = validatePaginationValue("page", pagination?.page ?? 1)
  const requestedPageSize = validatePaginationValue("pageSize", pagination?.pageSize ?? DEFAULT_PAGE_SIZE)
  const pageSize = Math.min(requestedPageSize, maxPageSize)
  const pageIndex = page - 1
  if (pageIndex > Math.floor(Number.MAX_SAFE_INTEGER / pageSize)) {
    throw new ValidationError("pagination offset exceeds the maximum safe integer")
  }
  const offset = pageIndex * pageSize
  if (maxOffset !== undefined && offset > maxOffset) {
    throw new ValidationError(`pagination offset exceeds the configured maximum of ${maxOffset}`)
  }
  return { page, pageSize, offset }
}

/** How many rows an offset page reads: one more than the page when it also learns whether a next page exists. */
export function offsetFetchLimit(pageSize: number, probeNextPage: boolean): number {
  return probeNextPage ? pageSize + 1 : pageSize
}

/**
 * The rows an offset page returns and, when it probed, its paging state. The probe row is never returned: a page
 * has a next page exactly when it read more than `pageSize` rows.
 */
export function offsetWindow<T>(rows: readonly T[], page: number, pageSize: number, probeNextPage: boolean): {
  rows: T[]
  pageInfo?: { kind: "offset"; page: number; pageSize: number; hasNextPage: boolean; hasPreviousPage: boolean }
} {
  if (!probeNextPage) return { rows: [...rows] }
  return {
    rows: rows.slice(0, pageSize),
    pageInfo: { kind: "offset", page, pageSize, hasNextPage: rows.length > pageSize, hasPreviousPage: page > 1 },
  }
}
