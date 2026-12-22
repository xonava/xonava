// Statistics and policy for `npm run bench:compare` and the regression limit of the release check.
//
// One comparison is a list of paired rounds. In each round the baseline and the candidate each measured every operation once
// (median milliseconds over many calls), on the same machine, the same server and the same seeded data, in alternating order. The
// ratio of a round is candidate / baseline, so a slow minute on the machine hits both sides of a pair. The result for an operation is
// the median of the round ratios and its spread, the interquartile range relative to that median. A spread wider than `maxSpread`
// means the machine was too noisy to say anything, and the row says "inconclusive" instead of printing a number that looks certain.

export const DEFAULTS = Object.freeze({
  rounds: 9,
  minRounds: 7,
  /** Interquartile range of the round ratios, relative to their median, above which the result is inconclusive. */
  maxSpread: 0.2,
  /** A change counts as clear only when even the first quartile of the ratios is beyond this much in one direction. */
  tolerance: 0.05,
  /** Release check: the slowdown (0.25 = 25% slower) that blocks when clear and repeated. */
  limit: 0.25,
})

/** Linear-interpolated quantile of `values` (0 <= q <= 1). */
export function quantile(values, q) {
  if (values.length === 0) return Number.NaN
  const sorted = [...values].sort((a, b) => a - b)
  const position = (sorted.length - 1) * q
  const lower = Math.floor(position)
  const upper = Math.ceil(position)
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower)
}

/**
 * @param {number[]} ratios candidate / baseline of every round that measured both sides
 * @param {{ minRounds?: number, maxSpread?: number, tolerance?: number }} [options]
 * @returns {{ verdict: "slower"|"faster"|"no clear change"|"inconclusive", reason?: string, rounds: number, median: number, q1: number, q3: number, spread: number }}
 */
export function summarizeRatios(ratios, options = {}) {
  const { minRounds, maxSpread, tolerance } = { ...DEFAULTS, ...options }
  const valid = ratios.filter((ratio) => Number.isFinite(ratio) && ratio > 0)
  const median = quantile(valid, 0.5)
  const q1 = quantile(valid, 0.25)
  const q3 = quantile(valid, 0.75)
  const spread = valid.length === 0 ? Number.NaN : (q3 - q1) / median
  const base = { rounds: valid.length, median, q1, q3, spread }
  if (valid.length < minRounds) return { ...base, verdict: "inconclusive", reason: `only ${valid.length} usable rounds (need ${minRounds})` }
  if (spread > maxSpread) return { ...base, verdict: "inconclusive", reason: `spread ${(spread * 100).toFixed(0)}% is wider than ${(maxSpread * 100).toFixed(0)}%` }
  if (q1 > 1 + tolerance) return { ...base, verdict: "slower" }
  if (q3 < 1 - tolerance) return { ...base, verdict: "faster" }
  return { ...base, verdict: "no clear change" }
}

/** Pairs the rounds of both sides and summarizes every operation. `rounds` is `[{ baseline: {op: ms|string}, candidate: {...} }]`. */
export function compareRounds(rounds, options = {}) {
  const operations = [...new Set(rounds.flatMap((round) => [...Object.keys(round.baseline), ...Object.keys(round.candidate)]))]
  return operations.map((operation) => {
    const numbers = (side) => rounds.map((round) => round[side][operation]).filter((value) => typeof value === "number")
    const errorOf = (side) => rounds.map((round) => round[side][operation]).find((value) => typeof value === "string")
    const baselineError = errorOf("baseline")
    const candidateError = errorOf("candidate")
    const pairs = rounds.map((round) => [round.baseline[operation], round.candidate[operation]]).filter(([a, b]) => typeof a === "number" && typeof b === "number")
    const base = { operation, baselineMs: quantile(numbers("baseline"), 0.5), candidateMs: quantile(numbers("candidate"), 0.5) }
    if (pairs.length === 0 && (baselineError || candidateError)) {
      return { ...base, verdict: "not comparable", reason: baselineError ? `baseline: ${baselineError}` : `candidate: ${candidateError}`, rounds: 0, median: Number.NaN, q1: Number.NaN, q3: Number.NaN, spread: Number.NaN }
    }
    return { ...base, ...summarizeRatios(pairs.map(([a, b]) => b / a), options) }
  })
}

/**
 * Release-check policy. A row blocks when its verdict is "slower" and even its first quartile exceeds `limit`. An accepted entry for
 * this operation and this baseline version lets a slowdown through up to its own `maxRatio` (a ratio above it blocks again).
 * Inconclusive rows never block: they are reported.
 * @returns {{ blocking: object[], accepted: object[], inconclusive: object[] }}
 */
export function gateRows(rows, { baselineVersion, accepted = [], limit = DEFAULTS.limit } = {}) {
  const blocking = []
  const allowed = []
  const inconclusive = rows.filter((row) => row.verdict === "inconclusive" || row.verdict === "not comparable")
  for (const row of rows) {
    if (row.verdict !== "slower" || !(row.q1 > 1 + limit)) continue
    const entry = accepted.find((item) => item.operation === row.operation && item.baseline === baselineVersion)
    if (entry && row.median <= entry.maxRatio) allowed.push({ ...row, accepted: entry })
    else blocking.push({ ...row, ...(entry ? { exceeds: entry.maxRatio } : {}) })
  }
  return { blocking, accepted: allowed, inconclusive }
}

/** @returns {string[]} problems in the accepted-regressions file */
export function acceptedViolations(entries, knownOperations) {
  if (!Array.isArray(entries)) return ["accepted-regressions.json must be a JSON array"]
  const problems = []
  const seen = new Set()
  entries.forEach((entry, index) => {
    const where = `entry ${index}`
    if (!knownOperations.includes(entry?.operation)) problems.push(`${where}: unknown operation ${JSON.stringify(entry?.operation)}`)
    if (typeof entry?.baseline !== "string" || !/^\d+\.\d+\.\d+$/.test(entry.baseline)) problems.push(`${where}: baseline must be the published version it was measured against, such as "0.9.0"`)
    if (!(typeof entry?.maxRatio === "number" && entry.maxRatio > 1 && entry.maxRatio <= 3)) problems.push(`${where}: maxRatio must be a number above 1 and at most 3`)
    if (typeof entry?.reason !== "string" || entry.reason.trim().length < 20) problems.push(`${where}: reason must say why the slowdown is intended (at least 20 characters)`)
    const key = `${entry?.operation}@${entry?.baseline}`
    if (seen.has(key)) problems.push(`${where}: duplicate entry for ${key}`)
    seen.add(key)
  })
  return problems
}

/** Mulberry32, for tests and any caller that needs a reproducible noise source. */
export function seededRandom(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
