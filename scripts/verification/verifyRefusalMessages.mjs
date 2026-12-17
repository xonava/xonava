/**
 * Verifies the refusal-message rule (see scripts/verification/refusalMessages.mjs and docs/guides/understanding-errors.md):
 * every thrown developer-facing framework error names what was refused, why, and the change that fixes it.
 *
 * Messages written before the rule are listed in refusalMessageBaseline.json. The baseline can only shrink: a site not in
 * it must comply, and an entry that no longer matches any site must be removed (run with --update-baseline after fixing
 * messages; it refuses to add entries).
 */
import { readFile, writeFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { declaredErrorClasses, scanSites, sourceFiles, violations } from "./refusalMessages.mjs"

const root = fileURLToPath(new URL("../..", import.meta.url))
const baselinePath = fileURLToPath(new URL("./refusalMessageBaseline.json", import.meta.url))
const files = await sourceFiles(root)
const found = violations(await scanSites(root, files), await declaredErrorClasses(files))
const baseline = JSON.parse(await readFile(baselinePath, "utf8")).entries
const known = new Set(baseline)
const foundKeys = new Set(found.map((v) => v.key).filter((k) => k !== null))

const unfixed = found.filter((v) => v.key === null || !known.has(v.key))
const stale = baseline.filter((key) => !foundKeys.has(key))

if (process.argv.includes("--update-baseline")) {
  if (unfixed.length > 0) {
    console.error("Refusing to add baseline entries; fix these messages instead:\n" + unfixed.map((v) => `  ${v.text}`).join("\n"))
    process.exit(1)
  }
  await writeFile(baselinePath, JSON.stringify({ entries: baseline.filter((k) => foundKeys.has(k)) }, null, 1) + "\n")
  console.log(`Baseline now has ${baseline.length - stale.length} entries (${stale.length} removed).`)
  process.exit(0)
}

if (unfixed.length > 0 || stale.length > 0) {
  if (unfixed.length > 0) {
    console.error(`${unfixed.length} refusal message(s) break the rule. Each names what was refused, why, and ends "Fix: <the change>.":`)
    for (const v of unfixed) console.error(`  ${v.text}`)
  }
  if (stale.length > 0) {
    console.error(`${stale.length} baseline entr(ies) no longer match a message (fixed or reworded). Run: node scripts/verification/verifyRefusalMessages.mjs --update-baseline`)
    for (const key of stale.slice(0, 10)) console.error(`  ${key}`)
  }
  process.exit(1)
}
console.log(`Refusal messages verified: ${found.length} legacy message(s) remain in the baseline; every other refusal names what, why and the fix.`)
