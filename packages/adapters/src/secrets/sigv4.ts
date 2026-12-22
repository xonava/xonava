/**
 * AWS Signature Version 4 with Web Crypto, for requests to the path `/` with no query string: the only shape the Secrets
 * Manager JSON API uses. It is not a general signer. Proven against AWS's published test vectors.
 */
export interface AwsCredentials {
  readonly accessKeyId: string
  readonly secretAccessKey: string
  readonly sessionToken?: string
}

export interface SigV4Request {
  readonly method: "GET" | "POST"
  readonly host: string
  /** Headers to sign and send, besides host, x-amz-date and x-amz-security-token. */
  readonly headers: Readonly<Record<string, string>>
  readonly body: string
  readonly region: string
  readonly service: string
  readonly time: Date
}

const encoder = new TextEncoder()
const hex = (bytes: ArrayBuffer): string => Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("")
const sha256 = async (text: string): Promise<string> => hex(await crypto.subtle.digest("SHA-256", encoder.encode(text)))

async function hmac(key: BufferSource, text: string): Promise<ArrayBuffer> {
  const imported = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  return crypto.subtle.sign("HMAC", imported, encoder.encode(text))
}

/** The headers to send, `authorization` included. `host` is signed but left to `fetch` to set. */
export async function signSigV4(request: SigV4Request, credentials: AwsCredentials): Promise<Record<string, string>> {
  const time = request.time.toISOString().replace(/[-:]|\.\d{3}/g, "")
  const headers: Record<string, string> = {
    ...request.headers,
    "x-amz-date": time,
    ...(credentials.sessionToken !== undefined ? { "x-amz-security-token": credentials.sessionToken } : {}),
  }
  const signed = Object.entries({ ...headers, host: request.host })
    .map(([name, value]) => [name.toLowerCase(), value.trim().replace(/ +/g, " ")] as const)
    .sort(([a], [b]) => (a < b ? -1 : 1))
  const names = signed.map(([name]) => name).join(";")
  const canonical = [request.method, "/", "", ...signed.map(([name, value]) => `${name}:${value}`), "", names, await sha256(request.body)].join("\n")
  const scope = `${time.slice(0, 8)}/${request.region}/${request.service}/aws4_request`
  const stringToSign = ["AWS4-HMAC-SHA256", time, scope, await sha256(canonical)].join("\n")
  let key: ArrayBuffer = await hmac(encoder.encode(`AWS4${credentials.secretAccessKey}`), time.slice(0, 8))
  for (const part of [request.region, request.service, "aws4_request"]) key = await hmac(key, part)
  return { ...headers, authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${names}, Signature=${hex(await hmac(key, stringToSign))}` }
}
