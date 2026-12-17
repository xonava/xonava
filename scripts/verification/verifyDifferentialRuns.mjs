/** Fails when a differential property declares fewer base cases than the release check accepts (see differentialRuns.mjs). */
import { fileURLToPath } from "node:url"
import { DIFFERENTIAL_MIN_BASE_RUNS } from "./differentialSupport.mjs"
import { scanDifferentialRuns } from "./differentialRuns.mjs"

const root = fileURLToPath(new URL("../..", import.meta.url))
const found = await scanDifferentialRuns(root)
if (found.length > 0) {
  console.error(`${found.length} differential propert(ies) declare fewer than ${DIFFERENTIAL_MIN_BASE_RUNS} base cases, so the release check would refuse them. Fix: raise each runs value to at least ${DIFFERENTIAL_MIN_BASE_RUNS}:`)
  for (const line of found) console.error(`  ${line}`)
  process.exit(1)
}
console.log(`Differential base cases: every declared runs value is at least ${DIFFERENTIAL_MIN_BASE_RUNS}.`)
