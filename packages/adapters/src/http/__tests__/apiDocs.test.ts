import { describe, expect, it } from "vitest"
import { ConfigurationError, UnauthorizedError } from "@xonava/core/domain"
import { createApiDocsHandlers, type ApiDocsOptions } from "../apiDocs"
import type { OpenApiDocument } from "../../openapi/types"

const url = (path: string) => `https://api.example.test${path}`

function document(overrides: Record<string, unknown> = {}): OpenApiDocument {
  return {
    openapi: "3.1.0",
    info: { title: "Shop <API>", version: "1.2.3", description: "Line one\n<script>alert(1)</script>" },
    servers: [{ url: "https://api.example.test", description: "prod" }],
    paths: {
      "/orders": {
        get: { operationId: "orders.list", summary: "List <orders>", security: [{ session: [] }], parameters: [{ in: "query", name: "limit", schema: { type: "integer" } }], responses: { "200": { description: "ok", content: { "application/json": { schema: { $ref: "#/components/schemas/order" } } } } } },
        post: { operationId: "orders.create", deprecated: true, requestBody: { required: true, content: { "application/json": { schema: { type: "object" } } } }, responses: { "400": { $ref: "#/components/responses/Bad" } } },
      },
    },
    components: { schemas: { "order\"><img src=x>": { type: "object" } }, securitySchemes: { session: { type: "apiKey", in: "cookie", name: "sid" } } },
    ...overrides,
  } as unknown as OpenApiDocument
}

const pub = (extra: Partial<ApiDocsOptions> = {}): ApiDocsOptions => ({ document: document(), access: { public: true }, ...extra })

describe("createApiDocsHandlers configuration", () => {
  it("requires an explicit access: none, both, or a malformed one throws", () => {
    expect(() => createApiDocsHandlers({ document: document() } as never)).toThrow(ConfigurationError)
    expect(() => createApiDocsHandlers({ document: document(), access: {} } as never)).toThrow(ConfigurationError)
    expect(() => createApiDocsHandlers({ document: document(), access: null } as never)).toThrow(ConfigurationError)
    expect(() => createApiDocsHandlers({ document: document(), access: { public: true, authenticate: () => true } } as never)).toThrow(ConfigurationError)
    expect(() => createApiDocsHandlers({ document: document(), access: { public: false } } as never)).toThrow(ConfigurationError)
    expect(() => createApiDocsHandlers({ document: document(), access: { public: "yes" } } as never)).toThrow(ConfigurationError)
    expect(() => createApiDocsHandlers({ document: document(), access: { authenticate: "nope" } } as never)).toThrow(ConfigurationError)
    expect(() => createApiDocsHandlers({ document: document(), access: { public: false, authenticate: () => true } } as never)).toThrow(ConfigurationError)
  })

  it("requires a document", () => {
    for (const bad of [undefined, null, "x", [], {}, { openapi: "3.1.0" }, { paths: {} }, { openapi: 3, paths: {} }, { openapi: "3.1.0", paths: [] }]) {
      expect(() => createApiDocsHandlers({ document: bad, access: { public: true } } as never)).toThrow(ConfigurationError)
    }
  })

  it("a public access is only the literal true", () => {
    expect(() => createApiDocsHandlers(pub())).not.toThrow()
  })
})

describe("served document", () => {
  it("serves the document as JSON, byte for byte", async () => {
    const response = await createApiDocsHandlers(pub()).json(new Request(url("/docs/openapi.json")))
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8")
    expect(await response.text()).toBe(JSON.stringify(document()))
  })

  it("serves a snapshot: mutating the object afterwards changes nothing", async () => {
    const source = document()
    const handlers = createApiDocsHandlers({ document: source, access: { public: true } })
    ;(source as unknown as { info: Record<string, unknown> }).info.title = "Changed"
    expect(await (await handlers.json(new Request(url("/docs/openapi.json")))).text()).toBe(JSON.stringify(document()))
    expect(await (await handlers.page(new Request(url("/docs")))).text()).not.toContain("Changed")
  })

  it("sets restrictive headers on the document and the page", async () => {
    const handlers = createApiDocsHandlers(pub())
    for (const response of [await handlers.json(new Request(url("/docs/openapi.json"))), await handlers.page(new Request(url("/docs")))]) {
      expect(response.headers.get("x-content-type-options")).toBe("nosniff")
      expect(response.headers.get("cache-control")).toBe("no-store")
      expect(response.headers.get("referrer-policy")).toBe("no-referrer")
      expect(response.headers.get("x-frame-options")).toBe("DENY")
      expect(response.headers.get("cross-origin-resource-policy")).toBe("same-origin")
      expect(response.headers.get("content-security-policy")).toContain("default-src 'none'")
      expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'")
    }
  })
})

describe("served page", () => {
  const render = async () => (await createApiDocsHandlers(pub()).page(new Request(url("/docs")))).text()

  it("is HTML whose content security policy forbids scripts and every external load", async () => {
    const response = await createApiDocsHandlers(pub()).page(new Request(url("/docs")))
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8")
    const csp = response.headers.get("content-security-policy")!
    expect(csp).toBe("default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
    expect(csp).not.toMatch(/script-src|https?:/)
  })

  it("contains no script, no external reference and no event handler", async () => {
    const html = await render()
    expect(html).not.toMatch(/<script/i)
    expect(html).not.toMatch(/<(?:link|iframe|img|object|embed)\b/i)
    expect(html).not.toMatch(/\son[a-z]+=/i)
    expect(html).not.toMatch(/(?:src|href)="(?!\/docs\/openapi\.json")/)
  })

  it("escapes every value taken from the document", async () => {
    const html = await render()
    expect(html).toContain("Shop &lt;API&gt;")
    expect(html).toContain("List &lt;orders&gt;")
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;")
    expect(html).toContain("order&quot;&gt;&lt;img src=x&gt;")
    expect(html).not.toContain("<img")
  })

  it("shows operations, parameters, security, request bodies and responses", async () => {
    const html = await render()
    expect(html).toContain("orders.list")
    expect(html).toContain("<code>limit</code>")
    expect(html).toContain("Requires:")
    expect(html).toContain("Request body (required)")
    expect(html).toContain("#/components/responses/Bad")
    expect(html).toContain("deprecated")
    expect(html).toContain("<h2>Authentication</h2>")
    expect(html).toContain("<h2>Schemas</h2>")
  })

  it("links to the document relative to where the page is mounted, and escapes the link", async () => {
    const handlers = createApiDocsHandlers(pub())
    expect(await (await handlers.page(new Request(url("/docs")))).text()).toContain('href="/docs/openapi.json"')
    expect(await (await handlers.page(new Request(url("/api/v1/docs/")))).text()).toContain('href="/api/v1/docs/openapi.json"')
    expect(await (await handlers.page(new Request(url("/docs%22%3E%3Cb%3E")))).text()).not.toContain("<b>")
  })

  it("renders a minimal document", async () => {
    const html = await (await createApiDocsHandlers({ document: { openapi: "3.1.0", paths: {} } as never, access: { public: true } }).page(new Request(url("/")))).text()
    expect(html).toContain("<title>API</title>")
    expect(html).toContain("<h2>Operations</h2>")
  })
})

describe("page content", () => {
  const render = async (doc: OpenApiDocument, path = "/docs") => (await createApiDocsHandlers({ document: doc, access: { public: true } }).page(new Request(url(path)))).text()
  const minimal = (paths: Record<string, unknown>, extra: Record<string, unknown> = {}): OpenApiDocument => ({ openapi: "3.1.0", info: { title: "T", version: "1" }, paths, ...extra }) as unknown as OpenApiDocument

  it("renders a parameter row with its location, requirement and type", async () => {
    const html = await render(minimal({ "/a": { get: { parameters: [
      { in: "query", name: "limit", schema: { type: "integer" } },
      { in: "header", name: "X-Key", required: true, schema: { $ref: "#/components/schemas/Key" } },
      { $ref: "#/components/parameters/Shared" },
      { in: "query", name: "bare" },
      { in: "query", name: "multi", schema: { type: ["string", "null"] } },
    ], responses: {} } } }))
    expect(html).toContain("<h4>Parameters</h4><table><tr><th>Name</th><th>In</th><th>Required</th><th>Type</th></tr>")
    expect(html).toContain('<tr><td><code>limit</code></td><td>query</td><td>optional</td><td><code>integer</code></td></tr>')
    expect(html).toContain('<tr><td><code>X-Key</code></td><td>header</td><td>required</td><td><code>#/components/schemas/Key</code></td></tr>')
    expect(html).toContain('<tr><td><code>#/components/parameters/Shared</code></td><td></td><td>optional</td><td><code></code></td></tr>')
    expect(html).toContain("<td><code>string|null</code></td>")
    expect(html).toContain('<tr><td><code>bare</code></td><td>query</td><td>optional</td><td><code></code></td></tr>')
  })

  it("renders sections only when the document has something for them", async () => {
    const html = await render(minimal({ "/a": { get: { responses: {} } } }))
    for (const absent of ["<h2>Servers</h2>", "<h2>Authentication</h2>", "<h2>Schemas</h2>", "<h4>Parameters</h4>", "Requires:", "Request body", "deprecated", "class=\"desc\""]) expect(html).not.toContain(absent)
    expect(html).toContain("<h2>Operations</h2>")
    expect(html).toContain('<span class="method">get</span> <code>/a</code>')
    expect(html).toContain("<h4>Responses</h4>")
  })

  it("renders servers, authentication schemes and schemas", async () => {
    const html = await render(minimal({}, { servers: [{ url: "https://x.test", description: "d" }, { url: "https://y.test" }], components: { schemas: { A: { type: "string" } }, securitySchemes: { s: { type: "http", scheme: "bearer" } } } }))
    expect(html).toContain("<h2>Servers</h2><ul><li><code>https://x.test</code> d</li><li><code>https://y.test</code> </li></ul>")
    expect(html).toContain('<h2>Authentication</h2><p><code>s</code></p><pre>{\n  &quot;type&quot;: &quot;http&quot;,\n  &quot;scheme&quot;: &quot;bearer&quot;\n}</pre>')
    expect(html).toContain('<h2>Schemas</h2><details id="schema-A"><summary><code>A</code></summary><pre>{\n  &quot;type&quot;: &quot;string&quot;\n}</pre></details>')
  })

  it("renders the summary, falling back to the operation id, and the description", async () => {
    const html = await render(minimal({ "/a": { get: { operationId: "a.get", description: "Does <a thing>", responses: {} }, post: { summary: "Make", operationId: "a.post", responses: {} } } }))
    expect(html).toContain('<code>/a</code> <span class="muted">a.get</span></summary>')
    expect(html).toContain('<span class="muted">Make</span>')
    expect(html).toContain('<p class="muted">Operation <code>a.get</code></p>')
    expect(html).toContain('<p class="desc">Does &lt;a thing&gt;</p>')
  })

  it("lists operations of a path in method order and ignores keys that are not operations", async () => {
    const html = await render(minimal({ "/a": { summary: "ignored", parameters: [], patch: { responses: {} }, get: { responses: {} }, trace: { responses: {} }, post: "nope" } }))
    expect(html.indexOf('class="method">get<')).toBeLessThan(html.indexOf('class="method">patch<'))
    expect(html.indexOf('class="method">patch<')).toBeLessThan(html.indexOf('class="method">trace<'))
    expect(html).not.toContain('class="method">post<')
    expect(html).not.toContain("ignored")
  })

  it("renders the security requirement, deprecation, optional bodies and the schemas of responses", async () => {
    const html = await render(minimal({ "/a": { post: {
      deprecated: true, security: [{ s: [] }],
      requestBody: { content: { "application/json": { schema: { type: "object" } } } },
      responses: { "200": { description: "fine", content: { "text/plain": { schema: { type: "string" } } } }, "404": { $ref: "#/components/responses/NotFound" }, "500": {} },
    } } }))
    expect(html).toContain("</span> <strong>deprecated</strong></summary>")
    expect(html).toContain('<p>Requires: <code>[{&quot;s&quot;:[]}]</code></p>')
    expect(html).toContain("<h4>Request body</h4><p><code>application/json</code></p><pre>{\n  &quot;type&quot;: &quot;object&quot;\n}</pre>")
    expect(html).toContain('<p><strong>200</strong> fine</p><p><code>text/plain</code></p><pre>{\n  &quot;type&quot;: &quot;string&quot;\n}</pre>')
    expect(html).toContain("<p><strong>404</strong> #/components/responses/NotFound</p>")
    expect(html).toContain("<p><strong>500</strong> </p>")
  })

  it("makes schema anchors from safe characters only", async () => {
    const html = await render(minimal({}, { components: { schemas: { "a.b c/d-e_f1": {} } } }))
    expect(html).toContain('<details id="schema-a_b_c_d-e_f1">')
  })

  it("names the page after the document title, or API", async () => {
    expect(await render(minimal({}, { info: { title: "Shop", version: "9" } }))).toContain("<title>Shop</title>")
    expect(await render(minimal({}, { info: {} }))).toContain("<title>API</title>")
    expect(await render(minimal({}, { info: {} }))).toContain("<h1>API <span")
    expect(await render(minimal({}, { info: { title: "Shop", version: "9" } }))).toContain('<h1>Shop <span class="muted">9</span></h1>')
    expect(await render(minimal({}, { info: { title: "Shop", version: "9", description: "About" } }))).toContain('<p class="desc">About</p>')
    expect(await render(minimal({}, { info: { title: "Shop", version: "9" } }))).not.toContain('<p class="desc">')
  })

  it("links to the document from the mount path without trailing slashes", async () => {
    expect(await render(minimal({}), "/docs///")).toContain('href="/docs/openapi.json"')
    expect(await render(minimal({}), "/")).toContain('href="/openapi.json"')
  })
})

describe("access", () => {
  const secured = (authenticate: (request: Request) => boolean | Promise<boolean>) => createApiDocsHandlers({ document: document(), access: { authenticate } })

  it("answers 401 with the framework's error body, and nothing of the document, when authentication does not return true", async () => {
    for (const authenticate of [() => false, async () => false, () => undefined as never, () => "yes" as never, () => 1 as never]) {
      const handlers = secured(authenticate)
      for (const handler of [handlers.json, handlers.page]) {
        const response = await handler(new Request(url("/docs")))
        expect(response.status).toBe(401)
        const text = await response.text()
        expect(JSON.parse(text)).toMatchObject({ code: "UNAUTHORIZED" })
        expect(text).not.toContain("orders")
        expect(response.headers.get("cache-control")).toBe("no-store")
      }
    }
  })

  it("serves when authentication returns true, passing the request", async () => {
    const seen: string[] = []
    const handlers = secured((request) => { seen.push(request.headers.get("cookie") ?? ""); return true })
    expect((await handlers.json(new Request(url("/docs/openapi.json"), { headers: { cookie: "sid=1" } }))).status).toBe(200)
    expect(seen).toEqual(["sid=1"])
  })

  it("answers a thrown framework error as the API does, and an unexpected one as 500 without its message", async () => {
    const forbidden = secured(() => { throw new UnauthorizedError("who") })
    expect((await forbidden.page(new Request(url("/docs")))).status).toBe(401)
    const reported: unknown[] = []
    const broken = createApiDocsHandlers({ document: document(), access: { authenticate: () => { throw new Error("secret detail") } }, reportError: (error) => reported.push(error) })
    const response = await broken.json(new Request(url("/docs/openapi.json")))
    expect(response.status).toBe(500)
    expect(await response.text()).not.toContain("secret detail")
  })

  it("does not call authentication for a method it refuses, and refuses before serving", async () => {
    let calls = 0
    const handlers = secured(() => { calls += 1; return true })
    const response = await handlers.json(new Request(url("/docs/openapi.json"), { method: "POST", body: "{}" }))
    expect(response.status).toBe(405)
    expect(await response.json()).toEqual({ error: "Method not allowed", code: "METHOD_NOT_ALLOWED" })
    expect(response.headers.get("allow")).toBe("GET, HEAD")
    expect(calls).toBe(0)
  })

  it("answers HEAD with the headers of GET and no body, still authenticated", async () => {
    const handlers = secured(() => true)
    const head = await handlers.json(new Request(url("/docs/openapi.json"), { method: "HEAD" }))
    expect(head.status).toBe(200)
    expect(head.headers.get("content-type")).toBe("application/json; charset=utf-8")
    expect(await head.text()).toBe("")
    const denied = await secured(() => false).json(new Request(url("/docs/openapi.json"), { method: "HEAD" }))
    expect(denied.status).toBe(401)
  })

  it("an access object cannot be turned public by a spread copy or a later edit", async () => {
    const access = { authenticate: () => false }
    const handlers = createApiDocsHandlers({ document: document(), access: { ...access } })
    ;(access as unknown as Record<string, unknown>).public = true
    expect((await handlers.page(new Request(url("/docs")))).status).toBe(401)
    const live = { authenticate: () => false }
    const swapped = createApiDocsHandlers({ document: document(), access: live })
    live.authenticate = () => true
    expect((await swapped.json(new Request(url("/docs/openapi.json")))).status).toBe(401)
  })
})
