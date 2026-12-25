import { describe, expect, it } from "vitest"
import { assertLiveUpgrade, validateUpgradePolicy, type LiveUpgradePolicy } from "../upgradeRequest"

const policy = (given: Partial<LiveUpgradePolicy> = {}): LiveUpgradePolicy => ({ allowedOrigins: ["https://app.example.com", "http://localhost:5173"], resolveContext: () => Promise.reject(new Error("not used")), ...given })
const good = { origin: "https://app.example.com", upgrade: "websocket", "sec-websocket-protocol": "xonava.live.v1" }
const check = (headers: Record<string, string | undefined> = {}, given: Partial<LiveUpgradePolicy> = {}, url = "https://api.example.com/live", method = "GET") => {
  const kept = Object.entries({ ...good, ...headers }).filter((entry): entry is [string, string] => entry[1] !== undefined)
  assertLiveUpgrade(new Request(url, { headers: kept, method }), policy(given), validateUpgradePolicy(policy(given)))
}

describe("live upgrade policy", () => {
  it.each(["*", "app.example.com", "https://app.example.com/", "https://app.example.com/live", "https://*.example.com/", "https://APP.example.com", "https://app.example.com:443", "null", "", "file://", "ftp://a.example"])("refuses the origin %j in the list", (origin) => {
    expect(() => validateUpgradePolicy(policy({ allowedOrigins: [origin] }))).toThrow("not an exact origin")
  })
  it("needs a list and a resolver", () => {
    expect(() => validateUpgradePolicy(policy({ allowedOrigins: undefined as never }))).toThrow("allowedOrigins is missing")
    expect(() => validateUpgradePolicy(policy({ resolveContext: undefined as never }))).toThrow("no resolveContext")
    expect(validateUpgradePolicy(policy()).size).toBe(2)
  })
  it("accepts a listed origin, and the protocol among others", () => {
    expect(() => check()).not.toThrow(); expect(() => check({ origin: "http://localhost:5173", upgrade: "WebSocket", "sec-websocket-protocol": "other, xonava.live.v1" })).not.toThrow()
  })
  it.each(["https://evil.example", "http://app.example.com", "https://app.example.com:8443", "https://app.example.com.evil.example", "null", ""])("refuses the origin %j", (origin) => {
    expect(() => check({ origin })).toThrow("origin may not")
    expect(() => check({ origin }, { allowMissingOrigin: true })).toThrow("origin may not")
  })
  it("refuses a missing origin unless the application admits it", () => {
    expect(() => check({ origin: undefined })).toThrow("origin may not")
    expect(() => check({ origin: undefined }, { allowMissingOrigin: "yes" as never })).toThrow("origin may not")
    expect(() => check({ origin: undefined }, { allowMissingOrigin: true })).not.toThrow()
  })
  it("refuses a request that is not a socket request of this protocol, or has a query string", () => {
    expect(() => check({ upgrade: undefined })).toThrow("Expected a WebSocket request"); expect(() => check({ upgrade: "h2c" })).toThrow("Expected a WebSocket request")
    expect(() => check({}, {}, undefined, "POST")).toThrow("Expected a WebSocket request")
    expect(() => check({ "sec-websocket-protocol": undefined })).toThrow("subprotocol"); expect(() => check({ "sec-websocket-protocol": "xonava.live.v2" })).toThrow("subprotocol")
    expect(() => check({}, {}, "https://api.example.com/live?token=x")).toThrow("no query string"); expect(() => check({}, {}, "https://api.example.com/live?")).toThrow("no query string")
  })
})
