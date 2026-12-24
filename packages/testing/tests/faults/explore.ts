import { vi } from "vitest"
import { FAULT_MODES, FAULT_TEXT, Recorder, type FaultMode, type RecordedCall } from "./recorder"
import { dropTimers, START, pass, settle, startFakeTime, stopFakeTime } from "./time"

/** What the caller of a flow sees. */
export interface Outcome {
  /** The caller was told that the work is done. */
  readonly ok: boolean
  /** The answer, compared with the clean run. Ids and times are made comparable first. */
  readonly answer: unknown
  /** Everything a client receives, searched for the text of the injected error. Absent where there is no client. */
  readonly wire?: string
}

export interface World {
  /** Runs the flow, or runs it again: the same idempotency key, or the next delivery. */
  act(): Promise<Outcome>
  /**
   * What is committed, as groups in the order they commit. Each group is one unit: after any fault it is as before the flow or
   * as after it, never in between, and a later group is never ahead of an earlier one. Read past the recorder.
   */
  state(): Promise<readonly (readonly [group: string, value: unknown])[]>
  /** Drops what a database drops when its client is gone: an open transaction. */
  crash?(): void
  close?(): void
}

export interface Flow {
  readonly name: string
  /** A fresh world. Every port the framework can call goes through `recorder.wrap`. */
  world(recorder: Recorder): Promise<World>
  /** How often the caller, or the worker, tries again after the fault is gone (default 1). */
  readonly retries?: number
  /** Time between tries: longer than the lease a broken run may leave behind (default two minutes). */
  readonly retryAfterMs?: number
}

export type Rule =
  | "extra changes the answer" | "extra blocks the work" | "false success" | "half-saved" | "retry" | "text reaches the client" | "unhandled rejection"

/** A gap that is known and stays, with its reason. One that no longer happens fails the run, so the list cannot go stale. */
export interface AllowedGap { readonly flow: string; readonly call: string; readonly modes?: readonly FaultMode[]; readonly rule: Rule; readonly reason: string }

export interface Violation { readonly flow: string; readonly call: string; readonly method: string; readonly mode: FaultMode; readonly rule: Rule; readonly detail: string }
export interface Report {
  readonly calls: readonly RecordedCall[]
  readonly runs: number
  readonly violations: readonly Violation[]
  /** The calls that left the caller without any answer when they hung. */
  readonly unanswered: readonly string[]
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi
const TIME = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z|\b1[78]\d{11}\b/g

/** Ids become their order of appearance and times disappear, so two runs can be compared; one id in two places stays one id. */
export function comparable(value: unknown): string {
  const ids = new Map<string, string>()
  const text = JSON.stringify(value, (_key, item: unknown) => item === undefined ? "<undefined>" : item) ?? "<undefined>"
  return text.replace(UUID, (id) => { if (!ids.has(id)) ids.set(id, `<id ${ids.size + 1}>`); return ids.get(id)! }).replace(TIME, "<time>")
}

type Groups = Awaited<ReturnType<World["state"]>>
const short = (text: string): string => text.length > 600 ? `${text.slice(0, 600)}...` : text

interface CleanRun { readonly calls: readonly RecordedCall[]; readonly before: Groups; readonly after: Groups; readonly outcome: Outcome }

/** Rejections nobody handled while `work` ran. */
async function collectingRejections<T>(work: () => Promise<T>): Promise<{ value: T; rejections: unknown[] }> {
  const rejections: unknown[] = []
  const others = process.listeners("unhandledRejection")
  const listen = (reason: unknown) => { rejections.push(reason) }
  process.removeAllListeners("unhandledRejection")
  process.on("unhandledRejection", listen)
  try {
    return { value: await work(), rejections }
  } finally {
    process.off("unhandledRejection", listen)
    for (const other of others) process.on("unhandledRejection", other)
  }
}

async function cleanRun(flow: Flow): Promise<CleanRun> {
  const recorder = new Recorder()
  const world = await flow.world(recorder)
  try {
    const before = await world.state()
    recorder.start()
    const outcome = await settle(world.act())
    if (!outcome.answered) throw new Error(`${flow.name}: the clean run never answered`)
    if (!outcome.value.ok) throw new Error(`${flow.name}: the clean run does not succeed: ${short(JSON.stringify(outcome.value))}`)
    recorder.stop()
    return { calls: [...recorder.calls], before, after: await world.state(), outcome: outcome.value }
  } finally {
    dropTimers()
    world.close?.()
  }
}

/** Each group is as before or as after, and none is ahead of an earlier one. */
function halfSaved(state: Groups, clean: CleanRun): string | undefined {
  let earlierDone = true
  for (const [index, [group, value]] of state.entries()) {
    const now = comparable(value)
    const before = comparable(clean.before[index]![1])
    const after = comparable(clean.after[index]![1])
    if (now !== before && now !== after) return `"${group}" is neither as before nor as after: ${short(now)}`
    if (before === after) continue
    if (now === after && !earlierDone) return `"${group}" is saved, but an earlier part is not`
    earlierDone &&= now === after
  }
  return undefined
}

async function brokenRun(flow: Flow, clean: CleanRun, index: number, mode: FaultMode): Promise<{ violations: Violation[]; answered: boolean }> {
  const call = clean.calls[index]!
  const violations: Violation[] = []
  const report = (rule: Rule, detail: string): void => { violations.push({ flow: flow.name, call: call.id, method: call.method, mode, rule, detail: short(detail) }) }
  const cleanAnswer = comparable(clean.outcome.answer)
  const cleanState = comparable(clean.after)
  // An id in the answer and in the state is the same id.
  const cleanAll = comparable([clean.outcome.answer, clean.after])

  vi.setSystemTime(START)
  const recorder = new Recorder({ index, mode, async: call.async })
  const world = await flow.world(recorder)
  recorder.start()
  const { rejections, value: answered } = await collectingRejections(async () => {
    const attempt = async (): Promise<{ answered: boolean; outcome?: Outcome }> => {
      try {
        const settled = await settle(world.act())
        return settled.answered ? { answered: true, outcome: settled.value } : { answered: false }
      } catch (error) {
        return { answered: true, outcome: { ok: false, answer: `threw ${String(error)}` } }
      }
    }
    const checkWire = (outcome: Outcome | undefined): void => {
      if (outcome?.wire?.includes(FAULT_TEXT)) report("text reaches the client", outcome.wire)
    }

    const first = await attempt()
    if (!recorder.injected) throw new Error(`${flow.name}: the call list is not deterministic: ${call.id} was not made again`)
    if (recorder.calls[index]!.id !== call.id) throw new Error(`${flow.name}: the call list is not deterministic: call ${index + 1} was ${call.id}, then ${recorder.calls[index]!.id}`)
    checkWire(first.outcome)
    if (!first.answered) {
      // The process is given up: nothing of the run continues, and its database connection is gone.
      dropTimers()
      world.crash?.()
    }
    const state = await world.state()

    if (call.class === "extra") {
      if (!first.answered) report("extra blocks the work", "no answer")
      else if (!first.outcome!.ok || comparable(first.outcome!.answer) !== cleanAnswer) report("extra changes the answer", `${JSON.stringify(first.outcome!.answer)} instead of ${cleanAnswer}`)
      else if (comparable(state) !== cleanState) report("extra changes the answer", `the state is ${comparable(state)} instead of ${cleanState}`)
    } else if (first.outcome?.ok === true) {
      if (comparable(state) !== cleanState) report("false success", `the caller was told it is done, the state is ${comparable(state)}`)
      else if (comparable(first.outcome.answer) !== cleanAnswer) report("false success", `the caller was told ${JSON.stringify(first.outcome.answer)} instead of ${cleanAnswer}`)
    }
    const partial = halfSaved(state, clean)
    if (partial !== undefined) report("half-saved", partial)

    recorder.heal()
    let last = first
    for (let retry = 0; retry < (flow.retries ?? 1); retry += 1) {
      await pass(flow.retryAfterMs ?? 2 * 60_000)
      last = await attempt()
      checkWire(last.outcome)
      if (!last.answered) break
    }
    const end = [last.outcome?.answer, await world.state()]
    if (!last.answered) report("retry", "the retry never answered")
    else if (!last.outcome!.ok || comparable(end) !== cleanAll) report("retry", `after the retry: ${comparable(end)} instead of ${cleanAll}`)
    dropTimers()
    // Late rejections of what was left behind.
    await pass(0)
    return first.answered
  })
  world.close?.()
  for (const rejection of rejections) report("unhandled rejection", String(rejection))
  return { violations, answered }
}

/** Runs `flow` once clean, then once for every recorded call and every way it can break, and checks the rules after each run. */
export async function explore(flow: Flow): Promise<Report> {
  startFakeTime()
  try {
    const clean = await cleanRun(flow)
    if (clean.calls.length === 0) throw new Error(`${flow.name}: no call was recorded, so nothing would be tested. Fix: wrap the ports of its world with the recorder.`)
    vi.setSystemTime(START)
    const again = await cleanRun(flow)
    const listed = (run: CleanRun) => run.calls.map((call) => call.id).join("\n")
    if (listed(clean) !== listed(again)) throw new Error(`${flow.name}: the call list is not deterministic:\n${listed(clean)}\n--- then ---\n${listed(again)}`)
    const violations: Violation[] = []
    const unanswered: string[] = []
    let runs = 2
    for (const [index, call] of clean.calls.entries()) {
      for (const mode of call.async ? FAULT_MODES : (["fail"] as const)) {
        const broken = await brokenRun(flow, clean, index, mode)
        violations.push(...broken.violations)
        if (!broken.answered) unanswered.push(call.id)
        runs += 1
      }
    }
    return { calls: clean.calls, runs, violations, unanswered }
  } finally {
    stopFakeTime()
  }
}

const describeViolation = (violation: Violation): string => `${violation.flow} / ${violation.call} / ${violation.mode}: ${violation.rule}: ${violation.detail}`

/** The gaps that are not allowed, and the allowed ones that no longer happen. Empty means the flow is sound. */
export function unexpected(report: Report, flow: string, allowed: readonly AllowedGap[]): string[] {
  const used = new Set<AllowedGap>()
  const open = report.violations.filter((violation) => {
    const gap = allowed.find((candidate) => candidate.flow === flow && candidate.rule === violation.rule && (candidate.call === violation.call || candidate.call === violation.method) && (candidate.modes ?? FAULT_MODES).includes(violation.mode))
    if (gap !== undefined) used.add(gap)
    return gap === undefined
  })
  const stale = allowed.filter((gap) => gap.flow === flow && !used.has(gap))
  return [...open.map(describeViolation), ...stale.map((gap) => `${gap.flow} / ${gap.call} / ${gap.rule}: this allowed gap no longer happens. Fix: remove it from the list.`)]
}
