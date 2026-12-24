// Runs a shipped contract against a broken implementation without registering its cases with vitest, so a test can assert
// which cases the contract fails. A test file opts in with: vi.mock("vitest", async (load) => (await import("./captureContract")).mockVitest(await load()))
type Run = () => unknown
interface Suite { readonly beforeEach: Run[] }
interface Case { readonly name: string; readonly run: () => Promise<void> }

let capture: { cases: Case[]; suites: Suite[] } | undefined

export function mockVitest<T extends Record<string, unknown>>(real: T): T {
  const realDescribe = real.describe as (...args: unknown[]) => unknown
  const realIt = real.it as ((...args: unknown[]) => unknown) & Record<string, unknown>
  const register = (name: string, body: Run): void => {
    const suites = [...capture!.suites]
    capture!.cases.push({ name, run: async () => { for (const suite of suites) for (const hook of suite.beforeEach) await hook(); await body() } })
  }
  const describe = Object.assign((...args: unknown[]) => {
    if (!capture) return realDescribe(...args)
    capture.suites.push({ beforeEach: [] })
    ;(args.at(-1) as Run)()
    capture.suites.pop()
    return undefined
  }, realDescribe)
  const it = Object.assign((...args: unknown[]) => capture ? register(args[0] as string, args.at(-1) as Run) : realIt(...args), {
    each: (table: readonly unknown[]) => (name: string, body: (...args: unknown[]) => unknown) => {
      if (!capture) return (realIt.each as (t: unknown) => (n: string, b: unknown) => unknown)(table)(name, body)
      for (const row of table) register(name.replace("%s", String((row as unknown[])[0])), () => body(...(row as unknown[])))
      return undefined
    },
    skipIf: (skip: unknown) => (name: string, body: Run) => {
      if (!capture) return (realIt.skipIf as (s: unknown) => (n: string, b: Run) => unknown)(skip)(name, body)
      if (!skip) register(name, body)
      return undefined
    },
  })
  const beforeEach = (hook: Run) => capture ? void capture.suites.at(-1)!.beforeEach.push(hook) : (real.beforeEach as (h: Run) => unknown)(hook)
  return { ...real, describe, it, beforeEach } as T
}

/** The names of the contract's cases that fail, and how many it has. */
export async function failingCases(define: () => void): Promise<{ failed: string[]; total: number }> {
  const current = { cases: [] as Case[], suites: [] as Suite[] }
  capture = current
  try { define() } finally { capture = undefined }
  const failed: string[] = []
  for (const testCase of current.cases) await testCase.run().catch(() => { failed.push(testCase.name) })
  return { failed, total: current.cases.length }
}
