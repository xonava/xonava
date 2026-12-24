import { BlockList } from "node:net"
import { describe, expect, it } from "vitest"
import { checkWebhookUrl, classifyWebhookHost, isPublicAddress } from "../address"

/** A reference built on Node's own block matching, kept independent of the classifier's arithmetic. */
const blocked = new BlockList()
for (const [network, prefix] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4]] as const) blocked.addSubnet(network, prefix, "ipv4")
for (const [network, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3ffe::", 16], ["3fff::", 20]] as const) blocked.addSubnet(network, prefix, "ipv6")
const unicast = new BlockList()
unicast.addSubnet("2000::", 3, "ipv6")

/** A seeded generator (mulberry32), so a failure reproduces. Half the draws sit on block edges. */
let seed = 7
const random = (limit: number): number => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) % limit
}
const pick = (limit: number, edges: readonly number[]): number => (random(2) ? random(limit) : edges[random(edges.length)]!)
const ipv4 = (): string => [pick(256, [0, 10, 100, 127, 169, 172, 192, 198, 203, 223, 224, 240, 255]), pick(256, [0, 15, 16, 18, 19, 31, 32, 51, 63, 64, 88, 127, 128, 168, 254]), pick(256, [0, 2, 99, 100, 113]), random(256)].join(".")
const ipv6 = (): string => [pick(65536, [0, 0x64, 0x1fff, 0x2000, 0x2001, 0x2002, 0x3ffe, 0x3fff, 0x4000, 0xfc00, 0xfe80, 0xff02]), pick(65536, [0, 0x1ff, 0x200, 0xdb8, 0xfff, 0x1000, 0xff9b]), ...Array.from({ length: 6 }, () => random(65536))].map((value) => value.toString(16)).join(":")

describe("the webhook address guard", () => {
  it("agrees with a block-list reference for every IPv4 address", () => {
    for (let run = 0; run < 20000; run++) {
      const address = ipv4()
      expect(isPublicAddress(address), address).toBe(!blocked.check(address, "ipv4"))
    }
  })

  it("agrees with a block-list reference for every IPv6 address", () => {
    for (let run = 0; run < 20000; run++) {
      const address = ipv6()
      expect(isPublicAddress(address), address).toBe(unicast.check(address, "ipv6") && !blocked.check(address, "ipv6"))
    }
  })

  it("never calls public an address that embeds or aliases a private one", () => {
    for (const address of ["::", "::1", "::ffff:127.0.0.1", "::ffff:8.8.8.8", "::127.0.0.1", "64:ff9b::a00:1", "64:ff9b:1::1", "2002:7f00:1::", "2001:0:4136:e378:8000:63bf:3fff:fdd2", "fd00::1", "fe80::1", "ff02::1", "100::1"]) {
      expect(isPublicAddress(address), address).toBe(false)
    }
    for (const address of ["8.8.8.8", "93.184.216.34", "2606:4700:4700::1111", "2a00:1450::0.0.0.1"]) expect(isPublicAddress(address), address).toBe(true)
  })

  it("is closed for anything it cannot read", () => {
    for (const text of ["", "example.com", "127.1", "2130706433", "0x7f.0.0.1", "0177.0.0.1", "8.8.8.08", "256.1.1.1", "8.8.8.8.8", "2606::4700::1", "2606:4700:1:2:3:4:5:6:7", "2606:4700:1:2:3:4:5", "2606:4700::1:2:3:4:5:6", "2606:4700::g", "2606:4700::1%eth0", "2606:4700::1.2.3"]) {
      expect(isPublicAddress(text), text).toBe(false)
    }
  })

  it("refuses every spelling of an internal literal and every local name in a URL", () => {
    for (const url of ["https://127.0.0.1/", "https://2130706433/", "https://0x7f000001/", "https://0177.0.0.1/", "https://127.1/", "https://[::1]/", "https://[::ffff:10.0.0.1]/", "https://169.254.169.254/latest/meta-data", "https://localhost/", "https://LOCALHOST./", "https://a.localhost/", "https://db.internal/", "https://printer.local/", "https://intranet/", "https://router.home.arpa/", "https://%31%32%37.0.0.1/"]) {
      expect(checkWebhookUrl(url), url).toHaveProperty("refused")
    }
  })

  it("requires https, no user information, no fragment and an allowed port", () => {
    for (const url of ["http://example.com/", "ftp://example.com/", "https://u@example.com/", "https://:p@example.com/", "https://example.com/#x", "https://example.com:8443/", "nonsense", `https://example.com/${"a".repeat(2048)}`, 5]) {
      expect(checkWebhookUrl(url), String(url)).toHaveProperty("refused")
    }
    expect(checkWebhookUrl("https://example.com/hook?x=1")).toHaveProperty("url")
    expect(checkWebhookUrl("https://example.com:8443/", { ports: [8443] })).toHaveProperty("url")
    expect(checkWebhookUrl("https://8.8.8.8/")).toHaveProperty("url")
  })

  it("accepts localhost only with the development option", () => {
    expect(checkWebhookUrl("http://localhost:3000/h", { allowLocalhost: true })).toHaveProperty("url")
    for (const url of ["http://127.0.0.1:3000/", "http://evil.localhost/", "http://example.com/"]) expect(checkWebhookUrl(url, { allowLocalhost: true }), url).toHaveProperty("refused")
  })

  it("classifies hosts", () => {
    expect(["1.2.3.4", "[::1]", "x", "x.lan.", "example.com", "notlocal.example"].map(classifyWebhookHost)).toEqual(["ip", "ip", "local", "local", "name", "name"])
    expect(["x.lan..", "...", "", `${".".repeat(50_000)}x.com`].map(classifyWebhookHost)).toEqual(["local", "local", "local", "name"])
  })
})
