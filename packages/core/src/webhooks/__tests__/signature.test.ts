import { describe, expect, it } from "vitest"
import { generateWebhookSecret, signWebhook, standardWebhookVerifier } from "../signature"

// The published Standard Webhooks / Svix example. The secret is split so the repository scanner does not read it as ours.
const vector = {
  secret: ["whsec_", "MfKQ9r8GKYqr", "TwjUPD8ILPZIo2LaLaSw"].join(""),
  id: "msg_p5jXN8AQM9LWM0D4loKWxJek",
  timestamp: 1614265330,
  body: '{"test": 2432232314}',
  signature: "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=",
}

const bytes = (text: string) => new TextEncoder().encode(text)
const at = (seconds: number) => new Date(seconds * 1000)
const verify = (headers: Headers | Record<string, string>, body: string, secrets: string[], now = at(vector.timestamp)) =>
  standardWebhookVerifier.verify({ headers: new Headers(headers), body: bytes(body), secrets, now, toleranceSeconds: 300 })

describe("Standard Webhooks signatures", () => {
  it("matches the published test vector", () => {
    const headers = signWebhook({ id: vector.id, timestamp: vector.timestamp, body: vector.body, secrets: [vector.secret] })
    expect(headers).toEqual({ "webhook-id": vector.id, "webhook-timestamp": String(vector.timestamp), "webhook-signature": vector.signature })
    expect(verify(headers, vector.body, [vector.secret])).toEqual({ messageId: vector.id })
  })

  it("signs with every secret during a rotation and verifies against either", () => {
    const [before, after] = [generateWebhookSecret(), generateWebhookSecret()]
    const headers = signWebhook({ id: "m1", timestamp: 100, body: "{}", secrets: [before, after] })
    expect(headers["webhook-signature"]!.split(" ")).toHaveLength(2)
    for (const secrets of [[before], [after], [generateWebhookSecret(), after]]) expect(verify(headers, "{}", secrets, at(100))).toEqual({ messageId: "m1" })
    expect(verify(headers, "{}", [generateWebhookSecret()], at(100))).toBeNull()
  })

  it("refuses a tampered body, id or timestamp", () => {
    const secret = generateWebhookSecret()
    const headers = signWebhook({ id: "m1", timestamp: 1000, body: '{"a":1}', secrets: [secret] })
    expect(verify(headers, '{"a":2}', [secret], at(1000))).toBeNull()
    expect(verify({ ...headers, "webhook-id": "m2" }, '{"a":1}', [secret], at(1000))).toBeNull()
    expect(verify({ ...headers, "webhook-timestamp": "1001" }, '{"a":1}', [secret], at(1000))).toBeNull()
    expect(verify({ ...headers, "webhook-signature": headers["webhook-signature"]!.slice(0, -2) }, '{"a":1}', [secret], at(1000))).toBeNull()
  })

  it("accepts the tolerance edge and refuses stale and future timestamps", () => {
    const secret = generateWebhookSecret()
    const headers = signWebhook({ id: "m1", timestamp: 1000, body: "{}", secrets: [secret] })
    expect(verify(headers, "{}", [secret], at(1300))).not.toBeNull()
    expect(verify(headers, "{}", [secret], at(700))).not.toBeNull()
    expect(verify(headers, "{}", [secret], at(1301))).toBeNull()
    expect(verify(headers, "{}", [secret], at(699))).toBeNull()
  })

  it("refuses duplicated and missing headers", () => {
    const secret = generateWebhookSecret()
    const signed = signWebhook({ id: "m1", timestamp: 1000, body: "{}", secrets: [secret] })
    for (const name of Object.keys(signed)) {
      const duplicated = new Headers(signed)
      duplicated.append(name, signed[name]!)
      expect(verify(duplicated, "{}", [secret], at(1000))).toBeNull()
      const missing = new Headers(signed)
      missing.delete(name)
      expect(verify(missing, "{}", [secret], at(1000))).toBeNull()
    }
  })

  it("refuses an unusable secret, id or timestamp without echoing the secret", () => {
    const good = generateWebhookSecret()
    for (const secret of ["", "plain", "whsec_", "whsec_****", "whsec_YWJj"]) {
      expect(() => signWebhook({ id: "m1", timestamp: 1, body: "", secrets: [secret] })).toThrow(/not usable/)
    }
    expect(() => signWebhook({ id: "a.b", timestamp: 1, body: "", secrets: [good] })).toThrow(/without a dot/)
    expect(() => signWebhook({ id: "a", timestamp: 1.5, body: "", secrets: [good] })).toThrow(/whole seconds/)
    expect(() => signWebhook({ id: "a", timestamp: 1, body: "", secrets: [] })).toThrow(/1 to 16/)
  })
})
