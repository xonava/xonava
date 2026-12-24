import type { AllowedGap } from "./explore"

const CACHE_READ = "workstream 2 of docs/plans/0.13-a-stronger-base.md: a stored answer that cannot be read is resolved again instead of failing the read"
const CACHE_HANG = "the cache service waits for its backend without a limit of its own; the backend's client must have a timeout"

/** Gaps that stay, each with its reason. A gap that no longer happens fails the test, so nothing here is out of date. */
export const ALLOWED_GAPS: readonly AllowedGap[] = []
void CACHE_READ
void CACHE_HANG
