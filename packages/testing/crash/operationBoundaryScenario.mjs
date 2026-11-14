// The operation boundary scenario of docs/spec/operation-ordering.md, run against one database.
// A worker process executes it and pauses at a failpoint, where the test kills it with SIGKILL.
// Every database worker supplies a `db` adapter; the scenario and its recovery rules are shared.
//
// db.query(sql, params) -> rows ; db.run(sql, params) -> affected rows
// db.transaction(steps, { beforeCommit }) runs the steps atomically; `expectRows` on a step aborts
// the whole unit when it affects another number of rows (the token fence of the idempotency receipt).
// `beforeCommit` runs once the first step is staged: in a transaction that is mid-transaction, in a
// batch (D1, no interactive transactions) it is before the batch is sent.

export const BOUNDARY_FAILPOINTS = [
  "after-idempotency-reservation",
  "after-mutation-before-commit",
  "after-commit-before-post-commit-effects",
  "after-post-commit-effects-before-finalize",
  "after-finalize-before-response",
]

const LEASE_MS = 60_000

export function ddl(p) {
  return [
    `CREATE TABLE IF NOT EXISTS ${p}_records (id VARCHAR(100) PRIMARY KEY, idem_key VARCHAR(100) NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS ${p}_audit (id VARCHAR(100) PRIMARY KEY, record_id VARCHAR(100) NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS ${p}_outbox (id VARCHAR(100) PRIMARY KEY, delivered INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS ${p}_idem (idem_key VARCHAR(100) PRIMARY KEY, token VARCHAR(100) NOT NULL, status VARCHAR(20) NOT NULL, lease_expires_ms BIGINT NOT NULL, response VARCHAR(255))`,
    `CREATE TABLE IF NOT EXISTS ${p}_effects (id VARCHAR(100) PRIMARY KEY)`,
  ]
}

export const dropStatements = (p) => ["records", "audit", "outbox", "idem", "effects"].map((t) => `DROP TABLE IF EXISTS ${p}_${t}`)

export async function runScenario({ db, p, key, failpoint, mode, out }) {
  const pause = async (name) => {
    if (mode !== "execute" || failpoint !== name) return
    out(`FAILPOINT:${name}`)
    await new Promise(() => { setInterval(() => undefined, 60_000) })
  }
  const first = async (sql, params) => (await db.query(sql, params))[0]

  const classify = async () => {
    const row = await first(`SELECT token, status, lease_expires_ms FROM ${p}_idem WHERE idem_key = ?`, [key])
    if (!row) return { state: "absent" }
    if (row.status === "completed") return { state: "completed", token: row.token }
    if (row.status === "committed") return { state: "committed", token: row.token }
    return { state: Number(row.lease_expires_ms) <= Date.now() ? "reserved-expired" : "reserved-live", token: row.token }
  }

  const snapshot = async () => {
    const count = async (table) => Number((await first(`SELECT COUNT(*) AS n FROM ${p}_${table}`, [])).n)
    const idem = await first(`SELECT status, response FROM ${p}_idem WHERE idem_key = ?`, [key])
    const effects = (await db.query(`SELECT id FROM ${p}_effects`, [])).map((row) => String(row.id).split("-")[0]).sort()
    return {
      records: await count("records"), audit: await count("audit"), outbox: await count("outbox"),
      delivered: Number((await first(`SELECT COUNT(*) AS n FROM ${p}_outbox WHERE delivered = 1`, [])).n),
      effects, reservation: (await classify()).state, idempotency: idem ? { status: idem.status, response: idem.response } : null,
    }
  }

  // Idempotency acquire: a live reservation blocks, an expired one is taken over, a committed one is reconciled.
  const acquire = async () => {
    const current = await classify()
    const token = `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
    if (current.state === "absent") {
      await db.run(`INSERT INTO ${p}_idem (idem_key, token, status, lease_expires_ms) VALUES (?, ?, 'reserved', ?)`, [key, token, Date.now() + LEASE_MS])
      return { outcome: "acquired", token }
    }
    if (current.state === "reserved-expired") {
      const taken = await db.run(`UPDATE ${p}_idem SET token = ?, lease_expires_ms = ? WHERE idem_key = ? AND token = ? AND status = 'reserved'`, [token, Date.now() + LEASE_MS, key, current.token])
      if (taken === 1) return { outcome: "acquired", token }
      return { outcome: "in-progress" }
    }
    if (current.state === "reserved-live") return { outcome: "in-progress" }
    return { outcome: current.state === "committed" ? "business-committed" : "replay", token: current.token }
  }

  const execute = async (token) => {
    await db.transaction([
      { sql: `INSERT INTO ${p}_records (id, idem_key) VALUES (?, ?)`, params: [`r-${token}`, key] },
      { sql: `INSERT INTO ${p}_audit (id, record_id) VALUES (?, ?)`, params: [`a-${token}`, `r-${token}`] },
      { sql: `INSERT INTO ${p}_outbox (id, delivered) VALUES (?, 0)`, params: [`o-${token}`] },
      // The commit receipt: token-fenced, atomic with the mutation.
      { sql: `UPDATE ${p}_idem SET status = 'committed' WHERE idem_key = ? AND token = ? AND status = 'reserved'`, params: [key, token], expectRows: 1 },
    ], { beforeCommit: () => pause("after-mutation-before-commit") })
    await pause("after-commit-before-post-commit-effects")
    // Best-effort post-commit effect: runs once, in this process, and is lost with it.
    await db.run(`INSERT INTO ${p}_effects (id) VALUES (?)`, [`be-${token}`])
    await pause("after-post-commit-effects-before-finalize")
    await finalize(token, `r-${token}`)
    await pause("after-finalize-before-response")
  }

  const finalize = async (token, recordId) => {
    const done = await db.run(`UPDATE ${p}_idem SET status = 'completed', response = ? WHERE idem_key = ? AND token = ? AND status = 'committed'`, [JSON.stringify({ id: recordId }), key, token])
    if (done !== 1) throw new Error("finalize lost the reservation")
  }

  // Reconciles a committed-but-unfinalized reservation from committed state; never re-executes the mutation.
  const reconcile = async (token) => {
    const rows = await db.query(`SELECT id FROM ${p}_records WHERE idem_key = ?`, [key])
    if (rows.length !== 1) throw new Error(`cannot reconcile: ${rows.length} committed records`)
    await finalize(token, rows[0].id)
  }

  // The outbox relay delivers each undelivered record once, after restart.
  const relay = async () => {
    for (const row of await db.query(`SELECT id FROM ${p}_outbox WHERE delivered = 0`, [])) {
      const marker = `ob-${row.id}`
      if (!(await first(`SELECT id FROM ${p}_effects WHERE id = ?`, [marker]))) await db.run(`INSERT INTO ${p}_effects (id) VALUES (?)`, [marker])
      await db.run(`UPDATE ${p}_outbox SET delivered = 1 WHERE id = ?`, [row.id])
    }
  }

  if (mode === "setup") { for (const statement of ddl(p)) await db.run(statement, []); return }
  if (mode === "teardown") { for (const statement of dropStatements(p)) await db.run(statement, []); return }
  if (mode === "probe") { out(`CLASS:${(await classify()).state}`); return }
  if (mode === "snapshot") { out(`SNAPSHOT:${JSON.stringify(await snapshot())}`); return }
  if (mode === "expire-lease") { await db.run(`UPDATE ${p}_idem SET lease_expires_ms = 0 WHERE idem_key = ? AND status = 'reserved'`, [key]); return }

  if (mode === "recover") {
    const outcomes = []
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const acquired = await acquire()
      outcomes.push(acquired.outcome)
      if (acquired.outcome === "acquired") { await execute(acquired.token); break }
      if (acquired.outcome === "business-committed") { await reconcile(acquired.token); break }
      if (acquired.outcome === "replay") break
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    await relay()
    out(`OUTCOME:${outcomes.join(",")}`)
    return
  }

  // execute: one fresh attempt that is killed at the failpoint.
  const acquired = await acquire()
  if (acquired.outcome !== "acquired") throw new Error(`unexpected acquire outcome ${acquired.outcome}`)
  await pause("after-idempotency-reservation")
  await execute(acquired.token)
  out("COMPLETE")
}
