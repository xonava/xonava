import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { checkSettings, parseEntry, readSettingFacts, resolvedSettings, SETTINGS_TABLE, settingFacts, settingFactsIn, settingFailures, settingsReference, withReference } from "./settings.mjs"

const root = fileURLToPath(new URL("../..", import.meta.url))
const cache = `
/** How long. Default 2 minutes. */
export const DEFAULT_TTL_MS = 2 * 60_000
const DEFAULT_ENTRIES = 100
export const MAX_ENTRIES = 1_000
const KEY_BYTES = 2_048
const SCHEMA = "v1"
const DEFAULT_RETRY = Object.freeze({ firstMs: 25, jitter: "equal" })
export interface CacheOptions extends BaseOptions {
  readonly ttlMs?: number
  /** Entries kept (default 100). */
  readonly maxEntries?: number
  readonly retry?: {
    /** The first wait. */
    readonly firstMs?: number
  }
}
export const open = (options: CacheOptions) => resolveNumberSetting("ttlMs", { default: DEFAULT_TTL_MS, min: 1, max: 86_400_000 }, options.ttlMs)
`
const list = `
export interface BaseOptions {
  /** Rows of a page | list. */
  readonly pageSize?: number
}
export const PAGE_RULES: SettingRules<BaseOptions> = Object.freeze({
  pageSize: { default: 10, min: 1, max: MAX_ENTRIES },
  total: { default: "bounded", oneOf: ["bounded", "none"] },
})
export interface ListOptions extends BaseOptions {
  /** What is counted. */
  total?: string
  /** The most rows. */
  maxRows?: number
}
export const MAX_ROWS = 500
`
const facts = (first = cache, second = list) => settingFacts([settingFactsIn(first, "a/cache.ts"), settingFactsIn(second, "b/list.ts")])
const table = (change = () => {}) => {
  const value = {
    constants: {
      "a/cache.ts": {
        DEFAULT_TTL_MS: "default: CacheOptions.ttlMs 1..86400000", DEFAULT_ENTRIES: "ceiling: CacheOptions.maxEntries 1..MAX_ENTRIES", MAX_ENTRIES: "format: range end",
        KEY_BYTES: "format: security bound; a caller writes the key", "DEFAULT_RETRY.firstMs": "default: CacheOptions.retry.firstMs 0..",
      },
      "b/list.ts": { MAX_ROWS: "format: range end; ListOptions.maxRows" },
    },
    rules: { PAGE_RULES: "ListOptions" }, names: {}, others: {},
    places: { CacheOptions: { domain: "Cache", on: "`open()`" }, ListOptions: { domain: "Lists", on: "`list()`" } },
  }
  change(value)
  return value
}
const cacheEntry = (name, entry) => table((value) => { if (entry === undefined) delete value.constants["a/cache.ts"][name]; else value.constants["a/cache.ts"][name] = entry })

test("accepts a table that says what the code says", () => {
  assert.deepEqual(settingFailures(facts(), table()), [])
})

test("reads defaults, ranges, words and descriptions", () => {
  const { rows } = resolvedSettings(facts(), table())
  assert.deepEqual(rows.map(({ setting, default: standard, min, max, oneOf, about }) => [setting, standard, min, max, oneOf?.join(), about]), [
    ["CacheOptions.ttlMs", 120_000, 1, 86_400_000, undefined, "How long."],
    ["CacheOptions.maxEntries", 100, 1, 1_000, undefined, "Entries kept."],
    ["CacheOptions.retry.firstMs", 25, 0, undefined, undefined, "The first wait."],
    ["ListOptions.pageSize", 10, 1, 1_000, undefined, "Rows of a page \\| list."],
    ["ListOptions.total", "bounded", undefined, undefined, "bounded,none", "What is counted."],
    ["ListOptions.maxRows", undefined, undefined, 500, undefined, "The most rows."],
  ])
})

const seeded = [
  ["a new number without a class", facts(`${cache}\nconst NEW_WAIT_MS = 5`), table(), /NEW_WAIT_MS is not classified/],
  ["a new default inside an object", facts(cache.replace("firstMs: 25", "firstMs: 25, lastMs: 9")), table(), /DEFAULT_RETRY\.lastMs is not classified/],
  ["an entry nobody removed", facts(cache.replace("const KEY_BYTES = 2_048", "")), table(), /KEY_BYTES is classified but no longer exists/],
  ["a default without a name", facts(`${cache}\nconst wait = (options) => options.waitMs ?? 5_000`), table(), /unnamed default 5_000 for options\.waitMs/],
  ["a default without a name in a parameter", facts(`${cache}\nfunction wait({ waitMs = 50 }: { waitMs?: number }) {}`), table(), /unnamed default 50 for waitMs/],
  ["a setting that does not exist", facts(), cacheEntry("DEFAULT_TTL_MS", "default: CacheOptions.lifetimeMs 1..86400000"), /CacheOptions\.lifetimeMs, which does not exist/],
  ["a setting that was removed from the code", facts(cache.replace("readonly ttlMs?: number", "")), table(), /CacheOptions\.ttlMs, which does not exist/],
  ["a default outside its range", facts(), cacheEntry("DEFAULT_ENTRIES", "ceiling: CacheOptions.maxEntries 200..MAX_ENTRIES"), /is 100, outside the range 200\.\.1000/],
  ["a range that is not the checked one", facts(cache.replace("max: 86_400_000", "max: 1_000_000")), table(), /checked against 1\.\.1000000, but the range of CacheOptions\.ttlMs says 1\.\.86400000/],
  ["a range that names nothing", facts(), cacheEntry("DEFAULT_ENTRIES", "ceiling: CacheOptions.maxEntries 1..MAX_OTHER"), /names no number/],
  ["a limit called a default", facts(), cacheEntry("DEFAULT_ENTRIES", "default: CacheOptions.maxEntries 1..MAX_ENTRIES"), /so its class is ceiling/],
  ["a default called a limit", facts(), cacheEntry("DEFAULT_TTL_MS", "ceiling: CacheOptions.ttlMs 1..86400000"), /so its class is default/],
  ["an unknown reason", facts(), cacheEntry("KEY_BYTES", "format: because; a caller writes the key"), /unknown reason "because"/],
  ["a reason without words", facts(), cacheEntry("KEY_BYTES", "format: algorithm"), /does not say why it is fixed/],
  ["an unreadable entry", facts(), cacheEntry("KEY_BYTES", "fixed"), /cannot be read: fixed/],
  ["the end of no range", facts(), cacheEntry("KEY_BYTES", "format: range end"), /KEY_BYTES is the end of no range/],
  ["the end of a missing setting", facts(), cacheEntry("KEY_BYTES", "format: range end; CacheOptions.maxKeyBytes"), /bounds the setting CacheOptions\.maxKeyBytes, which does not exist/],
  ["rules without a holder", facts(), table((value) => { delete value.rules.PAGE_RULES }), /PAGE_RULES has no holder/],
  ["rules that are gone", facts(), table((value) => { value.rules.OLD_RULES = "ListOptions" }), /OLD_RULES are listed but no longer exist/],
  ["a number behind missing rules", facts(), cacheEntry("KEY_BYTES", "rules: OLD_RULES"), /names the rules OLD_RULES, which do not exist/],
  ["a rule for a missing setting", facts(cache, list.replace("total?: string", "count?: string")), table(), /PAGE_RULES names the setting ListOptions\.total, which does not exist/],
  ["a setting without a place", facts(), table((value) => { delete value.places.CacheOptions }), /"CacheOptions" has no place/],
  ["a place without a setting", facts(), table((value) => { value.places.Other = { domain: "Cache", on: "" } }), /"Other" has no setting/],
  ["a setting without a description", facts(cache.replace("/** The first wait. */", "")), table(), /firstMs has no description/],
  ["a description that only points elsewhere", facts(cache.replace("The first wait.", "See DEFAULT_RETRY.")), table(), /firstMs has no description/],
  ["a shared description nobody needs", facts(), table((value) => { value.names.oldMs = "Old." }), /"oldMs" is described but no setting has it/],
  ["another setting that does not exist", facts(), table((value) => { value.others["CacheOptions.mode"] = "off; on, off" }), /"others" names the setting CacheOptions\.mode/],
  ["another setting said twice", facts(), table((value) => { value.others["CacheOptions.ttlMs"] = "1; 1 or more" }), /repeats the setting CacheOptions\.ttlMs/],
  ["another setting without a range", facts(), table((value) => { value.others["CacheOptions.retry"] = "off" }), /gives no default and range for CacheOptions\.retry/],
]
for (const [name, code, entries, message] of seeded) test(`refuses ${name}`, () => {
  assert.match(settingFailures(code, entries).join("\n"), message)
})

test("does not guess between two constants of the same name", () => {
  const two = settingFacts([settingFactsIn("export const MAX_A = 1", "a/x.ts"), settingFactsIn("export const MAX_A = 2", "b/x.ts"), settingFactsIn("", "c/y.ts"), settingFactsIn("", "b/y.ts")])
  assert.equal(two.constant("c/y.ts", "MAX_A"), undefined)
  assert.equal(two.constant("b/y.ts", "MAX_A"), 2)
})

test("reads several settings of one number", () => {
  assert.deepEqual(parseEntry("default: A.limit 1..5, prune().limit 1..").settings, [{ setting: "A.limit", min: "1", max: "5" }, { setting: "prune().limit", min: "1", max: "" }])
  assert.equal(parseEntry("default: A.limit"), undefined)
})

test("writes readable tables and finds an old page", () => {
  const reference = settingsReference(facts(), table())
  assert.match(reference.settings, /\| `ttlMs` \| 120 000 \(2 min\) \| 1 to 86 400 000 \(1 d\) \| `open\(\)` \| How long\. \|/)
  assert.match(reference.settings, /\| `total` \| `"bounded"` \| `"bounded"`, `"none"` \|/)
  assert.match(reference.settings, /\| `maxRows` \| none \| up to 500 \|/)
  assert.match(reference.guards, /\| `KEY_BYTES` 2 048 \(2 KiB\) \| security bound \| A caller writes the key\. \|/)
  const page = "a\n<!-- settings: written by scripts/verification/settings.mjs --write -->\n<!-- settings: end -->\nb"
  const written = withReference(page, { settings: reference.settings })
  assert.equal(withReference(written, { settings: reference.settings }), written)
  assert.notEqual(withReference(written, { settings: "other" }), written)
  assert.throws(() => withReference("nothing", { settings: "x" }), /has no "settings" markers/)
})

test("the repository's own numbers are classified and the page is current", async () => {
  assert.deepEqual(await checkSettings(root), [])
})

test("the repository's own table is really compared with the code", async () => {
  const real = await readSettingFacts(root), own = JSON.parse(await readFile(new URL(`../../${SETTINGS_TABLE}`, import.meta.url), "utf8"))
  assert.ok(real.constants.length > 400, `only ${real.constants.length} numbers were found`)
  delete own.constants["packages/core/src/cache/cache.ts"].DEFAULT_CACHE_TTL_MS
  assert.match(settingFailures(real, own).join("\n"), /cache\.ts DEFAULT_CACHE_TTL_MS is not classified/)
})
