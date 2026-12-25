/**
 * Live connections on Cloudflare: one Durable Object per scope holds its sockets with WebSocket hibernation
 * (docs/guides/live-updates.md). This module translates sockets, attachments and alarms; the hub of `@xonava/core/live` decides.
 */
import { ConfigurationError, ForbiddenError, ValidationError } from "@xonava/core/domain"
import {
  LIVE_CLOSE_CODES, LIVE_PROTOCOL, createInMemoryLiveBus, createLiveHub, readLiveControl, validateLiveBatch,
  type LiveBus, type LiveConnection, type LiveConnectionHandle, type LiveConnectionState, type LiveHubOptions, type LiveMessage, type LiveRevocation,
} from "@xonava/core/live"
import { systemClock } from "@xonava/core/kernel"
import { assertIoActive, type IoContext } from "@xonava/core/operation"
import { createFrameworkErrorHandler, type FrameworkErrorHandlerOptions } from "../http/handleFrameworkCoreError"
import { assertLiveUpgrade, validateUpgradePolicy, type LiveUpgradePolicy } from "../live-shared/upgradeRequest"

export type { LiveUpgradePolicy } from "../live-shared/upgradeRequest"

/** The parts of a Workers `WebSocket` this module uses. */
export interface DurableWebSocket {
  readonly readyState: number
  send(text: string): void
  close(code?: number, reason?: string): void
  serializeAttachment(value: unknown): void
  deserializeAttachment(): unknown
}

/** The parts of `DurableObjectState` this module uses. */
export interface DurableLiveState {
  readonly id: { equals(other: unknown): boolean }
  readonly storage: { getAlarm(): Promise<number | null>; setAlarm(at: number): Promise<void> }
  acceptWebSocket(socket: never, tags?: string[]): void
  getWebSockets(tag?: string): readonly DurableWebSocket[]
  setWebSocketAutoResponse(pair?: never): void
  getWebSocketAutoResponseTimestamp(socket: never): Date | null
}

/** What the class of the application must offer over RPC: the two methods it passes on to `createDurableLiveScope`. */
export interface DurableLiveStub {
  fetch(request: Request): Promise<Response>
  publishLive(scopeId: string, messages: readonly LiveMessage[]): Promise<void>
  revokeLive(target: LiveRevocation): Promise<void>
}

/** The binding of the Durable Object class. */
export interface DurableLiveNamespace {
  idFromName(name: string): unknown
  get(id: never): unknown
}

export interface DurableLiveScopeOptions extends LiveUpgradePolicy, FrameworkErrorHandlerOptions, Pick<LiveHubOptions, "topics" | "limits" | "timings" | "telemetry" | "metrics"> {
  /** `this.ctx` of the Durable Object. */
  readonly ctx: DurableLiveState
  /** The binding of this same class, to check that a caller's scope belongs to this object. */
  readonly namespace: DurableLiveNamespace
  /**
   * The request headers kept with a socket, because the caller is resolved again from them after the object lost its memory. They
   * hold the caller's credentials, and are stored by the runtime with the socket until it closes. Default `cookie`, `authorization`
   * and `cf-connecting-ip`.
   */
  readonly keepHeaders?: readonly string[]
}

/** What the application's Durable Object class passes its own events to. */
export interface DurableLiveScope {
  /** Opens a socket. It does nothing else: no request, whatever its path, can publish or revoke. */
  fetch(request: Request): Promise<Response>
  webSocketMessage(socket: DurableWebSocket, message: string | ArrayBuffer): Promise<void>
  webSocketClose(socket: DurableWebSocket, code: number): Promise<void>
  webSocketError(socket: DurableWebSocket): Promise<void>
  alarm(): Promise<void>
  publishLive(scopeId: string, messages: readonly LiveMessage[]): Promise<void>
  revokeLive(target: LiveRevocation): Promise<void>
}

const TAG = "xonava.live"
const OPEN = 1
/** Attachments hold 16384 bytes; the rest is for the subscriptions. */
const MAX_KEPT_HEADER_BYTES = 8_192
const PING = '{"type":"ping"}'
const PONG = '{"type":"pong"}'

interface Attachment {
  readonly v: 1
  readonly id: string
  readonly url: string
  readonly headers: readonly (readonly [string, string])[]
  readonly state: LiveConnectionState
}

interface WorkersGlobals {
  readonly WebSocketPair?: new () => { readonly 0: unknown; readonly 1: DurableWebSocket }
  readonly WebSocketRequestResponsePair?: new (request: string, response: string) => unknown
}

function readAttachment(socket: DurableWebSocket): Attachment | undefined {
  const value = socket.deserializeAttachment() as Attachment | null
  return value?.v === 1 ? value : undefined
}

/**
 * The live connections of one scope, inside its Durable Object. Create it in the constructor: sockets that outlived the object's
 * memory are taken back there, and each is checked again before it receives or sends anything.
 */
export function createDurableLiveScope(options: DurableLiveScopeOptions): DurableLiveScope {
  const { ctx, namespace } = options
  const { WebSocketPair, WebSocketRequestResponsePair } = globalThis as WorkersGlobals
  if (!WebSocketPair || !WebSocketRequestResponsePair) throw new ConfigurationError("Durable live scope refused: this runtime has no WebSocketPair. Fix: create it inside a Durable Object on Cloudflare Workers.")
  const origins = validateUpgradePolicy(options)
  const keepHeaders = options.keepHeaders ?? ["cookie", "authorization", "cf-connecting-ip"]
  const answer = createFrameworkErrorHandler(options)
  const handles = new Map<string, LiveConnectionHandle>()
  // The bus only reaches this object's own hub. Timers would keep the object awake, so its alarm runs the checks instead. Without
  // jitter, connections checked together stay together and cost one wake-up.
  const bus = createInMemoryLiveBus()
  const hub = createLiveHub({
    bus, topics: options.topics, maintenance: "external", random: () => 0,
    ...(options.limits ? { limits: options.limits } : {}), ...(options.timings ? { timings: options.timings } : {}),
    ...(options.telemetry ? { telemetry: options.telemetry } : {}), ...(options.metrics ? { metrics: options.metrics } : {}),
  })

  const connectionOf = (socket: DurableWebSocket, kept: Pick<Attachment, "id" | "url" | "headers">): LiveConnection => ({
    send: (text) => socket.send(text),
    close: (code, reason) => { handles.delete(kept.id); socket.close(code, reason) },
    lastActivityAt: () => ctx.getWebSocketAutoResponseTimestamp(socket as never)?.getTime(),
    persist: (state) => { socket.serializeAttachment({ v: 1, ...kept, state } satisfies Attachment) },
  })
  const resolverOf = ({ url, headers }: Pick<Attachment, "url" | "headers">) =>
    (signal: AbortSignal) => options.resolveContext(new Request(url, { headers: headers as [string, string][], signal }))

  const scheduleAlarm = async (): Promise<void> => {
    const due = hub.nextMaintenanceAt()
    if (due === undefined) return
    const at = Math.max(due, Date.now() + 1_000)
    const current = await ctx.storage.getAlarm()
    if (current === null || current > at) await ctx.storage.setAlarm(at)
  }

  const restore = (socket: DurableWebSocket): void => {
    const kept = readAttachment(socket)
    // A socket accepted by an object that ended before it was opened, or by an incompatible release.
    if (!kept) return void socket.close(LIVE_CLOSE_CODES.checkFailed, "checkFailed")
    const { id, url, headers, state } = kept
    handles.set(id, hub.restore({ state, connection: connectionOf(socket, { id, url, headers }), resolveContext: resolverOf(kept) }))
  }

  ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG) as never)
  for (const socket of ctx.getWebSockets(TAG)) if (socket.readyState === OPEN) restore(socket)

  const handleOf = (socket: DurableWebSocket): LiveConnectionHandle | undefined => handles.get(readAttachment(socket)?.id ?? "")
  const forget = (socket: DurableWebSocket): void => {
    handleOf(socket)?.closed()
    handles.delete(readAttachment(socket)?.id ?? "")
  }

  return Object.freeze({
    async fetch(request: Request): Promise<Response> {
      try {
        assertLiveUpgrade(request, options, origins)
        const headers = keepHeaders.flatMap((name): [string, string][] => { const value = request.headers.get(name); return value === null ? [] : [[name, value]] })
        if (new TextEncoder().encode(JSON.stringify([request.url, headers])).length > MAX_KEPT_HEADER_BYTES) throw new ValidationError("The headers of a live connection are too large")
        const kept = { id: crypto.randomUUID(), url: request.url, headers }
        const admission = await hub.admit(resolverOf(kept))
        try {
          if (!ctx.id.equals(namespace.idFromName(admission.context.scopeId))) throw new ForbiddenError("The live connection belongs to another scope")
          const pair = new WebSocketPair()
          ctx.acceptWebSocket(pair[1] as never, [TAG])
          handles.set(kept.id, admission.open(connectionOf(pair[1], kept)))
          await scheduleAlarm()
          return new Response(null, { status: 101, webSocket: pair[0], headers: { "sec-websocket-protocol": LIVE_PROTOCOL } } as ResponseInit)
        } finally {
          // Without effect once the socket is open.
          admission.release()
        }
      } catch (error) {
        return answer(error)
      }
    },
    async webSocketMessage(socket: DurableWebSocket, message: string | ArrayBuffer): Promise<void> {
      await handleOf(socket)?.receive(message)
      await scheduleAlarm()
    },
    async webSocketClose(socket: DurableWebSocket, code: number): Promise<void> {
      forget(socket)
      // Completes the closing handshake where the runtime does not. 1005 and 1006 only describe a missing code and may not be sent.
      try { socket.close(code === 1005 || code === 1006 ? 1000 : code) } catch { /* already closed */ }
    },
    async webSocketError(socket: DurableWebSocket): Promise<void> { forget(socket) },
    async alarm(): Promise<void> {
      // A quarter ahead, so that connections opened at different times come to share one wake-up.
      try { await hub.maintain(hub.timings.recheckMs / 4) } finally { await scheduleAlarm() }
    },
    publishLive: (scopeId: string, messages: readonly LiveMessage[]) => bus.publish(scopeId, messages),
    revokeLive: (target: LiveRevocation) => hub.revoke(target),
  })
}

export interface DurableLiveClientOptions {
  readonly namespace: DurableLiveNamespace
}

function stubOf(namespace: DurableLiveNamespace, scopeId: string): DurableLiveStub {
  return namespace.get(namespace.idFromName(scopeId) as never) as DurableLiveStub
}

/**
 * The bus of the Worker, and of anything else that is not the object: it publishes to the Durable Object of the scope, and so do
 * the revocations of `revokeLiveConnections`. It cannot be subscribed to, because the object delivers to its own connections.
 */
export function createDurableLiveBus({ namespace }: DurableLiveClientOptions): LiveBus {
  return Object.freeze({
    async publish(scopeId: string, messages: readonly LiveMessage[], io?: IoContext): Promise<void> {
      const batch = validateLiveBatch(scopeId, messages)
      assertIoActive(io, systemClock)
      const signals: LiveMessage[] = []
      const revocations: LiveRevocation[] = []
      for (const message of batch) {
        const control = readLiveControl(scopeId, message)
        if (control?.kind === "revoke") revocations.push(control.target)
        // A gap is for the listeners of one process, and this bus has none.
        else if (!control) signals.push(message)
      }
      if (signals.length === 0 && revocations.length === 0) return
      const stub = stubOf(namespace, scopeId)
      await Promise.all([...(signals.length > 0 ? [stub.publishLive(scopeId, signals)] : []), ...revocations.map((target) => stub.revokeLive(target))])
    },
    async subscribe(): Promise<() => Promise<void>> {
      throw new ConfigurationError("Durable live bus refused: it cannot be subscribed to, because each Durable Object delivers to its own connections. Fix: open connections with createLiveUpgradeForwarder.")
    },
  })
}

/**
 * The Worker's half of opening a connection. It refuses what the policy refuses, resolves the caller to learn the scope, and passes
 * the request to the Durable Object of that scope, which checks everything again: the object trusts no request.
 */
export function createLiveUpgradeForwarder(options: DurableLiveClientOptions & LiveUpgradePolicy & FrameworkErrorHandlerOptions): (request: Request) => Promise<Response> {
  const origins = validateUpgradePolicy(options)
  const answer = createFrameworkErrorHandler(options)
  return async (request) => {
    try {
      assertLiveUpgrade(request, options, origins)
      const { scopeId } = await options.resolveContext(request)
      return await stubOf(options.namespace, scopeId).fetch(request)
    } catch (error) {
      return answer(error)
    }
  }
}
