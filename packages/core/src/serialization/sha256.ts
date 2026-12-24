/**
 * Dependency-free, synchronous SHA-256 (FIPS 180-4).
 *
 * This module deliberately uses only ECMAScript numeric and typed-array
 * operations so packages/core remains portable across JS runtimes.
 */
const INITIAL_HASH = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
])

const ROUND_CONSTANTS = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

function rotateRight(value: number, count: number): number {
  return (value >>> count) | (value << (32 - count))
}

/** Runs the compression function over one 64-byte block at `offset`. */
function compress(hash: Uint32Array, words: Uint32Array, view: DataView, offset: number): void {
  for (let index = 0; index < 16; index += 1) {
    words[index] = view.getUint32(offset + index * 4, false)
  }
  for (let index = 16; index < 64; index += 1) {
    const x = words[index - 15]!
    const y = words[index - 2]!
    const sigma0 = rotateRight(x, 7) ^ rotateRight(x, 18) ^ (x >>> 3)
    const sigma1 = rotateRight(y, 17) ^ rotateRight(y, 19) ^ (y >>> 10)
    words[index] = (words[index - 16]! + sigma0 + words[index - 7]! + sigma1) >>> 0
  }

  let a = hash[0]!
  let b = hash[1]!
  let c = hash[2]!
  let d = hash[3]!
  let e = hash[4]!
  let f = hash[5]!
  let g = hash[6]!
  let h = hash[7]!

  for (let index = 0; index < 64; index += 1) {
    const sum1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25)
    const choice = (e & f) ^ (~e & g)
    const temporary1 = (h + sum1 + choice + ROUND_CONSTANTS[index]! + words[index]!) >>> 0
    const sum0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22)
    const majority = (a & b) ^ (a & c) ^ (b & c)
    const temporary2 = (sum0 + majority) >>> 0

    h = g
    g = f
    f = e
    e = (d + temporary1) >>> 0
    d = c
    c = b
    b = a
    a = (temporary1 + temporary2) >>> 0
  }

  hash[0] = (hash[0]! + a) >>> 0
  hash[1] = (hash[1]! + b) >>> 0
  hash[2] = (hash[2]! + c) >>> 0
  hash[3] = (hash[3]! + d) >>> 0
  hash[4] = (hash[4]! + e) >>> 0
  hash[5] = (hash[5]! + f) >>> 0
  hash[6] = (hash[6]! + g) >>> 0
  hash[7] = (hash[7]! + h) >>> 0
}

export interface Sha256 {
  update(chunk: Uint8Array): Sha256
  /** The digest of everything passed to `update`. The instance cannot be used afterwards. */
  digestBytes(): Uint8Array
  digestHex(): string
}

/** Incremental SHA-256, for input that does not fit in memory. */
export function createSha256(): Sha256 {
  const hash = new Uint32Array(INITIAL_HASH)
  const words = new Uint32Array(64)
  const block = new Uint8Array(128)
  const blockView = new DataView(block.buffer)
  let buffered = 0
  let length = 0
  let done = false
  const open = (): void => { if (done) throw new TypeError("SHA-256 digest was already taken") }
  const digestBytes = (): Uint8Array => {
    open()
    done = true
    const bitLength = length * 8
    const paddedLength = buffered + 9 <= 64 ? 64 : 128
    block.fill(0, buffered)
    block[buffered] = 0x80
    blockView.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000), false)
    blockView.setUint32(paddedLength - 4, bitLength >>> 0, false)
    for (let offset = 0; offset < paddedLength; offset += 64) compress(hash, words, blockView, offset)
    const digest = new Uint8Array(32)
    const digestView = new DataView(digest.buffer)
    for (let index = 0; index < hash.length; index += 1) digestView.setUint32(index * 4, hash[index]!, false)
    return digest
  }
  const hasher: Sha256 = {
    update(chunk) {
      open()
      length += chunk.byteLength
      let position = 0
      if (buffered > 0) {
        position = Math.min(64 - buffered, chunk.byteLength)
        block.set(chunk.subarray(0, position), buffered)
        buffered += position
        if (buffered < 64) return hasher
        compress(hash, words, blockView, 0)
        buffered = 0
      }
      const view = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength)
      for (; position + 64 <= chunk.byteLength; position += 64) compress(hash, words, view, position)
      block.set(chunk.subarray(position), 0)
      buffered = chunk.byteLength - position
      return hasher
    },
    digestBytes,
    digestHex: () => toHex(digestBytes()),
  }
  return hasher
}

function toHex(bytes: Uint8Array): string {
  let result = ""
  for (const byte of bytes) result += byte.toString(16).padStart(2, "0")
  return result
}

export function sha256Bytes(input: Uint8Array): Uint8Array {
  return createSha256().update(input).digestBytes()
}

export function sha256Hex(input: Uint8Array): string {
  return toHex(sha256Bytes(input))
}
