import { describe, expect, it } from "vitest"
import { fromBase64Url, importCipherKey, open, seal, toBase64Url } from "../crypto"

const hex = (text: string): Uint8Array<ArrayBuffer> => new Uint8Array(text.match(/../g)?.map((pair) => Number.parseInt(pair, 16)) ?? [])
const toHex = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")

const zero32 = "00".repeat(32)
const k15 = "feffe9928665731c6d6a8f9467308308".repeat(2)
const iv15 = "cafebabefacedbaddecaf888"
const p15 = "d9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a721c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b391aafd255"
const c15 = "522dc1f099567d07f47f37a32a84427d643a8cdcbfe5c0c97598a2bd2555d1aa8cb08e48590dbb3da7b08b1056828838c5f61e6393ba7a0abcc9f662898015ad"

/** AES-256 test cases 13 to 16 of McGrew and Viega, "The Galois/Counter Mode of Operation", used by NIST's GCM validation. */
const VECTORS = [
  { name: "13", k: zero32, iv: "00".repeat(12), p: "", a: "", c: "", t: "530f8afbc74536b9a963b4f1c4cb738b" },
  { name: "14", k: zero32, iv: "00".repeat(12), p: "00".repeat(16), a: "", c: "cea7403d4d606b6e074ec5d3baf39d18", t: "d0d1c8a799996bf0265b98b5d48ab919" },
  { name: "15", k: k15, iv: iv15, p: p15, a: "", c: c15, t: "b094dac5d93471bdec1a502270e3cc6c" },
  { name: "16", k: k15, iv: iv15, p: p15.slice(0, 120), a: "feedfacedeadbeeffeedfacedeadbeefabaddad2", c: c15.slice(0, 120), t: "76fc6ece0f4e1768cddf8853bb2d551b" },
]

describe("AES-256-GCM published vectors", () => {
  it.each(VECTORS)("test case $name", async ({ k, iv, p, a, c, t }) => {
    const key = await importCipherKey(hex(k))
    expect(toHex(await seal(key, hex(iv), hex(p), hex(a)))).toBe(c + t)
    expect(toHex(await open(key, hex(iv), hex(c + t), hex(a)))).toBe(p)
    const forged = hex(c + t)
    forged[forged.length - 1]! ^= 1
    await expect(open(key, hex(iv), forged, hex(a))).rejects.toThrow()
    await expect(open(key, hex(iv), hex(c + t), hex(`${a}00`))).rejects.toThrow()
  })
})

describe("base64url", () => {
  it("round-trips every length without padding and refuses anything else", () => {
    for (let length = 0; length < 70; length++) {
      const bytes = Uint8Array.from({ length }, (_, index) => (index * 37 + length) % 256)
      const text = toBase64Url(bytes)
      expect(text).toBe(Buffer.from(bytes).toString("base64url"))
      expect(fromBase64Url(text)).toEqual(bytes)
    }
    for (const bad of ["a", "abcde", "ab=", "a+b0", "a/b0", "ab cd", "a.b"]) expect(fromBase64Url(bad)).toBeUndefined()
  })
})
