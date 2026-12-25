import { encodeExecutionScopeId, type RequestContext } from "@xonava/core/domain"
import { createInMemoryLiveBus, createLiveHub, defineLiveTopic, liveId, liveTopicKey, publishLiveSignals, revokeLiveConnections, type LiveTopic } from "@xonava/core/live"
import type { TelemetryPort } from "@xonava/core/telemetry"
import type { Flow } from "./explore"
import type { Recorder } from "./recorder"

const scope = { kind: "tenant", tenantId: "t1" } as const
const scopeId = encodeExecutionScopeId(scope)
const principal = { id: "amy", kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: "2026-01-01T00:00:00.000Z" } } as const
const context = { identity: { actor: principal, subject: principal }, scope, scopeId, authority: { grant: { delegationChain: [] } } } as unknown as RequestContext
const after = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms) })
const telemetryOf = (recorder: Recorder): TelemetryPort => recorder.wrap({ emit: () => undefined }, { name: "telemetry", ports: ["TelemetryPort"] })

/** The record is saved, then the change is signalled. */
const publish: Flow = {
  name: "live signal after a commit",
  world: (recorder) => {
    let saved = false
    const bus = recorder.wrap(createInMemoryLiveBus(), { name: "bus", ports: ["LiveBus"] })
    const telemetry = telemetryOf(recorder)
    return Promise.resolve({
      act: async () => {
        saved = true
        await publishLiveSignals(bus, scopeId, [{ topic: "orders", kind: "changed" }], { telemetry })
        return { ok: true, answer: "saved" }
      },
      state: () => Promise.resolve([["work", saved]]),
    })
  },
}

/** A client connects, subscribes, is checked again and gets a signal. While a check fails, it gets nothing and is not kept. */
const access: Flow = {
  name: "live access checks",
  world: (recorder) => {
    const inner = createInMemoryLiveBus()
    let keptUnchecked = 0
    let admits = true
    const definition = defineLiveTopic({ name: "orders", params: { id: liveId }, authorize: (_context, _params, { signal }) => authorize(signal) })
    const guard = recorder.wrap({ authorize: () => Promise.resolve(admits) } as unknown as LiveTopic, { name: "topic", ports: ["LiveTopic"] })
    // The recorder must see the call, and the hub accepts only the object defineLiveTopic made.
    const authorize = (signal: AbortSignal) => guard.authorize(context, {}, { signal })
    const hub = createLiveHub({ bus: recorder.wrap(inner, { name: "bus", ports: ["LiveBus"] }), topics: [definition], telemetry: telemetryOf(recorder), random: () => 0 })
    return Promise.resolve({
      act: async () => {
        const frames: { type: string }[] = []
        let closed: number | undefined
        const handle = (await hub.admit(() => Promise.resolve(context))).open({ send: (text) => { frames.push(JSON.parse(text) as { type: string }) }, close: (code) => { closed = code } })
        await handle.receive(JSON.stringify({ type: "subscribe", sub: "a", topic: "orders", params: { id: "o1" } }))
        await after(75_000)
        await inner.publish(scopeId, [{ topic: liveTopicKey(definition, { id: "o1" }), kind: "changed" }])
        await after(1_000)
        const signalled = frames.at(-1)?.type === "signal"
        if (closed === undefined && !signalled) keptUnchecked += 1
        handle.closed()
        return { ok: signalled, answer: frames.map(({ type }) => type), wire: JSON.stringify(frames) }
      },
      state: () => Promise.resolve([["connections kept without a check", keptUnchecked], ["admits", admits]]),
      close: () => { admits = false; void hub.close() },
    })
  },
}

/** Every connection of a principal is ended, here and in another process. The caller hears when the others could not be told. */
const revocation: Flow = {
  name: "live revocation",
  world: async (recorder) => {
    const inner = createInMemoryLiveBus()
    const bus = recorder.wrap(inner, { name: "bus", ports: ["LiveBus"], setting: "revocation" })
    const other = createLiveHub({ bus: inner, topics: [] })
    let open = true
    const admission = await other.admit(() => Promise.resolve(context))
    admission.open({ send: () => undefined, close: () => { open = false } })
    return {
      act: async () => { await revokeLiveConnections(bus, { scopeId, principalId: "amy" }); return { ok: true, answer: "revoked" } },
      state: () => Promise.resolve([["open", open]]),
      close: () => { void other.close() },
    }
  },
}

export const liveFlows: readonly Flow[] = [publish, access, revocation]
