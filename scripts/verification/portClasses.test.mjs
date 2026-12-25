import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { portClassFailures, portDeclarations, portDeclarationsIn } from "./portClasses.mjs"

const root = fileURLToPath(new URL("../..", import.meta.url))
const source = `
export interface PingPort { ping(): Promise<void>; readonly pong: (value: string) => void; readonly name: string }
export interface LoudPingPort extends PingPort { shout(): void }
export type AnyPingPort = PingPort | LoudPingPort
interface HiddenPort { hidden(): void }
export interface PingOptions { onPing(): void }
`
const declarations = portDeclarationsIn(source, "ping.ts")
const table = () => ({ ports: {
  PingPort: { file: "ping.ts", classes: [{ class: "extra", methods: ["ping"], reason: "Only observes." }, { class: "data", methods: ["pong"], reason: "Stores the row." }] },
  LoudPingPort: { file: "ping.ts", inherits: ["PingPort"], classes: [{ class: "safety", methods: ["shout"], reason: "Decides access.", when: { "fail-open": "extra" } }] },
  AnyPingPort: { file: "ping.ts", inherits: ["PingPort", "LoudPingPort"] },
} })

test("finds the exported ports, their own methods and what they inherit", () => {
  assert.deepEqual(declarations, [
    { name: "PingPort", file: "ping.ts", methods: ["ping", "pong"], inherits: [] },
    { name: "LoudPingPort", file: "ping.ts", methods: ["shout"], inherits: ["PingPort"] },
    { name: "AnyPingPort", file: "ping.ts", methods: [], inherits: ["PingPort", "LoudPingPort"] },
  ])
  assert.deepEqual(portClassFailures(declarations, table()), [])
})

for (const [name, change, expected] of [
  ["an unclassified port", (ports) => { delete ports.PingPort }, /PingPort \(ping\.ts\) is not classified/],
  ["an unclassified method", (ports) => { ports.PingPort.classes.pop() }, /PingPort\.pong is not classified/],
  ["a stale port", (ports) => { ports.OldPort = { file: "old.ts" } }, /OldPort is classified but no longer exists/],
  ["a stale method", (ports) => { ports.PingPort.classes[0].methods.push("gone") }, /PingPort\.gone is classified but no longer exists/],
  ["a method classified twice", (ports) => { ports.PingPort.classes[0].methods.push("pong") }, /PingPort\.pong is classified twice/],
  ["an unknown class", (ports) => { ports.PingPort.classes[0].class = "maybe" }, /unknown class "maybe"/],
  ["an unknown class for a setting", (ports) => { ports.LoudPingPort.classes[0].when = { "fail-open": "maybe" } }, /unknown class "maybe" for "fail-open"/],
  ["a class without a reason", (ports) => { ports.PingPort.classes[0].reason = "" }, /gives no reason/],
  ["a class without methods", (ports) => { ports.PingPort.classes[0].methods = [] }, /without methods/],
  ["a moved port", (ports) => { ports.PingPort.file = "other.ts" }, /declared in ping\.ts, not in other\.ts/],
  ["a changed inheritance", (ports) => { ports.LoudPingPort.inherits = [] }, /LoudPingPort inherits \[PingPort\]/],
]) test(`refuses ${name}`, () => {
  const changed = table()
  change(changed.ports)
  assert.match(portClassFailures(declarations, changed).join("\n"), expected)
})

test("the committed table covers the core", async () => {
  const ports = await portDeclarations(`${root}/packages/core/src`)
  assert.ok(ports.length > 80)
  assert.deepEqual(portClassFailures(ports, JSON.parse(await readFile(`${root}/docs/governance/port-classes.json`, "utf8"))), [])
})
