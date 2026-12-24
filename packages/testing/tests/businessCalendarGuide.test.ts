import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { calendarExclusionProvider, databaseCalendar, dayRange, replyDeadline } from "./businessCalendarGuideExample"

describe("business calendar guide (docs/guides/business-calendar.md)", () => {
  it("shows only code from the example module", () => {
    const guide = readFileSync(new URL("../../../docs/guides/business-calendar.md", import.meta.url), "utf8")
    const example = readFileSync(new URL("./businessCalendarGuideExample.ts", import.meta.url), "utf8")
    const blocks = [...guide.matchAll(/```ts\n([\s\S]*?)```/g)].map((match) => match[1]!)
    expect(blocks.length).toBeGreaterThanOrEqual(5)
    for (const block of blocks) expect(example, `guide block not found in businessCalendarGuideExample.ts:\n${block}`).toContain(block)
  })

  it("computes what the guide says", async () => {
    // Wednesday 23 December 2026, 16:00 in Berlin: 1.5 hours that day, then 2.5 on the short 24th.
    expect(await replyDeadline(new Date("2026-12-23T15:00:00Z"))).toEqual({
      dueAt: new Date("2026-12-24T10:30:00Z"), reminderDay: new Date("2026-12-27T23:00:00Z"), openNow: true,
    })
    const range = dayRange(new Date("2026-03-29T12:00:00Z"))
    expect(range.to.getTime() - range.from.getTime()).toBe(23 * 3_600_000)
    expect(await calendarExclusionProvider.isExcluded("support", new Date("2026-12-31T09:00:00Z"))).toBe(true)
  })

  it("loads from a database", async () => {
    const asked: string[][] = []
    const calendar = databaseCalendar({
      weeklyHours: async (key) => key === "support" ? { friday: [{ start: "09:00", end: "17:00" }] } : undefined,
      closedDates: async (key, from, to) => { asked.push([key, from, to]); return ["2026-12-25"] },
    })
    expect(await calendar.isBusinessDay(new Date("2026-12-25T10:00:00Z"), { calendarKey: "support" })).toBe(false)
    expect(asked).toEqual([["support", "2026-12-25", "2026-12-25"]])
    await expect(calendar.isBusinessDay(new Date("2026-12-25T10:00:00Z"), { calendarKey: "sales" })).rejects.toMatchObject({ code: "CONFIGURATION_ERROR" })
  })
})
