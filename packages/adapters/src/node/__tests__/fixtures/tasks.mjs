const spin = (ms) => { const until = Date.now() + ms; while (Date.now() < until) { /* busy */ } }

export function burn({ ms }) { spin(ms); return { burnt: ms } }
export function echo(input) { return input }
export async function polite(input, { signal }) {
  return new Promise((resolve) => signal.addEventListener("abort", () => resolve("stopped"), { once: true }))
}
export async function sleep({ ms }) { await new Promise((resolve) => setTimeout(resolve, ms)); return ms }
export function stubborn() { for (;;) { /* never yields, never looks at its signal */ } }
export async function progress({ count }, { reportProgress }) {
  for (let step = 1; step <= count; step++) { reportProgress(step); await new Promise((resolve) => setTimeout(resolve, 5)) }
  return count
}
export function progressFlood({ count }, { reportProgress }) { for (let step = 1; step <= count; step++) reportProgress(step); return count }
export function fail() { throw new TypeError("row wf-1 is bad") }
export function refuse() { const error = new RangeError("never valid"); error.kind = "permanent"; throw error }
export function oddName() { const error = new Error("x"); error.name = "row wf-1"; throw error }
export function throwUncopyable() { throw () => 1 }
export function returnFunction() { return () => 1 }
export function crash() { setTimeout(() => { throw new Error("boom") }, 0); return new Promise(() => {}) }
export function exit() { process.exit(3) }
export function reject() { void Promise.reject(new Error("unhandled")); return new Promise(() => {}) }
export function exhaust() { const all = []; for (;;) all.push(new Array(100_000).fill(all.length)) }
export function environment() { return { env: { ...process.env }, argv: process.argv.slice(2), execArgv: process.execArgv } }
export const notAFunction = 1
