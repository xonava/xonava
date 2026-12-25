import { appendFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { ALLOWED_GAPS } from "./allowedGaps"
import { explore, unexpected } from "./explore"
import { flows } from "./flows"

/** Breaks every call of every flow in every way. See "Failure tests" in docs/guides/writing-and-testing-adapters.md. */
describe("one broken call", () => {
  it.each(flows)("$name", async (flow) => {
    const report = await explore(flow)
    if (process.env.FAULTS_LOG) appendFileSync(process.env.FAULTS_LOG, `${flow.name}: ${report.calls.length} calls, ${report.runs} runs\n${report.calls.map((call) => `  ${call.id} [${call.class}${call.async ? "" : ", sync"}]`).join("\n")}\n  no answer when hanging: ${report.unanswered.join(", ") || "none"}\n`)
    expect(unexpected(report, flow.name, ALLOWED_GAPS)).toEqual([])
  }, 60_000)

  it("allows only gaps of flows that exist", () => {
    const names = flows.map((flow) => flow.name)
    expect(ALLOWED_GAPS.filter((gap) => !names.includes(gap.flow) || gap.reason.length < 20)).toEqual([])
  })
})
