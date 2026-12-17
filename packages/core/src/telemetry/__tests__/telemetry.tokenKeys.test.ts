import { describe, expect, it } from "vitest"
import { boundedTelemetryAttributes, isSensitiveTelemetryKey, SENSITIVE_TELEMETRY_KEY_PATTERNS, SENSITIVE_TELEMETRY_KEY_SEGMENTS, TELEMETRY_REDACTED, TELEMETRY_TOKEN_COUNT_WORDS } from "../telemetry"

/** The behaviour before token-count keys were exempted, as an oracle: every key it redacted must still be redacted unless count-like. */
function previousIsSensitive(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[\s_.-]/g, "")
  if (SENSITIVE_TELEMETRY_KEY_PATTERNS.some((pattern) => normalized.includes(pattern))) return true
  const segments = key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").toLowerCase().split(/[\s_.-]+/)
  return segments.some((segment) => SENSITIVE_TELEMETRY_KEY_SEGMENTS.includes(segment))
}

const SECRET_KEYS = [
  "token", "Token", "TOKEN", "tokens", "accessToken", "access_token", "refresh_token", "refreshToken", "idToken", "id_token", "csrfToken", "csrf-token", "x-api-token",
  "X-Auth-Token", "bearerToken", "claimToken", "sessionToken", "apiToken", "authToken", "userToken", "tokenValue", "tokenHash", "tokenSecret", "tokenId", "tokenizer",
  "resetToken", "inviteToken", "pushToken", "deviceTokens", "accesstoken", "csrftoken", "maxtokens", "tokencount", "my.token", "my token", "tokenX", "TOKENS",
  // a count word beside a credential word, or inside a longer word, is not a count
  "maxTokenValue", "tokenCountValue", "tokensUsedRaw", "tokenIdCount", "tokenizerCount", "tokensecret", "totalTokenizer", "countTokenHash", "limitTokens_secret", "secretTokens", "sessionTokenCount",
  "passwordTokenCount", "maxAuthTokens", "otpTokensUsed", "jwtTokenLimit", "bearerTokensTotal", "authorizationTokens", "cookieTokenCount",
  // fragments other than token are unchanged
  "password", "clientSecret", "apiKey", "Authorization", "cookie", "sessionId", "jwt", "signature", "authHeader", "userOTP",
]

const COUNT_KEYS = [
  "maxTokens", "max_tokens", "max-tokens", "MaxTokens", "MAX_TOKENS", "tokenCount", "token_count", "tokensUsed", "tokens_used", "totalTokens", "total_tokens", "inputTokens", "outputTokens",
  "promptTokens", "completionTokens", "cachedTokens", "reasoningTokens", "tokenLimit", "token.limit", "tokensRemaining", "tokenBudget", "numTokens", "minTokens", "accessTokenCount", "gen_ai.usage.input_tokens", "gen_ai.usage.output_tokens", "tokenUsage", "maxToken",
  "llm.max.tokens", "usage tokens total",
]

describe("telemetry token keys", () => {
  it.each(SECRET_KEYS)("redacts %s, with any value type", (key) => {
    expect(isSensitiveTelemetryKey(key)).toBe(true)
    const output = boundedTelemetryAttributes("m", { [key]: "abc", ["n_" + key]: 5, ["b_" + key]: true })
    expect(output[key]).toBe(TELEMETRY_REDACTED)
    expect(output["n_" + key]).toBe(TELEMETRY_REDACTED)
    expect(output["b_" + key]).toBe(TELEMETRY_REDACTED)
  })

  it.each(COUNT_KEYS)("keeps the number under %s, but redacts any other value type", (key) => {
    expect(isSensitiveTelemetryKey(key)).toBe(false)
    const output = boundedTelemetryAttributes("m", { [key]: 4096 })
    expect(output[key]).toBe(4096)
    for (const value of ["abc", "4096", true, new Date(0)]) expect(boundedTelemetryAttributes("m", { [key]: value })[key]).toBe(TELEMETRY_REDACTED)
    expect(boundedTelemetryAttributes("m", { [key]: { nested: 1 } })[key]).toBeUndefined()
  })

  it("only count keys stopped being redacted relative to the previous behaviour", () => {
    const words = ["token", "tokens", "Tokens", "max", "Max", "count", "Count", "used", "total", "secret", "access", "auth", "otp", "session", "x", "api", "id", "csrf", "bearer", "limit", "tokenizer", "Token"]
    const separators = ["", "_", "-", ".", " "]
    let state = 11
    const random = (n: number) => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return Math.floor((state / 2 ** 32) * n) }
    const stopped = new Set<string>()
    for (let run = 0; run < 30_000; run += 1) {
      const parts = Array.from({ length: 1 + random(4) }, () => words[random(words.length)]!)
      let key = parts[0]!
      for (const part of parts.slice(1)) key += separators[random(separators.length)]! + part
      if (previousIsSensitive(key) && !isSensitiveTelemetryKey(key)) stopped.add(key)
      // never newly redacts
      if (!previousIsSensitive(key)) expect(isSensitiveTelemetryKey(key), key).toBe(false)
    }
    expect(stopped.size).toBeGreaterThan(0)
    for (const key of stopped) {
      const lower = key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[\s_.-]+/)
      expect(lower.filter((word) => word.includes("token")).every((word) => word === "token" || word === "tokens"), key).toBe(true)
      expect(lower.some((word) => TELEMETRY_TOKEN_COUNT_WORDS.includes(word)), key).toBe(true)
      for (const word of lower) expect(["secret", "auth", "otp", "session"].includes(word), key).toBe(false)
    }
  })

  it("survives a spread copy and a JSON round trip of the data", () => {
    const data = { maxTokens: 10, accessToken: "a", tokenCount: 3 }
    for (const copy of [{ ...data }, JSON.parse(JSON.stringify(data)) as typeof data, Object.assign(Object.create(null) as typeof data, data)]) {
      expect(boundedTelemetryAttributes("m", copy)).toMatchObject({ maxTokens: 10, accessToken: TELEMETRY_REDACTED, tokenCount: 3 })
    }
  })

  it("is not fooled by non-string keys and lookalike unicode", () => {
    expect(isSensitiveTelemetryKey({ toString: () => "accessToken" } as never)).toBe(true)
    expect(isSensitiveTelemetryKey({ toString: () => "maxTokens" } as never)).toBe(false)
    expect(isSensitiveTelemetryKey("max Tokens\u200b")).toBe(true)
    expect(isSensitiveTelemetryKey("maxTokens\u200b")).toBe(true)
  })

  it("exposes frozen count words", () => {
    expect(Object.isFrozen(TELEMETRY_TOKEN_COUNT_WORDS)).toBe(true)
    expect(TELEMETRY_TOKEN_COUNT_WORDS).not.toContain("token")
    expect(TELEMETRY_TOKEN_COUNT_WORDS).not.toContain("secret")
  })
})
