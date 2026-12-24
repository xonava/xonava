// @ts-nocheck
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { loadConfigModule } from ".."

function module(source: string): string {
  const path = join(mkdtempSync(join(tmpdir(), "xonava-cli-")), "config.mjs")
  writeFileSync(path, source)
  return path
}

describe("loadConfigModule", () => {
  it("loads a default-exported object and a named close hook", async () => {
    const loaded = await loadConfigModule(module("export default { marker: 1 }\nexport function close() {}\n"))
    expect(loaded.config).toEqual({ marker: 1 })
    expect(typeof loaded.close).toBe("function")
  })
  it("calls a default-exported factory, sync or async", async () => {
    expect((await loadConfigModule(module("export default async () => ({ marker: 2 })\n"))).config).toEqual({ marker: 2 })
    expect((await loadConfigModule(module("export default () => ({ marker: 3 })\n"))).close).toBeUndefined()
  })
  it("fails closed on a missing module and a module without a config", async () => {
    await expect(loadConfigModule(join(tmpdir(), "xonava-missing-config.mjs"))).rejects.toMatchObject({ code: "CONFIGURATION_ERROR" })
    await expect(loadConfigModule(module("export const other = 1\n"))).rejects.toMatchObject({ code: "CONFIGURATION_ERROR" })
    await expect(loadConfigModule(module("export default 5\n"))).rejects.toMatchObject({ code: "CONFIGURATION_ERROR" })
  })
})
