/**
 * The destination guard of outbound webhooks. Everything here fails closed: an address or a name that cannot be read is
 * not public.
 */

/** Four decimal bytes exactly as a resolver prints them. Any other spelling (octal, hex, short, leading zero) is refused. */
function parseIpv4(text: string): readonly number[] | null {
  const parts = text.split(".")
  if (parts.length !== 4) return null
  const bytes = parts.map((part) => (/^(0|[1-9]\d{0,2})$/.test(part) ? Number(part) : 256))
  return bytes.every((byte) => byte <= 255) ? bytes : null
}

/** The eight 16-bit groups of an IPv6 address, or null. A zone id (`%eth0`) is refused. */
function parseIpv6(text: string): readonly number[] | null {
  let body = text
  const lastColon = body.lastIndexOf(":")
  if (body.includes(".")) {
    const v4 = parseIpv4(body.slice(lastColon + 1))
    if (!v4) return null
    body = `${body.slice(0, lastColon + 1)}${((v4[0]! << 8) | v4[1]!).toString(16)}:${((v4[2]! << 8) | v4[3]!).toString(16)}`
  }
  const halves = body.split("::")
  if (halves.length > 2) return null
  const groups = halves.map((half) => (half === "" ? [] : half.split(":")))
  if (groups.some((half) => half.some((group) => !/^[0-9a-fA-F]{1,4}$/.test(group)))) return null
  const head = groups[0]!
  const tail = groups[1]
  const missing = 8 - head.length - (tail?.length ?? 0)
  if (tail === undefined ? missing !== 0 : missing < 1) return null
  return [...head, ...new Array<string>(missing).fill("0"), ...(tail ?? [])].map((group) => parseInt(group, 16))
}

/** IPv4 blocks that are not globally routable unicast (IANA special-purpose registry), as [first byte..., prefix length]. */
const NON_PUBLIC_IPV4: ReadonlyArray<readonly [number, number, number, number]> = [
  [0, 0, 0, 8], [10, 0, 0, 8], [100, 64, 0, 10], [127, 0, 0, 8], [169, 254, 0, 16], [172, 16, 0, 12],
  [192, 0, 0, 24], [192, 0, 2, 24], [192, 88, 99, 24], [192, 168, 0, 16], [198, 18, 0, 15], [198, 51, 100, 24],
  [203, 0, 113, 24], [224, 0, 0, 4], [240, 0, 0, 4],
]

const toNumber = (a: number, b: number, c: number): number => a * 65536 + b * 256 + c

function isPublicIpv4(bytes: readonly number[]): boolean {
  // Every listed prefix is at most 24 bits long, so the first three bytes decide.
  const value = toNumber(bytes[0]!, bytes[1]!, bytes[2]!)
  return !NON_PUBLIC_IPV4.some(([a, b, c, prefix]) => {
    const size = 2 ** (24 - prefix)
    return Math.floor(value / size) === Math.floor(toNumber(a, b, c) / size)
  })
}

/**
 * Only global unicast (2000::/3) is public, less the blocks inside it that are special: 2001::/23 (IETF protocol
 * assignments, with Teredo), 2001:db8::/32 and 3fff::/20 (documentation), 2002::/16 (6to4) and 3ffe::/16 (retired).
 * Loopback, ULA, link-local, multicast, IPv4-mapped, IPv4-compatible and NAT64 all lie outside 2000::/3.
 */
function isPublicIpv6(groups: readonly number[]): boolean {
  const [first, second] = [groups[0]!, groups[1]!]
  if (first < 0x2000 || first > 0x3fff) return false
  if (first === 0x2001 && (second < 0x0200 || second === 0x0db8)) return false
  if (first === 0x2002 || first === 0x3ffe) return false
  return !(first === 0x3fff && second < 0x1000)
}

/** True only for a canonical IPv4 or IPv6 address that is globally routable unicast. */
export function isPublicAddress(address: string): boolean {
  const v4 = parseIpv4(address)
  if (v4) return isPublicIpv4(v4)
  const v6 = parseIpv6(address)
  return v6 !== null && isPublicIpv6(v6)
}

const LOCAL_SUFFIXES = ["localhost", "local", "internal", "intranet", "lan", "home", "corp", "home.arpa"]

/**
 * What a `URL.hostname` names. `URL` has already rewritten every IPv4 spelling (decimal, octal, hex, short) to dotted
 * decimal and bracketed every IPv6 literal. `local` is a single-label name or a name under a private suffix.
 */
export function classifyWebhookHost(hostname: string): "ip" | "local" | "name" {
  let end = hostname.length
  while (end > 0 && hostname[end - 1] === ".") end -= 1
  const host = hostname.slice(0, end).toLowerCase()
  if (host.startsWith("[") || host.includes(":") || /^[\d.]+$/.test(host)) return "ip"
  if (!host.includes(".") || LOCAL_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))) return "local"
  return "name"
}

export interface WebhookUrlPolicy {
  /** Ports an https URL may use. Default `[443]`. */
  readonly ports?: readonly number[]
  /** Development only: also accept http and https to `localhost`, on any port. */
  readonly allowLocalhost?: boolean
}

export const MAX_WEBHOOK_URL_LENGTH = 2048

/**
 * The URL rules every delivery and every registration apply. It returns the parsed URL, or the reason it is refused.
 * It does not resolve names: the transport checks the resolved address at delivery.
 */
export function checkWebhookUrl(value: unknown, policy: WebhookUrlPolicy = {}): { readonly url: URL } | { readonly refused: string } {
  if (typeof value !== "string" || value.length > MAX_WEBHOOK_URL_LENGTH) return { refused: "the URL must be a string of at most 2048 characters" }
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return { refused: "the URL cannot be parsed" }
  }
  if (url.username !== "" || url.password !== "") return { refused: "the URL must not carry user information" }
  if (url.hash !== "") return { refused: "the URL must not carry a fragment" }
  const local = policy.allowLocalhost === true && url.hostname === "localhost"
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) return { refused: "the URL must use https" }
  if (local) return { url }
  const port = url.port === "" ? 443 : Number(url.port)
  if (!(policy.ports ?? [443]).includes(port)) return { refused: `port ${port} is not allowed` }
  const kind = classifyWebhookHost(url.hostname)
  if (kind === "local") return { refused: "the host is a local or internal name" }
  if (kind === "ip" && !isPublicAddress(url.hostname.replace(/^\[|\]$/g, ""))) return { refused: "the address is not publicly routable" }
  return { url }
}
