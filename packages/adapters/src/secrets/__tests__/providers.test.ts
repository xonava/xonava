import { inspect } from "node:util"
import { afterEach, describe, expect, it, vi } from "vitest"
import { CancelledError, ConfigurationError, NotFoundError, TimeoutError, UnavailableError, ValidationError } from "@xonava/core/domain"
import { secretReference, type SecretProvider, type SecretReference } from "@xonava/core/secrets"
import { createAwsSecretsManagerProvider, type AwsSecretsManagerProviderOptions } from "../awsSecretsManager"
import { createEnvSecretProvider, type EnvSecretProviderOptions } from "../env"
import type { SecretFetch } from "../http"
import { createSecretValue } from "../secretValue"
import { createVaultSecretProvider, type VaultSecretProviderOptions } from "../vault"
import { echoingFailure, fakeServer, MARKER, reply, type FakeServer, type Handler } from "./fakes"

const servers: FakeServer[] = []
const serve = async (handler: Handler): Promise<FakeServer> => { const server = await fakeServer(handler); servers.push(server); return server }
afterEach(async () => { await Promise.all(servers.splice(0).map((server) => server.close())) })

const refusal = async (work: Promise<unknown>): Promise<Error> => {
  try { await work } catch (error) {
    const written = [String(error), (error as Error).stack, inspect(error, { depth: 12, showHidden: true }), JSON.stringify(error), inspect((error as { details?: unknown }).details), inspect((error as Error).cause)].join("\n")
    expect(written).not.toContain(MARKER)
    return error as Error
  }
  throw new Error("expected a refusal")
}

const vault = (address: string, extra: Partial<VaultSecretProviderOptions> = {}) =>
  createVaultSecretProvider({ address, token: MARKER, allowInsecureLocalhost: true, ...extra })
const aws = (endpoint: string, extra: Partial<AwsSecretsManagerProviderOptions> = {}) =>
  createAwsSecretsManagerProvider({ region: "eu-west-1", endpoint, allowInsecureLocalhost: true, credentials: { accessKeyId: "wf-id", secretAccessKey: MARKER }, ...extra })
const v = (key = "app", version?: string) => secretReference("vault", key, version)
const a = (key = "app", version?: string) => secretReference("aws-secrets-manager", key, version)
const kv = (data: unknown, version: unknown = 1) => ({ data: { data, metadata: { version } } })

describe("secret values", () => {
  it("keeps the value out of every rendering and drops it on dispose", () => {
    const bytes = new TextEncoder().encode(MARKER)
    const secret = createSecretValue({ value: bytes, version: "3", expiresAt: new Date(4_000_000_000_000) })
    bytes.fill(0)
    const held = secret.value as Uint8Array
    expect(new TextDecoder().decode(held)).toBe(MARKER)
    expect(JSON.parse(JSON.stringify(secret))).toEqual({ version: "3", expiresAt: "2096-10-02T07:06:40.000Z" })
    expect(inspect(secret, { showHidden: true, depth: 5 })).not.toContain("119, 102")
    expect(Object.isFrozen(secret)).toBe(true)
    secret.dispose!()
    expect(held.every((byte) => byte === 0)).toBe(true)
    expect(() => secret.value).toThrow(ValidationError)
    const text = createSecretValue({ value: MARKER })
    expect("version" in text).toBe(false)
    expect("expiresAt" in text).toBe(false)
    expect(inspect(text, { showHidden: true })).not.toContain(MARKER)
    text.dispose!()
    expect(() => text.value).toThrow("disposed")
  })

  it("refuses a malformed value, expiry or version", () => {
    for (const input of [undefined, {}, { value: 5 }, { value: "x", expiresAt: new Date(Number.NaN) }, { value: "x", expiresAt: 5 }, { value: "x", version: " " }, { value: "x", version: 2 }]) {
      expect(() => createSecretValue(input as never)).toThrow(ValidationError)
    }
  })
})

describe("environment provider", () => {
  const make = (extra: Partial<EnvSecretProviderOptions> = {}) => createEnvSecretProvider({ source: { A: MARKER, B: "not-base64!", KV: { get: 1 }, EMPTY: "" }, keys: { a: "A" }, ...extra })
  const e = (key: string, version?: string) => secretReference("env", key, version)

  it("exposes only listed keys, and copies the list", async () => {
    const keys: Record<string, string> = { a: "A" }
    const provider = make({ keys })
    keys.b = "B"
    for (const key of ["b", "B", "A", "__proto__", "toString", "constructor"]) expect(await refusal(provider.resolve(e(key)))).toBeInstanceOf(NotFoundError)
    expect((await provider.resolve(e("a"))).value).toBe(MARKER)
  })

  it("treats an empty variable, an unknown version and a binding as no secret", async () => {
    const provider = make({ keys: { empty: "EMPTY", binding: "KV", a: "A" } })
    expect(await refusal(provider.resolve(e("empty")))).toBeInstanceOf(NotFoundError)
    expect(await refusal(provider.resolve(e("a", "1")))).toBeInstanceOf(NotFoundError)
    expect(await refusal(provider.resolve(e("binding")))).toBeInstanceOf(ConfigurationError)
  })

  it("decodes strict base64 only, ignoring surrounding white space", async () => {
    const source = { OK: " AAEC\n", PAD: "AA==", BAD: MARKER.replaceAll("-", "!"), SHORT: "AAE", URL: "ab-_" }
    const provider = createEnvSecretProvider({ source, keys: Object.fromEntries(Object.keys(source).map((name) => [name, { variable: name, encoding: "base64" as const }])) })
    expect(Array.from((await provider.resolve(e("OK"))).value as Uint8Array)).toEqual([0, 1, 2])
    expect(Array.from((await provider.resolve(e("PAD"))).value as Uint8Array)).toEqual([0])
    for (const key of ["BAD", "SHORT", "URL"]) expect(await refusal(provider.resolve(e(key)))).toBeInstanceOf(ConfigurationError)
    expect(await refusal(createEnvSecretProvider({ source: { S: "   " }, keys: { s: { variable: "S", encoding: "base64" } } }).resolve(e("s")))).toBeInstanceOf(ConfigurationError)
  })

  it.each([
    5, null, "", { variable: "" }, { variable: 5 }, { variable: "A", encoding: "hex" }, { variable: "A", current: "1" },
    { current: "1" }, { current: "1", versions: null }, { current: "1", versions: "A" }, { current: "2", versions: { "1": "A" } },
    { current: "1", versions: { "1": "" } }, { current: "1", versions: { "1": "A", " ": "A" } }, { current: "1", variable: "A", versions: { "1": "A" } },
    { current: 1, versions: { "1": "A" } },
  ])("refuses the declaration %j", (entry) => {
    expect(() => make({ keys: { a: entry as never } })).toThrow(ConfigurationError)
  })

  it("refuses a missing source, key list or bad name", () => {
    for (const options of [undefined, { keys: {} }, { source: null, keys: {} }, { source: "x", keys: {} }, { source: {} }, { source: {}, keys: null }, { source: {}, keys: {}, name: "a b" }, { source: {}, keys: {}, name: 5 }]) {
      expect(() => createEnvSecretProvider(options as never)).toThrow(ConfigurationError)
    }
  })

  it("answers under its own name", async () => {
    expect((await make({ name: "bindings" }).resolve(secretReference("bindings", "a"))).value).toBe(MARKER)
  })
})

describe("vault transport", () => {
  it("requires https, except a loopback development server that is explicitly allowed", () => {
    for (const address of ["http://vault.example.com", "http://127.0.0.1:8200", "ftp://localhost", "nonsense", undefined, "https://user@vault.example.com", "https://:pw@vault.example.com", "https://vault.example.com?x=1", "https://vault.example.com#x"]) {
      expect(() => createVaultSecretProvider({ address: address as string, token: "wf-token" })).toThrow(ConfigurationError)
    }
    expect(() => createVaultSecretProvider({ address: "http://vault.internal", token: "wf-token", allowInsecureLocalhost: true })).toThrow("https")
    expect(() => createVaultSecretProvider({ address: "ftp://localhost", token: "wf-token", allowInsecureLocalhost: true })).toThrow("https")
    for (const address of ["http://localhost:8200", "http://127.0.0.1:8200", "http://[::1]:8200"]) expect(() => vault(address)).not.toThrow()
    expect(() => createVaultSecretProvider({ address: "https://vault.example.com", token: "wf-token" })).not.toThrow()
  })

  it("does not follow a redirect, so the token reaches no other host", async () => {
    const target = await serve((_, response) => reply(response, 200, kv({ value: "wf-other" })))
    for (const status of [301, 302, 307, 308]) {
      const server = await serve((_, response) => { response.writeHead(status, { location: `${target.url}/${MARKER}` }); response.end(MARKER) })
      expect((await refusal(vault(server.url).resolve(v()))).message).toContain("redirect")
    }
    expect(target.seen).toHaveLength(0)
  })

  it("refuses a redirected or opaque response from a replaced fetch", async () => {
    for (const shape of [{ type: "opaqueredirect", status: 0 }, { redirected: true, status: 200 }]) {
      const fetch: SecretFetch = async () => ({ body: null, headers: new Headers(), type: "basic", redirected: false, ...shape }) as unknown as Response
      expect(await refusal(vault("https://vault.example.com", { fetch }).resolve(v()))).toBeInstanceOf(ConfigurationError)
    }
  })

  it("bounds the response size, declared or streamed", async () => {
    const body = JSON.stringify(kv({ value: MARKER }))
    const declared = await serve((_, response) => { response.writeHead(200, { "content-length": String(Buffer.byteLength(body)) }); response.end(body) })
    const streamed = await serve((_, response) => { response.writeHead(200); response.write(body.slice(0, 20)); response.end(body.slice(20)) })
    for (const server of [declared, streamed]) {
      expect((await refusal(vault(server.url, { maxResponseBytes: body.length - 1 }).resolve(v()))).message).toContain("maxResponseBytes")
      expect((await vault(server.url, { maxResponseBytes: body.length }).resolve(v())).value).toBe(MARKER)
    }
  })

  it("decodes a body split inside a character", async () => {
    const body = Buffer.from(JSON.stringify(kv({ value: "é€" })))
    const at = body.indexOf(0xc3) + 1
    const server = await serve((_, response) => { response.writeHead(200); response.write(body.subarray(0, at)); setTimeout(() => response.end(body.subarray(at)), 10) })
    expect((await vault(server.url).resolve(v())).value).toBe("é€")
  })

  it("bounds time by timeout, deadline and signal, body included", async () => {
    const silent = await serve(() => {})
    const halfway = await serve((_, response) => { response.writeHead(200); response.write("{") })
    for (const server of [silent, halfway]) {
      expect(await refusal(vault(server.url, { timeoutMs: 30 }).resolve(v()))).toBeInstanceOf(TimeoutError)
      expect(await refusal(vault(server.url).resolve(v(), { deadline: Date.now() + 30 }))).toBeInstanceOf(TimeoutError)
      const controller = new AbortController()
      setTimeout(() => controller.abort(), 30)
      expect(await refusal(vault(server.url).resolve(v(), { signal: controller.signal }))).toBeInstanceOf(CancelledError)
    }
  })

  it("settles on time and aborts the request even when fetch ignores the signal", async () => {
    let seen: AbortSignal | undefined
    const fetch: SecretFetch = (_, init) => { seen = init.signal!; return new Promise(() => {}) }
    expect(await refusal(vault("https://vault.example.com", { fetch, timeoutMs: 20 }).resolve(v()))).toBeInstanceOf(TimeoutError)
    expect(seen!.aborted).toBe(true)
  })

  it("drops the text of a failing fetch and uses the platform fetch by default", async () => {
    const fetch: SecretFetch = async () => { throw new Error(MARKER) }
    expect((await refusal(vault("https://vault.example.com", { fetch }).resolve(v()))).message).toBe("The secret store could not be reached")
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify(kv({ value: "wf-1" }))))
    expect((await createVaultSecretProvider({ address: "https://vault.example.com", token: "wf-token" }).resolve(v())).value).toBe("wf-1")
    spy.mockRestore()
  })

  it.each(["timeoutMs", "maxResponseBytes"])("refuses a bad %s", (option) => {
    for (const bad of [0, -1, 1.5, 2_147_483_648, Number.NaN, "5"]) expect(() => vault("https://vault.example.com", { [option]: bad })).toThrow(option)
  })
})

describe("vault provider", () => {
  it("sends the current token and namespace to the mount and prefix configured", async () => {
    const server = await serve((_, response) => reply(response, 200, kv({ value: "wf-1", other: "wf-2" }, 7)))
    let token = 0
    const provider = vault(`${server.url}/proxy/`, { mount: "team/kv", namespace: "ns-1", token: () => `wf-token-${++token}`, defaultField: "other" })
    expect((await provider.resolve(v("a b/c?d#value"))).value).toBe("wf-1")
    const second = await provider.resolve(v("a", "7"))
    expect([second.value, second.version]).toEqual(["wf-2", "7"])
    expect(server.seen.map((r) => r.url)).toEqual(["/proxy/v1/team/kv/data/a%20b/c%3Fd", "/proxy/v1/team/kv/data/a?version=7"])
    expect(server.seen.map((r) => [r.method, r.headers["x-vault-token"], r.headers["x-vault-namespace"], r.headers["x-vault-request"]])).toEqual([["GET", "wf-token-1", "ns-1", "true"], ["GET", "wf-token-2", "ns-1", "true"]])
  })

  it("refuses a key or version that could reach another path, before any request", async () => {
    const server = await serve((_, response) => reply(response, 200, kv({ value: "wf-1" })))
    for (const key of ["../sys", "a/../b", "a/./b", "a//b", "/a", "a/", "a#b#c", "#b", "a#", "a/\ud800"]) {
      expect(await refusal(vault(server.url).resolve(v(key)))).toBeInstanceOf(ValidationError)
    }
    for (const version of ["0", "01", "-1", "1.5", "latest", "1&x=2"]) expect(await refusal(vault(server.url).resolve(v("a", version)))).toBeInstanceOf(ValidationError)
    expect(server.seen).toHaveLength(0)
  })

  it("refuses an unusable token or option without quoting it", async () => {
    const server = await serve((_, response) => reply(response, 200, kv({ value: "wf-1" })))
    for (const token of ["", `${MARKER}\n`, `${MARKER} x`, 5]) expect(await refusal(vault(server.url, { token: () => token as string }).resolve(v()))).toBeInstanceOf(ConfigurationError)
    expect(await refusal(vault(server.url, { token: () => { throw new Error(MARKER) } }).resolve(v()))).toBeInstanceOf(UnavailableError)
    expect(await refusal(vault(server.url, { token: () => new Promise<string>(() => {}), timeoutMs: 20 }).resolve(v()))).toBeInstanceOf(TimeoutError)
    expect(server.seen).toHaveLength(0)
    for (const extra of [{ token: 5 as never }, { mount: "../x" }, { mount: "" }, { namespace: "a b" }, { name: "" }]) expect(() => vault(server.url, extra)).toThrow(ConfigurationError)
    expect(() => createVaultSecretProvider(undefined as never)).toThrow(ConfigurationError)
  })

  it.each([
    [401, {}, ConfigurationError], [403, {}, ConfigurationError], [404, {}, NotFoundError], [429, {}, UnavailableError], [500, {}, UnavailableError], [503, {}, UnavailableError],
    [400, {}, ConfigurationError], [204, "", ConfigurationError],
    [200, MARKER, UnavailableError], [200, "null", UnavailableError], [200, {}, UnavailableError], [200, kv("text"), UnavailableError], [200, kv({ value: "x" }, "1"), UnavailableError], [200, kv({ value: "x" }, 1.5), UnavailableError],
    [200, kv(null), NotFoundError], [200, kv({ other: MARKER }), NotFoundError], [200, kv({ value: { nested: MARKER } }), ConfigurationError],
  ])("maps status %i with %j", async (status, body, type) => {
    const server = await serve((_, response) => reply(response, status, body))
    expect(await refusal(vault(server.url).resolve(v()))).toBeInstanceOf(type)
  })

  it("never reads an inherited property as a field, and refuses another version than asked", async () => {
    const server = await serve((_, response) => reply(response, 200, kv({}, 2)))
    expect(await refusal(vault(server.url).resolve(v("a#constructor")))).toBeInstanceOf(NotFoundError)
    expect((await refusal(vault(server.url).resolve(v("a", "1")))).message).toContain("another version")
  })

  it("repeats nothing from a server that echoes", async () => {
    const server = await serve(echoingFailure)
    expect(await refusal(vault(server.url).resolve(v()))).toBeInstanceOf(UnavailableError)
    expect(await refusal(aws(server.url).resolve(a()))).toBeInstanceOf(UnavailableError)
  })
})

describe("AWS Secrets Manager provider", () => {
  const ID = "00000000-0000-0000-0000-000000000001"
  const ok = (extra: Record<string, unknown>) => serve((_, response) => reply(response, 200, { VersionId: ID, ...extra }))

  it("signs and sends the documented request, with the session token", async () => {
    const server = await ok({ SecretString: "wf-1" })
    await aws(server.url, { credentials: async () => ({ accessKeyId: "wf-id", secretAccessKey: "wf-key", sessionToken: "wf-session" }), now: () => Date.UTC(2026, 0, 2, 3, 4, 5) }).resolve(a("app", "stage:AWSPREVIOUS"))
    const [sent] = server.seen
    expect([sent!.method, sent!.url, JSON.parse(sent!.body)]).toEqual(["POST", "/", { SecretId: "app", VersionStage: "AWSPREVIOUS" }])
    expect(sent!.headers).toMatchObject({ "content-type": "application/x-amz-json-1.1", "x-amz-target": "secretsmanager.GetSecretValue", "x-amz-date": "20260102T030405Z", "x-amz-security-token": "wf-session" })
    expect(sent!.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=wf-id\/20260102\/eu-west-1\/secretsmanager\/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-security-token;x-amz-target, Signature=[0-9a-f]{64}$/)
  })

  it("uses the regional endpoint", async () => {
    const urls: string[] = []
    const fetch: SecretFetch = async (url) => { urls.push(url); return new Response(JSON.stringify({ VersionId: ID, SecretString: "wf-1" })) }
    for (const region of ["eu-west-1", "cn-north-1"]) {
      await createAwsSecretsManagerProvider({ region, credentials: { accessKeyId: "wf-id", secretAccessKey: "wf-key" }, fetch }).resolve(a())
    }
    expect(urls).toEqual(["https://secretsmanager.eu-west-1.amazonaws.com/", "https://secretsmanager.cn-north-1.amazonaws.com.cn/"])
  })

  it("takes a member of a JSON secret, and decodes it when declared binary", async () => {
    const server = await ok({ SecretString: JSON.stringify({ password: MARKER, key: "AAEC", n: 5 }) })
    const provider = aws(server.url, { encoding: (key) => (key.endsWith("#key") ? "base64" : "text") })
    expect((await provider.resolve(a("app#password"))).value).toBe(MARKER)
    expect(Array.from((await provider.resolve(a("app#key"))).value as Uint8Array)).toEqual([0, 1, 2])
    expect(await refusal(provider.resolve(a("app#absent")))).toBeInstanceOf(NotFoundError)
    expect(await refusal(provider.resolve(a("app#toString")))).toBeInstanceOf(NotFoundError)
    expect(await refusal(provider.resolve(a("app#n")))).toBeInstanceOf(ConfigurationError)
  })

  it("refuses fields of a binary or non-JSON secret, and a response without a value or version", async () => {
    expect((await refusal(aws((await ok({ SecretBinary: "AAEC" })).url).resolve(a("app#x")))).message).toContain("binary")
    expect((await refusal(aws((await ok({ SecretString: MARKER })).url).resolve(a("app#x")))).message).toContain("JSON")
    for (const body of [{}, { SecretString: 5 }, { SecretString: "a", SecretBinary: 5, VersionId: " " }, { SecretBinary: 5 }]) {
      expect(await refusal(aws((await ok(body)).url).resolve(a()))).toBeInstanceOf(UnavailableError)
    }
    const unversioned = await serve((_, response) => reply(response, 200, { SecretString: MARKER }))
    expect((await refusal(aws(unversioned.url).resolve(a()))).message).toContain("VersionId")
    expect((await refusal(aws((await ok({ SecretString: MARKER })).url).resolve(a("app", ID.replace(/1$/, "2"))))).message).toContain("another version")
  })

  it.each([
    [400, "ResourceNotFoundException", NotFoundError], [400, "com.amazonaws#ResourceNotFoundException", NotFoundError],
    [400, "ThrottlingException", UnavailableError], [400, "ExpiredTokenException", UnavailableError], [429, "", UnavailableError], [500, "InternalServiceError", UnavailableError],
    [400, "AccessDeniedException", ConfigurationError], [400, "DecryptionFailure", ConfigurationError], [403, MARKER, ConfigurationError], [401, "", ConfigurationError], [400, MARKER, ConfigurationError], [400, 5, ConfigurationError],
  ])("maps status %i %s", async (status, type, expected) => {
    const server = await serve((_, response) => reply(response, status, { __type: type, message: MARKER }))
    expect(await refusal(aws(server.url).resolve(a()))).toBeInstanceOf(expected)
  })

  it("refuses bad versions and keys before any request", async () => {
    const server = await ok({ SecretString: "wf-1" })
    for (const version of ["stage:", "7", "x".repeat(65), `${"x".repeat(31)}`, `${"x".repeat(32)}!`]) expect(await refusal(aws(server.url).resolve(a("app", version)))).toBeInstanceOf(ValidationError)
    for (const key of ["#x", "a#", "a#b#c"]) expect(await refusal(aws(server.url).resolve(a(key)))).toBeInstanceOf(ValidationError)
    expect(server.seen).toHaveLength(0)
  })

  it("refuses unusable credentials without quoting them", async () => {
    const server = await ok({ SecretString: "wf-1" })
    for (const credentials of [{}, { accessKeyId: "wf-id" }, { accessKeyId: "wf-id", secretAccessKey: "" }, { accessKeyId: `${MARKER}\n`, secretAccessKey: "wf-key" }, { accessKeyId: "wf-id", secretAccessKey: "wf-key", sessionToken: `${MARKER} ` }]) {
      expect(await refusal(aws(server.url, { credentials: () => credentials as never }).resolve(a()))).toBeInstanceOf(ConfigurationError)
    }
    expect(await refusal(aws(server.url, { credentials: () => null as never }).resolve(a()))).toBeInstanceOf(ConfigurationError)
    expect(await refusal(aws(server.url, { credentials: () => Promise.reject(new Error(MARKER)) }).resolve(a()))).toBeInstanceOf(UnavailableError)
    expect(server.seen).toHaveLength(0)
  })

  it("refuses bad options", () => {
    for (const extra of [{ region: "EU West" }, { region: "a.example.com/" }, { region: undefined as never }, { credentials: null as never }, { credentials: "x" as never }, { endpoint: "https://proxy.example.com/aws" }, { endpoint: "http://proxy.example.com" }]) {
      expect(() => aws("https://secrets.example.com", extra)).toThrow(ConfigurationError)
    }
    expect(() => createAwsSecretsManagerProvider(undefined as never)).toThrow(ConfigurationError)
  })
})

describe("references", () => {
  it("checks the version of a hand-built reference", async () => {
    const provider: SecretProvider = createEnvSecretProvider({ source: {}, keys: {} })
    for (const version of ["", " ", 1]) expect(await refusal(provider.resolve({ provider: "env", key: "a", version } as unknown as SecretReference))).toBeInstanceOf(ValidationError)
  })
})
