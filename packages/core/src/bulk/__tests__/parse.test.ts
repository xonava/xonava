import { createHash, randomBytes } from "node:crypto"
import { describe, expect, it } from "vitest"
import { createSha256 } from "../../serialization/sha256"
import { csvCellText, csvLine, guardCsvFormula, unguardCsvFormula } from "../csvWrite"
import { parseCsv, parseNdjson, type BulkParseLimits } from "../parse"

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text)

/** A deterministic generator, so a failure repeats. */
function random(seed: number): () => number {
  let state = seed
  return () => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648
}

async function csv(chunks: Uint8Array[], delimiter = ",", limits: Partial<BulkParseLimits> = {}) {
  const rows: string[][] = []
  const offsets: number[] = []
  for await (const record of parseCsv(chunks, { delimiter, limits })) {
    rows.push([...record.cells])
    offsets.push(record.endOffset)
  }
  return { rows, offsets }
}

const splitAt = (input: Uint8Array, at: number): Uint8Array[] => [input.subarray(0, at), input.subarray(at)]
const single = (input: Uint8Array): Uint8Array[] => Array.from(input, (_, index) => input.subarray(index, index + 1))

describe("CSV parser", () => {
  const sample = bytes('\uFEFFid,name,note\r\n1,"a,b","line\nbreak"\n2,"say ""hi""",é€😀\r\n3,,""')
  const expected = [["id", "name", "note"], ["1", "a,b", "line\nbreak"], ["2", 'say "hi"', "é€😀"], ["3", "", ""]]

  it("reads quotes, embedded newlines, CRLF, LF and a BOM the same at every chunk boundary", async () => {
    const whole = await csv([sample])
    expect(whole.rows).toEqual(expected)
    expect(whole.offsets.at(-1)).toBe(sample.length)
    for (let at = 0; at <= sample.length; at += 1) expect(await csv(splitAt(sample, at))).toEqual(whole)
    expect(await csv(single(sample))).toEqual(whole)
  })

  it("round trips random tables with every delimiter", async () => {
    const next = random(7)
    const alphabet = ["a", " ", ",", ";", "|", "\t", '"', "\r", "\n", "=", "'", "é", "😀", "\uFEFF"]
    for (let run = 0; run < 200; run += 1) {
      const delimiter = [",", ";", "|", "\t"][run % 4]!
      const columns = 1 + Math.floor(next() * 4)
      const table = Array.from({ length: 1 + Math.floor(next() * 4) }, () => Array.from({ length: columns }, () => Array.from({ length: Math.floor(next() * 5) }, () => alphabet[Math.floor(next() * alphabet.length)]).join("")))
      const text = table.map((row) => csvLine(row, delimiter)).join("")
      const input = bytes(text)
      // A first cell starting with U+FEFF is quoted, so it is not taken for the file's BOM.
      expect((await csv(splitAt(input, Math.floor(next() * input.length)), delimiter)).rows).toEqual(table)
    }
  })

  it("accepts a file shorter than a BOM", async () => {
    expect((await csv([bytes("a")])).rows).toEqual([["a"]])
    expect((await csv([new Uint8Array([0xef])]).catch((error: unknown) => (error as { bulkCode: string }).bulkCode))).toBe("BULK_ENCODING")
    expect((await csv([])).rows).toEqual([])
  })

  it.each([
    ['a"b', "BULK_MALFORMED"],
    ['"a"b', "BULK_MALFORMED"],
    ['"a', "BULK_MALFORMED"],
    ["a\rb", "BULK_MALFORMED"],
    ["a\r", "BULK_MALFORMED"],
    ["abcdefghijk", "BULK_ROW_TOO_LARGE"],
    ["a,b,c,d", "BULK_TOO_MANY_COLUMNS"],
    ["aaaa\nbbbb\ncccc\ndddd\neeee\n", "BULK_FILE_TOO_LARGE"],
  ])("refuses %j", async (text, code) => {
    await expect(csv([bytes(text)], ",", { maxRowBytes: 10, maxColumns: 3, maxBytes: 20 })).rejects.toMatchObject({ bulkCode: code })
  })

  it("accepts values exactly at the limits", async () => {
    expect((await csv([bytes("abcdefghi\na,b,c\n")], ",", { maxRowBytes: 10, maxColumns: 3, maxBytes: 16 })).rows).toHaveLength(2)
  })

  it("refuses bytes that are not UTF-8 and bad delimiters", async () => {
    await expect(csv([new Uint8Array([0x61, 0x2c, 0xc3, 0x0a])])).rejects.toMatchObject({ bulkCode: "BULK_ENCODING", row: 1 })
    for (const delimiter of ['"', "\n", "\r", "'", "ab", "", "é"]) await expect(csv([bytes("a")], delimiter)).rejects.toMatchObject({ bulkCode: "BULK_MALFORMED" })
  })
})

describe("NDJSON parser", () => {
  const read = async (chunks: Uint8Array[], limits: Partial<BulkParseLimits> = {}) => {
    const out: unknown[] = []
    for await (const record of parseNdjson(chunks, { limits })) out.push([record.record, record.value, record.endOffset, record.raw])
    return out
  }

  it("reads objects the same at every chunk boundary", async () => {
    const input = bytes('\uFEFF{"a":"é😀"}\r\n{"b":[1,2]}\n{"c":null}')
    const whole = await read([input])
    expect(whole).toHaveLength(3)
    for (let at = 0; at <= input.length; at += 1) expect(await read(splitAt(input, at))).toEqual(whole)
  })

  it.each([["[1]\n"], ["null\n"], ['"a"\n'], ["{\n"], ["\n"], ["{}\n\n{}"]])("refuses %j", async (text) => {
    await expect(read([bytes(text)])).rejects.toMatchObject({ bulkCode: "BULK_MALFORMED" })
  })

  it("enforces the row and column limits", async () => {
    await expect(read([bytes('{"a":"xxxxxxxx"}')], { maxRowBytes: 10 })).rejects.toMatchObject({ bulkCode: "BULK_ROW_TOO_LARGE" })
    await expect(read([bytes('{"a":1,"b":2}')], { maxColumns: 1 })).rejects.toMatchObject({ bulkCode: "BULK_TOO_MANY_COLUMNS" })
  })
})

describe("formula guard", () => {
  it("guards formula starts and is reversed exactly", () => {
    for (const value of ["=1+1", "+a", "-a", "@x", "\tx", "\rx", "'=x", "''@", "-1+2"]) {
      expect(guardCsvFormula(value)).toBe(`'${value}`)
      expect(unguardCsvFormula(guardCsvFormula(value))).toBe(value)
    }
    for (const value of ["", "a=1", "'a", "-5", "-5.25", "it's"]) {
      expect(guardCsvFormula(value)).toBe(value)
      expect(unguardCsvFormula(value)).toBe(value)
    }
  })

  it("writes each kind of value", () => {
    expect([null, undefined, new Date(0), { a: 1 }, -5, false, "=x"].map((value) => csvCellText(value, true))).toEqual(["", "", "1970-01-01T00:00:00.000Z", '{"a":1}', "-5", "false", "'=x"])
    expect(csvCellText("=x", false)).toBe("=x")
  })
})

describe("incremental SHA-256", () => {
  it("agrees with node:crypto for every split", () => {
    for (const length of [0, 1, 55, 56, 63, 64, 65, 119, 128, 200]) {
      const input = new Uint8Array(randomBytes(length))
      const expected = createHash("sha256").update(input).digest("hex")
      for (let at = 0; at <= length; at += 1) expect(createSha256().update(input.subarray(0, at)).update(input.subarray(at)).digestHex()).toBe(expected)
      const stepped = createSha256()
      for (const chunk of single(input)) stepped.update(chunk)
      expect(stepped.digestHex()).toBe(expected)
    }
  })

  it("cannot be reused after its digest", () => {
    const hasher = createSha256()
    hasher.digestHex()
    expect(() => hasher.update(new Uint8Array(1))).toThrow(TypeError)
  })
})
