/** The WebSocket subprotocol both sides must name. A change that an older side could misread gets a new version. */
export const LIVE_PROTOCOL = "xonava.live.v1"

export const MAX_LIVE_SUBSCRIPTION_ID_LENGTH = 64

/** Why the server closed a connection. The codes are part of the protocol (docs/spec/live.md). */
export const LIVE_CLOSE_CODES = Object.freeze({
  /** The server is stopping. Connect again. */
  shutdown: 1001,
  /** A message that is not text, not valid JSON or not in the protocol. A client defect: do not retry unchanged. */
  protocolError: 4400,
  /** The caller's access ended, was revoked or belongs to someone else now. Sign in again before connecting. */
  accessEnded: 4401,
  /** Nothing was received for the idle time. Connect again. */
  idle: 4408,
  /** One message was larger than the limit. */
  messageTooLarge: 4413,
  /** More messages than the rate allows. Connect again after a wait. */
  rateExceeded: 4429,
  /** The client read too slowly. Connect again and read everything again. */
  slowClient: 4430,
  /** The server could not check the caller's access, so it did not keep the connection. Connect again after a wait. */
  checkFailed: 4503,
} as const)

export type LiveCloseReason = keyof typeof LIVE_CLOSE_CODES

export type LiveClientFrame =
  | { readonly type: "subscribe"; readonly sub: string; readonly topic: string; readonly params: Readonly<Record<string, unknown>> }
  | { readonly type: "unsubscribe"; readonly sub: string }
  | { readonly type: "ping" }

export type LiveServerFrame =
  | { readonly type: "ready"; readonly idleMs: number }
  | { readonly type: "subscribed"; readonly sub: string }
  /** `denied` stands for an unknown topic, invalid parameters and a missing permission alike. */
  | { readonly type: "refused"; readonly sub: string; readonly reason: "denied" | "limit" }
  | { readonly type: "signal"; readonly sub: string; readonly kind: string; readonly id?: string }
  | { readonly type: "ended"; readonly sub: string }
  /** Signals may have been lost: read everything again. */
  | { readonly type: "gap" }
  | { readonly type: "pong" }

const FRAME_FIELDS: Readonly<Record<LiveClientFrame["type"], readonly string[]>> = {
  subscribe: ["type", "sub", "topic", "params"],
  unsubscribe: ["type", "sub"],
  ping: ["type"],
}
const SUBSCRIPTION_ID = /^[A-Za-z0-9_.:-]+$/

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

/** Reads one client message. Undefined for anything that is not exactly a message of the protocol, unknown fields included. */
export function parseLiveClientFrame(text: string): LiveClientFrame | undefined {
  let value: unknown
  try { value = JSON.parse(text) } catch { return undefined }
  if (!record(value) || typeof value.type !== "string" || !Object.hasOwn(FRAME_FIELDS, value.type)) return undefined
  const fields = FRAME_FIELDS[value.type as LiveClientFrame["type"]]
  if (Object.keys(value).length !== fields.length || !fields.every((field) => Object.hasOwn(value, field))) return undefined
  if (value.type === "ping") return { type: "ping" }
  const sub = value.sub
  if (typeof sub !== "string" || sub.length > MAX_LIVE_SUBSCRIPTION_ID_LENGTH || !SUBSCRIPTION_ID.test(sub)) return undefined
  if (value.type === "unsubscribe") return { type: "unsubscribe", sub }
  if (typeof value.topic !== "string" || !record(value.params)) return undefined
  return { type: "subscribe", sub, topic: value.topic, params: value.params }
}

export function encodeLiveServerFrame(frame: LiveServerFrame): string {
  return JSON.stringify(frame)
}
