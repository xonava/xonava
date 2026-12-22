import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"

/** A marker stands in for every stored value and credential, so a test can search output for it. */
export const MARKER = "wf-marker-value"

export interface Seen { readonly method: string; readonly url: string; readonly headers: IncomingHttpHeaders; readonly body: string }
export type Handler = (request: Seen, response: ServerResponse) => void

export interface FakeServer {
  readonly url: string
  readonly seen: Seen[]
  close(): Promise<void>
}

export async function fakeServer(handler: Handler): Promise<FakeServer> {
  const seen: Seen[] = []
  const server = createServer((request: IncomingMessage, response) => {
    const chunks: Buffer[] = []
    request.on("data", (chunk: Buffer) => chunks.push(chunk))
    request.on("end", () => {
      const record = { method: request.method!, url: request.url!, headers: request.headers, body: Buffer.concat(chunks).toString() }
      seen.push(record)
      handler(record, response)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()) }),
  }
}

export function reply(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  response.writeHead(status, { "content-type": "application/json", ...headers })
  response.end(typeof body === "string" ? body : JSON.stringify(body))
}

/** Answers everything with an error that repeats the marker in the status line, headers and body. */
export const echoingFailure: Handler = (_, response) => {
  response.writeHead(500, MARKER, { "x-echo": MARKER })
  response.end(JSON.stringify({ errors: [MARKER], __type: MARKER, message: MARKER }))
}

/** A KV version 2 store: path → versions, oldest first. A `null` version is deleted. */
export function fakeVault(secrets: Map<string, (Record<string, unknown> | null)[]>): Handler {
  return (request, response) => {
    const url = new URL(request.url, "http://fake")
    const match = /^\/v1\/secret\/data\/(.+)$/.exec(url.pathname)
    const versions = match ? secrets.get(decodeURIComponent(match[1]!)) : undefined
    const version = Number(url.searchParams.get("version") ?? versions?.length)
    const data = versions?.[version - 1]
    if (data === undefined) return reply(response, 404, { errors: [] })
    reply(response, data === null ? 404 : 200, { data: { data, metadata: { version, destroyed: false, deletion_time: "" } } })
  }
}

export interface AwsStored { readonly id: string; readonly stages: string[]; readonly string?: string; readonly binary?: string }

export function fakeSecretsManager(secrets: Map<string, AwsStored[]>): Handler {
  return (request, response) => {
    const { SecretId, VersionId, VersionStage } = JSON.parse(request.body) as { SecretId: string; VersionId?: string; VersionStage?: string }
    const found = secrets.get(SecretId)?.find((v) => (VersionId ? v.id === VersionId : v.stages.includes(VersionStage ?? "AWSCURRENT")))
    if (!found) return reply(response, 400, { __type: "ResourceNotFoundException", message: MARKER })
    reply(response, 200, { Name: SecretId, VersionId: found.id, ...(found.string !== undefined ? { SecretString: found.string } : { SecretBinary: found.binary }) })
  }
}
