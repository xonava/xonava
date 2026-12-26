/**
 * Live connections on Node, over the optional peer `ws` (docs/guides/live-updates.md). This module translates sockets; who may
 * connect, what they receive and when they are closed is decided by the hub of `@xonava/core/live`.
 */
import { STATUS_CODES, type IncomingMessage, type Server } from "node:http"
import type { Duplex } from "node:stream"
import { WebSocketServer, type WebSocket } from "ws"
import { ConfigurationError, NotFoundError } from "@xonava/core/domain"
import type { ShutdownCoordinator } from "@xonava/core/execution"
import { LIVE_PROTOCOL, type LiveAdmission, type LiveHub } from "@xonava/core/live"
import { createFrameworkErrorHandler, type FrameworkErrorHandlerOptions } from "../http/handleFrameworkCoreError"
import { nodeRequest, validateNodeOptions } from "../http/nodeAdapter"
import { assertLiveUpgrade, validateUpgradePolicy, type LiveUpgradePolicy } from "../live-shared/upgradeRequest"

export type { LiveUpgradePolicy } from "../live-shared/upgradeRequest"

const DEFAULT_CLOSE_TIMEOUT_MS = 5_000

export interface NodeLiveOptions extends LiveUpgradePolicy, FrameworkErrorHandlerOptions {
  /** The hub of this process. It belongs to this endpoint: closing the endpoint closes it. */
  readonly hub: LiveHub
  /** The path clients connect to, for example `/live`. */
  readonly path: string
  /** Public HTTP(S) origin of this server, used to build the request URL. Host headers are never trusted for it. */
  readonly origin: string
  /** How long a client has to answer a close before its socket is destroyed. Default 5000. */
  readonly closeTimeoutMs?: number
}

export interface NodeLiveEndpoint {
  /** Answers `upgrade` events of the server for `path`. Another path is left to other listeners, or answered 404 without one. */
  attach(server: Server): void
  /** For an application with its own `upgrade` routing. Never rejects. */
  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void>
  /**
   * Closes the connections with the shutdown: at the stop stage every client is told to connect elsewhere, and at the drain deadline
   * the sockets still open are destroyed. Register it next to `registerHttpServer`, whose server cannot finish while sockets are open.
   */
  register(shutdown: ShutdownCoordinator, name?: string): void
  /** Refuses new connections and closes the open ones. Resolves when every socket is closed. */
  close(): Promise<void>
}

/** WebSocket control frames (ping, pong) a client may send in 10 seconds. They pass the hub by, so they are counted here. */
const MAX_CONTROL_FRAMES_PER_10S = 100

export function createNodeLiveEndpoint(options: NodeLiveOptions): NodeLiveEndpoint {
  const { hub, path } = options
  const origins = validateUpgradePolicy(options)
  const { origin } = validateNodeOptions({ origin: options.origin })
  const closeTimeoutMs = options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS
  if (typeof path !== "string" || !/^\/[^?#]*$/.test(path)) throw new ConfigurationError("Live endpoint refused: path must start with / and have no query or fragment. Fix: pass for example \"/live\".")
  if (!Number.isSafeInteger(closeTimeoutMs) || closeTimeoutMs < 1 || closeTimeoutMs > 600_000) throw new ConfigurationError("Live endpoint refused: closeTimeoutMs must be a whole number from 1 to 600000. Fix: pass a valid closeTimeoutMs, or remove it.")
  const answer = createFrameworkErrorHandler(options)
  const sockets = new Set<WebSocket>()
  let drained: (() => void) | undefined
  const server = new WebSocketServer({
    noServer: true, clientTracking: false, perMessageDeflate: false, autoPong: false,
    maxPayload: hub.limits.maxInboundBytes, handleProtocols: () => LIVE_PROTOCOL, closeTimeout: closeTimeoutMs,
  } as ConstructorParameters<typeof WebSocketServer>[0])

  const refuse = async (socket: Duplex, error: unknown): Promise<void> => {
    const response = answer(error)
    const body = Buffer.from(await response.arrayBuffer())
    if (!socket.writable) return void socket.destroy()
    const headers = [...response.headers].map(([name, value]) => `${name}: ${value}\r\n`).join("")
    socket.end(Buffer.concat([Buffer.from(`HTTP/1.1 ${response.status} ${STATUS_CODES[response.status] ?? ""}\r\n${headers}connection: close\r\ncontent-length: ${body.length}\r\n\r\n`), body]))
  }

  const accept = (admission: LiveAdmission, ws: WebSocket): void => {
    sockets.add(ws)
    const handle = admission.open({
      send: (text) => ws.send(text, () => { /* a failed send is followed by `close` */ }),
      close: (code, reason) => ws.close(code, reason),
      bufferedAmount: () => ws.bufferedAmount,
    })
    let windowEnd = 0
    let controls = 0
    const control = (): boolean => {
      const now = performance.now()
      if (now >= windowEnd) { windowEnd = now + 10_000; controls = 0 }
      if (++controls <= MAX_CONTROL_FRAMES_PER_10S) return true
      ws.terminate()
      return false
    }
    ws.on("message", (data, isBinary) => { void handle.receive(isBinary ? data : (data as Buffer).toString("utf8")) })
    ws.on("ping", (data) => { if (control() && ws.bufferedAmount <= hub.limits.maxOutboundBytes) ws.pong(data, undefined, () => undefined) })
    ws.on("pong", control)
    // `close` always follows an error, a message above maxPayload (closed with 1009) included.
    ws.on("error", () => undefined)
    ws.on("close", () => {
      handle.closed()
      sockets.delete(ws)
      if (sockets.size === 0) drained?.()
    })
  }

  const handleUpgrade = async (raw: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> => {
    // An unhandled socket error would end the process.
    const ignore = (): void => undefined
    socket.on("error", ignore)
    try {
      const target = raw.url ?? "/"
      // Only what a recheck needs is kept, not the request object.
      const kept = { rawHeaders: raw.rawHeaders, method: raw.method, socket: { remoteAddress: raw.socket.remoteAddress } } as unknown as IncomingMessage
      const requestWith = (signal: AbortSignal): Request => nodeRequest(kept, target, origin, undefined, signal)
      assertLiveUpgrade(requestWith(new AbortController().signal), options, origins)
      const admission = await hub.admit((signal) => options.resolveContext(requestWith(signal)))
      if (socket.destroyed) return admission.release()
      let opened = false
      try {
        server.handleUpgrade(raw, socket, head, (ws) => { opened = true; accept(admission, ws) })
      } finally {
        // The handshake was invalid (ws has answered it), so there is no socket.
        if (!opened) admission.release()
      }
      socket.off("error", ignore)
    } catch (error) {
      await refuse(socket, error)
    }
  }

  let closing: Promise<void> | undefined
  const close = (): Promise<void> => closing ??= (async () => {
    await hub.close()
    if (sockets.size > 0) await new Promise<void>((resolve) => { drained = resolve })
  })()

  return Object.freeze({
    attach(http: Server) {
      http.on("upgrade", (request, socket, head) => {
        if (request.url?.split("?", 1)[0] === path) void handleUpgrade(request, socket, head)
        else if (http.listenerCount("upgrade") === 1) {
          socket.on("error", () => undefined)
          void refuse(socket, new NotFoundError())
        }
      })
    },
    handleUpgrade,
    register(shutdown: ShutdownCoordinator, name = "live") {
      shutdown.register(name, { stop: close, force: () => { for (const ws of sockets) ws.terminate() } })
    },
    close,
  })
}
