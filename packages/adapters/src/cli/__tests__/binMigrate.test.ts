import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

const BIN = resolve(import.meta.dirname, "../../../dist/cli/bin.js")
const CONFIG = resolve(import.meta.dirname, "fixtures/migrateConfig.mjs")
const dir = mkdtempSync(join(tmpdir(), "xonava-migrate-"))
const db = join(dir, "fresh.sqlite")
const auditFile = join(dir, "audit.jsonl")

function xonava(args: string[], env: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [BIN, "--config", CONFIG, ...args], { env: { ...process.env, XONAVA_FIXTURE_DB: db, XONAVA_FIXTURE_AUDIT: auditFile, ...env }, encoding: "utf8", timeout: 60_000 })
  return { code: r.status, out: r.stdout, err: r.stderr }
}
const audits = (): { action: string }[] => (existsSync(auditFile) ? readFileSync(auditFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [])
const tables = (): string[] => { const s = new DatabaseSync(db); try { return (s.prepare("select name from sqlite_master where type='table'").all() as { name: string }[]).map((t) => t.name) } finally { s.close() } }

describe("xonava migrate and doctor as a real process", { timeout: 60_000 }, () => {
  beforeAll(() => { if (!existsSync(BIN)) throw new Error(`${BIN} is missing: run npm run build before the adapters tests`) })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it("walks a fresh D1-shaped database from pending to applied, and a second apply is a no-op", () => {
    const pending = xonava(["migrate", "status"])
    expect(pending.code).toBe(5)
    expect(pending.out).toContain("state: uninitialised")
    expect(pending.out).toMatch(/base\/0001_baseline\s+pending/)

    const refused = xonava(["migrate", "apply"])
    expect(refused.code).toBe(2)
    expect(refused.err).toContain("confirmation")
    expect(audits()).toEqual([])

    const dry = xonava(["migrate", "apply", "--dry-run"])
    expect(dry.code).toBe(0)
    expect(dry.out).toContain("dry run: nothing is applied")
    expect(tables().filter((t) => t.includes("workflow"))).toEqual([])
    expect(audits().map((a) => a.action)).not.toContain("admin.schema.apply")

    const applied = xonava(["migrate", "apply", "--yes"])
    expect(applied.err).toBe("")
    expect(applied.code).toBe(0)
    expect(applied.out).toMatch(/^applied \d+ migration\(s\): base\/0001_baseline, /)
    expect(audits().filter((a) => a.action === "admin.schema.apply")).toHaveLength(1)
    expect(tables()).toContain("xonava_schema_version")
    // The audit record went to the framework audit table the apply itself created: a first apply on an empty database is audited and succeeds.
    const rows = (() => { const s = new DatabaseSync(db); try { return s.prepare("SELECT action, resource_type FROM audit_records").all() } finally { s.close() } })()
    expect(rows).toEqual([{ action: "admin.schema.apply", resource_type: "framework-schema" }])

    const current = xonava(["migrate", "status"])
    expect(current.code).toBe(0)
    expect(current.out).toContain("state: current")
    expect(current.out).not.toContain("pending")

    const again = xonava(["migrate", "apply", "--yes"])
    expect(again.code).toBe(0)
    expect(again.out).toBe("nothing to apply: every framework migration is already applied\n")
  })

  it("prints machine-readable status with --json", () => {
    const r = xonava(["--json", "migrate", "status"])
    expect(r.code).toBe(0)
    expect(JSON.parse(r.out)).toMatchObject({ ok: true, action: "schema.status", exitCode: 0, result: { state: "current", pending: [], canApply: true } })
  })

  it("doctor passes a wired project (exit 0) and fails the audit check without an audit sink (exit 6)", () => {
    const good = xonava(["doctor"])
    expect(good.code).toBe(0)
    expect(good.out).toContain("PASS  Framework schema up to date")
    expect(good.out).toMatch(/\d+ passed, 0 failed/)
    const bad = xonava(["doctor"], { XONAVA_FIXTURE_NO_AUDIT: "1" })
    expect(bad.code).toBe(6)
    expect(bad.out).toContain("FAIL  Operator actions can be audited")
    expect(bad.out).toContain("fix: Give createOperationContext")
  })

  it("is denied by the application's policy with exit 3 and changes nothing", () => {
    const versions = (): number => { const s = new DatabaseSync(db); try { return (s.prepare("select count(*) as n from xonava_schema_version").get() as { n: number }).n } finally { s.close() } }
    const before = versions()
    expect(xonava(["migrate", "status"], { XONAVA_FIXTURE_DENY: "1" }).code).toBe(3)
    expect(xonava(["migrate", "apply", "--yes"], { XONAVA_FIXTURE_DENY: "1" }).code).toBe(3)
    expect(versions()).toBe(before)
  })

  it("refuses to apply over a newer framework schema (downgrade) with exit 5", () => {
    const s = new DatabaseSync(db)
    try { s.prepare("insert into xonava_schema_version (migration_id, applied_at_ms) values ('9999_from_the_future', 1)").run() } finally { s.close() }
    const status = xonava(["migrate", "status"])
    expect(status.code).toBe(5)
    expect(status.out).toContain("9999_from_the_future")
    const apply = xonava(["migrate", "apply", "--yes"])
    expect(apply.code).toBe(5)
  })
})
