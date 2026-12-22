import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { describe, it } from "node:test"
import { fileURLToPath } from "node:url"
import { OPERATIONS } from "../benchmarks/operations.mjs"
import { DEFAULTS, acceptedViolations, compareRounds, gateRows, quantile, seededRandom, summarizeRatios } from "./releaseComparison.mjs"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const around = (center, width, count = 9) => Array.from({ length: count }, (_, index) => center * (1 + width * ((index % 3) - 1)))

describe("quantile", () => {
  it("interpolates and ignores input order", () => {
    assert.equal(quantile([3, 1, 2], 0.5), 2)
    assert.equal(quantile([1, 2, 3, 4], 0.5), 2.5)
    assert.equal(quantile([1, 2, 3, 4, 5], 0.25), 2)
    assert.ok(Number.isNaN(quantile([], 0.5)))
  })
})

describe("summarizeRatios", () => {
  it("calls a tight cluster around 1.0 no clear change", () => {
    assert.equal(summarizeRatios(around(1, 0.02)).verdict, "no clear change")
  })
  it("calls a tight cluster beyond the tolerance slower or faster", () => {
    assert.equal(summarizeRatios(around(1.4, 0.03)).verdict, "slower")
    assert.equal(summarizeRatios(around(0.6, 0.03)).verdict, "faster")
  })
  it("never claims a number when the spread is too wide: inconclusive", () => {
    const result = summarizeRatios([0.5, 1.9, 0.6, 1.8, 0.5, 1.7, 1.0, 0.55, 1.9])
    assert.equal(result.verdict, "inconclusive")
    assert.match(result.reason, /spread/)
  })
  it("is inconclusive with too few usable rounds, and ignores broken ratios", () => {
    assert.equal(summarizeRatios(around(1, 0.01, 6)).verdict, "inconclusive")
    assert.equal(summarizeRatios([...around(1, 0.01, 6), Number.NaN, 0, -1, Infinity]).verdict, "inconclusive")
    assert.equal(summarizeRatios([...around(1, 0.01, 7), Number.NaN]).verdict, "no clear change")
  })
  it("a slowdown inside the tolerance is not clear", () => {
    assert.equal(summarizeRatios(around(1.04, 0.01)).verdict, "no clear change")
  })
})

describe("compareRounds", () => {
  it("pairs each round, takes the median ratio, and keeps an operation that errors on one side out of the numbers", () => {
    const rounds = Array.from({ length: 9 }, (_, index) => ({ baseline: { a: 1 + index * 0.01, b: "error: no such table", c: 2 }, candidate: { a: 2 * (1 + index * 0.01), b: 3, c: 2 } }))
    const [a, b, c] = compareRounds(rounds)
    assert.equal(a.verdict, "slower")
    assert.ok(Math.abs(a.median - 2) < 1e-9)
    assert.equal(b.verdict, "not comparable")
    assert.match(b.reason, /baseline: error/)
    assert.equal(c.verdict, "no clear change")
  })
  it("pairs a round only when both sides have a number for it", () => {
    const rounds = Array.from({ length: 9 }, (_, index) => ({ baseline: { a: 1 }, candidate: index < 3 ? { a: "error: x" } : { a: 1 } }))
    assert.equal(compareRounds(rounds)[0].verdict, "inconclusive")
    assert.equal(compareRounds(rounds)[0].rounds, 6)
  })
})

describe("stability of the method (seeded simulation of the machine's noise)", () => {
  // A round: both sides see the same slow minute (shared drift) plus their own per-measurement jitter. `jitter` and `drift` are relative sizes.
  function simulate(seed, { true_ratio, drift, jitter, rounds = 9 }) {
    const random = seededRandom(seed)
    const noise = (size) => Math.exp((random() + random() + random() - 1.5) * 2 * size)
    return Array.from({ length: rounds }, () => {
      const shared = noise(drift)
      return { baseline: { op: 1 * shared * noise(jitter) }, candidate: { op: true_ratio * shared * noise(jitter) } }
    })
  }
  const trials = 400
  const verdicts = (config) => {
    const counts = { slower: 0, faster: 0, "no clear change": 0, inconclusive: 0 }
    let ratios = []
    for (let seed = 1; seed <= trials; seed += 1) {
      const [row] = compareRounds(simulate(seed, config))
      counts[row.verdict] += 1
      if (row.verdict !== "inconclusive") ratios.push(row.median)
    }
    return { counts, ratios }
  }
  it("a version compared with itself under a shared-drift, moderately noisy machine stays near 1.0 and is almost never slower or faster", () => {
    const { counts, ratios } = verdicts({ true_ratio: 1, drift: 0.4, jitter: 0.08 })
    assert.ok(counts.slower + counts.faster <= trials * 0.03, JSON.stringify(counts))
    assert.ok(Math.min(...ratios) > 0.85 && Math.max(...ratios) < 1.15, `${Math.min(...ratios)} ${Math.max(...ratios)}`)
  })
  it("on a very noisy machine it says inconclusive rather than a confident wrong number", () => {
    const { counts } = verdicts({ true_ratio: 1, drift: 0.1, jitter: 0.5 })
    assert.ok(counts.inconclusive >= trials * 0.9, JSON.stringify(counts))
    assert.ok(counts.slower + counts.faster <= trials * 0.03, JSON.stringify(counts))
  })
  it("a real 1.5x slowdown is found in most runs and withheld in the rest, never reported as unchanged or faster", () => {
    const { counts } = verdicts({ true_ratio: 1.5, drift: 0.4, jitter: 0.08 })
    assert.ok(counts.slower >= trials * 0.85, JSON.stringify(counts))
    assert.equal(counts.slower + counts.inconclusive, trials, JSON.stringify(counts))
  })
})

describe("release check gate", () => {
  const row = (operation, verdict, median, q1) => ({ operation, verdict, median, q1, q3: median * 1.05, reason: verdict === "inconclusive" ? "spread" : undefined })
  it("blocks only a slowdown whose first quartile is beyond the limit", () => {
    const { blocking } = gateRows([row("a", "slower", 1.6, 1.5), row("b", "slower", 1.4, 1.2), row("c", "no clear change", 1, 0.98), row("d", "faster", 0.5, 0.45)], { baselineVersion: "0.9.0" })
    assert.deepEqual(blocking.map((item) => item.operation), ["a"])
  })
  it("never blocks on an inconclusive or not comparable row, and reports it", () => {
    const { blocking, inconclusive } = gateRows([row("a", "inconclusive", 3, 0.5), row("b", "not comparable", Number.NaN, Number.NaN)], { baselineVersion: "0.9.0" })
    assert.deepEqual(blocking, [])
    assert.equal(inconclusive.length, 2)
  })
  it("lets an accepted slowdown through up to its own ceiling, for that baseline version only", () => {
    const accepted = [{ operation: "a", baseline: "0.9.0", maxRatio: 1.8, reason: "x".repeat(20) }]
    assert.deepEqual(gateRows([row("a", "slower", 1.6, 1.5)], { baselineVersion: "0.9.0", accepted }).blocking, [])
    assert.equal(gateRows([row("a", "slower", 1.6, 1.5)], { baselineVersion: "0.9.0", accepted }).accepted.length, 1)
    const beyond = gateRows([row("a", "slower", 2.1, 2)], { baselineVersion: "0.9.0", accepted })
    assert.equal(beyond.blocking.length, 1)
    assert.equal(beyond.blocking[0].exceeds, 1.8)
    assert.equal(gateRows([row("a", "slower", 1.6, 1.5)], { baselineVersion: "0.9.1", accepted }).blocking.length, 1)
    assert.equal(gateRows([row("b", "slower", 1.6, 1.5)], { baselineVersion: "0.9.0", accepted }).blocking.length, 1)
  })
  it("uses a 25% limit by default", () => {
    assert.equal(DEFAULTS.limit, 0.25)
  })
})

describe("accepted regressions", () => {
  const known = OPERATIONS.map((operation) => operation.name)
  const good = { operation: known[0], baseline: "0.9.0", maxRatio: 1.5, reason: "Counts every row so totals stay exact; tracked in 0.11." }
  it("accepts a complete entry and refuses incomplete, unknown, duplicate or unbounded ones", () => {
    assert.deepEqual(acceptedViolations([good], known), [])
    assert.equal(acceptedViolations([{ ...good, operation: "nope" }], known).length, 1)
    assert.equal(acceptedViolations([{ ...good, baseline: "latest" }], known).length, 1)
    assert.equal(acceptedViolations([{ ...good, maxRatio: 1 }], known).length, 1)
    assert.equal(acceptedViolations([{ ...good, maxRatio: 10 }], known).length, 1)
    assert.equal(acceptedViolations([{ ...good, reason: "ok" }], known).length, 1)
    assert.equal(acceptedViolations([good, good], known).length, 1)
    assert.equal(acceptedViolations({}, known).length, 1)
  })
  it("the committed file is valid", async () => {
    assert.deepEqual(acceptedViolations(JSON.parse(await readFile(resolve(root, "docs/performance/accepted-regressions.json"), "utf8")), known), [])
  })
})

describe("release check wiring", () => {
  it("runs the gate against the latest published version in the pg share, with the documented way to accept", async () => {
    const text = await readFile(resolve(root, "scripts/verification/runReleaseCheck.mjs"), "utf8")
    assert.match(text, /needs\("pg"\)[\s\S]{0,400}compareReleases\.mjs[\s\S]{0,200}"--gate"/)
    assert.doesNotMatch(text, /compareReleases\.mjs[^\n]*--baseline/, "the gate must default to the latest published version")
  })
})
