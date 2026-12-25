import { describe, expect, it } from "vitest"
import type { NotificationOwner, NotificationRecord, NotificationStore } from "@xonava/core/notifications"

export interface NotificationStoreContractOptions {
  readonly name: string
  /** A store over tables that may hold other tests' rows: every case uses scopes of its own. */
  create(): Promise<NotificationStore> | NotificationStore
}

/** The behaviour every `NotificationStore` has: owner scope, one row per key, bounded marks, preferences, bounded prune. */
export function runNotificationStoreContractTests(options: NotificationStoreContractOptions): void {
  let sequence = 0
  const next = (): string => (sequence++).toString(36).padStart(4, "0")
  const run = Date.now().toString(36)
  const NOW = "2030-06-01T00:00:00.000Z"
  const owner = (patch: Partial<NotificationOwner> = {}): NotificationOwner => {
    const tenantId = `t-${run}-${next()}`
    return { scopeId: `fscope:v1:tenant:${tenantId}`, tenantId, recipientId: "user-1", ...patch }
  }
  // Ids sort in the order they are made.
  const record = (to: NotificationOwner, patch: Partial<NotificationRecord> = {}): NotificationRecord => {
    const id = `ntf_${run.padStart(9, "0")}${next()}`
    return {
      ...to, id, type: "note", payloadVersion: 1, payload: '{"n":"é ✓"}', subjectType: null, subjectId: null, dedupeKey: id, folder: "inbox", unread: true,
      createdAt: "2030-01-01T00:00:00.000Z", readAt: null, expiresAt: "2999-01-01T00:00:00.000Z", ...patch,
    }
  }
  const inbox = { folder: "inbox", unreadOnly: false, limit: 100 } as const
  const idsOf = (rows: readonly NotificationRecord[]): string[] => rows.map((row) => row.id)

  describe(`${options.name} notification store contract`, () => {
    it("round-trips every field", async () => {
      const store = await options.create()
      const me = owner()
      const full = record(me, { subjectType: "order", subjectId: "o1", payloadVersion: 3, folder: "none", unread: false, readAt: NOW })
      const platform = record({ scopeId: `fscope:v1:platform:${me.tenantId!}`, tenantId: null, recipientId: "Zoë" })
      expect(await store.insert([full])).toEqual([full.id])
      expect(await store.insert([platform])).toEqual([platform.id])
      expect(await store.get(me.scopeId, full.id)).toEqual(full)
      expect(await store.get(platform.scopeId, platform.id)).toEqual(platform)
      expect(await store.get(me.scopeId, platform.id)).toBeNull()
      expect(await store.insert([])).toEqual([])
    })

    it("stores one row per scope, recipient, type and key, and says which were new", async () => {
      const store = await options.create()
      const me = owner()
      const first = record(me, { dedupeKey: "k" })
      const twice = record(me, { dedupeKey: "twice" })
      await store.insert([first])
      const others = [record(me, { dedupeKey: "K" }), record(me, { dedupeKey: "k", type: "other" }), record({ ...me, recipientId: "USER-1" }, { dedupeKey: "k" }), record(owner(), { dedupeKey: "k" })]
      expect([...await store.insert([record(me, { dedupeKey: "k", payload: "{}" }), ...others, twice, record(me, { dedupeKey: "twice" })])].sort()).toEqual([...idsOf(others), twice.id].sort())
      expect(await store.get(me.scopeId, first.id)).toEqual(first)
    })

    it("stores as many rows in one call as notify sends", async () => {
      const store = await options.create()
      const me = owner()
      const rows = Array.from({ length: 100 }, (_, index) => record({ ...me, recipientId: `user-${index}` }))
      expect([...await store.insert(rows)].sort()).toEqual(idsOf(rows).sort())
      expect(await store.countUnread({ ...me, recipientId: "user-99" }, 5)).toBe(1)
    })

    it("stores a repeated key once under concurrent calls", async () => {
      const store = await options.create()
      const me = owner()
      const rows = Array.from({ length: 8 }, () => ["a", "b", "c"].map((recipientId) => record({ ...me, recipientId }, { dedupeKey: "same" })))
      const stored = (await Promise.all(rows.map((batch) => store.insert(batch)))).flat()
      expect(stored).toHaveLength(3)
      for (const recipientId of ["a", "b", "c"]) expect(idsOf(await store.list({ ...me, recipientId }, inbox))).toEqual([expect.toSatisfy((id: string) => stored.includes(id))])
    })

    it("lists newest first, by folder, unread and cursor", async () => {
      const store = await options.create()
      const me = owner()
      const [a, b, c, archived, none] = [record(me), record(me, { unread: false }), record(me), record(me, { folder: "archive" }), record(me, { folder: "none" })] as const
      await store.insert([c, a, none, archived, b])
      expect(idsOf(await store.list(me, inbox))).toEqual([c.id, b.id, a.id])
      expect(idsOf(await store.list(me, { ...inbox, limit: 2 }))).toEqual([c.id, b.id])
      expect(idsOf(await store.list(me, { ...inbox, before: c.id }))).toEqual([b.id, a.id])
      expect(idsOf(await store.list(me, { ...inbox, unreadOnly: true }))).toEqual([c.id, a.id])
      expect(idsOf(await store.list(me, { ...inbox, folder: "archive" }))).toEqual([archived.id])
      expect(await store.countUnread(me, 10)).toBe(2)
      expect(await store.countUnread(me, 1)).toBe(1)
    })

    it("marks one read and archives it, again without a change, and never one that is outside the inbox", async () => {
      const store = await options.create()
      const me = owner()
      const [row, none] = [record(me), record(me, { folder: "none" })] as const
      await store.insert([row, none])
      expect(await store.markRead(me, row.id, NOW)).toBe(true)
      expect(await store.markRead(me, row.id, "2031-01-01T00:00:00.000Z")).toBe(true)
      expect(await store.get(me.scopeId, row.id)).toEqual({ ...row, unread: false, readAt: NOW })
      expect(await store.archive(me, row.id)).toBe(true)
      expect(await store.archive(me, row.id)).toBe(true)
      expect(await store.markRead(me, row.id, NOW)).toBe(true)
      expect(await store.get(me.scopeId, row.id)).toEqual({ ...row, unread: false, readAt: NOW, folder: "archive" })
      expect([await store.markRead(me, none.id, NOW), await store.archive(me, none.id), await store.markRead(me, "ntf_missing", NOW), await store.archive(me, "ntf_missing")]).toEqual([false, false, false, false])
      expect(await store.get(me.scopeId, none.id)).toEqual(none)
    })

    it("marks a range in steps, oldest first, and nothing after it", async () => {
      const store = await options.create()
      const me = owner()
      const rows = Array.from({ length: 5 }, () => record(me))
      const archived = record(me, { folder: "archive", id: `${rows[0]!.id}a` })
      await store.insert([...rows, archived])
      const upTo = rows[3]!.id
      expect(await store.markReadUpTo(me, upTo, NOW, 2)).toEqual({ marked: 2, more: true })
      expect(idsOf(await store.list(me, { ...inbox, unreadOnly: true }))).toEqual([rows[4]!.id, rows[3]!.id, rows[2]!.id])
      expect(await store.markReadUpTo(me, upTo, NOW, 3)).toEqual({ marked: 2, more: false })
      expect(await store.markReadUpTo(me, upTo, NOW, 3)).toEqual({ marked: 0, more: false })
      expect(idsOf(await store.list(me, { ...inbox, unreadOnly: true }))).toEqual([rows[4]!.id])
      expect(await store.get(me.scopeId, archived.id)).toEqual(archived)
    })

    it("leaves what arrives during a mark-all unread", async () => {
      const store = await options.create()
      const me = owner()
      const before = Array.from({ length: 20 }, () => record(me))
      await store.insert(before)
      const later = Array.from({ length: 20 }, () => record(me))
      await Promise.all([store.markReadUpTo(me, before[19]!.id, NOW, 100), ...later.map((row) => store.insert([row])), store.markReadUpTo(me, before[19]!.id, NOW, 100)])
      expect(idsOf(await store.list(me, { ...inbox, unreadOnly: true })).sort()).toEqual(idsOf(later).sort())
    })

    it("keeps another recipient and another scope out", async () => {
      const store = await options.create()
      const me = owner()
      const row = record(me)
      await store.insert([row])
      for (const other of [{ ...me, recipientId: "user-2" }, { ...me, recipientId: "USER-1" }, owner()]) {
        expect(await store.list(other, inbox)).toEqual([])
        expect(await store.countUnread(other, 10)).toBe(0)
        expect(await store.markRead(other, row.id, NOW)).toBe(false)
        expect(await store.archive(other, row.id)).toBe(false)
        expect(await store.markReadUpTo(other, row.id, NOW, 10)).toEqual({ marked: 0, more: false })
      }
      expect(await store.get(me.scopeId, row.id)).toEqual(row)
    })

    it("keeps one choice per owner, type and channel", async () => {
      const store = await options.create()
      const me = owner()
      await store.setPreference(me, { type: "note", channel: "email", enabled: false }, NOW)
      await store.setPreference(me, { type: "note", channel: "email", enabled: true }, NOW)
      await store.setPreference(me, { type: "note", channel: "sms", enabled: false }, NOW)
      await store.setPreference({ ...me, recipientId: "user-2" }, { type: "note", channel: "email", enabled: false }, NOW)
      expect([...await store.preferences(me)].sort((left, right) => (left.channel < right.channel ? -1 : 1))).toEqual([{ type: "note", channel: "email", enabled: true }, { type: "note", channel: "sms", enabled: false }])
      const many = Array.from({ length: 100 }, (_, index) => `other-${index}`)
      expect(new Map(await store.preferencesOf(me.scopeId, "note", "email", [...many, "user-1", "user-2"]))).toEqual(new Map([["user-1", true], ["user-2", false]]))
      expect((await store.preferencesOf(me.scopeId, "note", "email", [])).size).toBe(0)
      expect((await store.preferencesOf(owner().scopeId, "note", "email", ["user-1"])).size).toBe(0)
      expect((await store.preferencesOf(me.scopeId, "other", "email", ["user-1"])).size).toBe(0)
      expect(await store.preferences(owner())).toEqual([])
    })

    it("prunes expired rows only, at most the limit", async () => {
      const store = await options.create()
      const me = owner()
      // Older than any other test's rows, so that the limit is spent on these.
      const old = Array.from({ length: 3 }, () => record(me, { expiresAt: "1990-01-01T00:00:00.000Z" }))
      const kept = record(me, { expiresAt: "1995-01-01T00:00:00.000Z" })
      await store.insert([...old, kept])
      expect(await store.prune("1990-01-01T00:00:00.000Z", 10)).toBe(0)
      expect(await store.prune("1995-01-01T00:00:00.000Z", 2)).toBe(2)
      expect(await store.prune("1995-01-01T00:00:00.000Z", 10)).toBe(1)
      expect(idsOf(await store.list(me, inbox))).toEqual([kept.id])
      await store.prune("1996-01-01T00:00:00.000Z", 10)
    })
  })
}
