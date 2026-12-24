import type { AllowedGap } from "./explore"

/** Gaps in `packages/core/src/cache`. When it is done, these entries fail as out of date and are removed. */
const WORKSTREAM_2 = "workstream 2 of docs/plans/0.13-a-stronger-base.md: "
const READ_FAILS = `${WORKSTREAM_2}a stored answer that cannot be read fails the whole read, instead of being resolved again`
const HANGS = `${WORKSTREAM_2}the cache service waits for its backend without a limit`
const SHARED_HANG = `${WORKSTREAM_2}reads of one key share the first one, so all of them wait for as long as its cache call hangs`

const READS = ["list", "detail"] as const

/** Gaps that stay, each with its reason. A gap that no longer happens fails the test, so nothing here is out of date. */
export const ALLOWED_GAPS: readonly AllowedGap[] = [
  ...READS.flatMap((route) => [route, `${route} (cached)`]).flatMap((flow): AllowedGap[] => [
    { flow, call: "cache.get", modes: ["fail", "lost"], rule: "extra changes the answer", reason: READ_FAILS },
    { flow, call: "cache.get", modes: ["hang"], rule: "extra blocks the work", reason: HANGS },
  ]),
  ...READS.flatMap((flow): AllowedGap[] => [
    { flow, call: "cache.set", modes: ["hang"], rule: "extra blocks the work", reason: HANGS },
    { flow, call: "cache.set", modes: ["hang"], rule: "retry", reason: SHARED_HANG },
    { flow, call: "cache.get#2", modes: ["hang"], rule: "retry", reason: SHARED_HANG },
    { flow, call: "cache.getTagGenerations#2", modes: ["hang"], rule: "retry", reason: SHARED_HANG },
  ]),
]
