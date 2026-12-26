import { access, readdir, readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
const required = [
  "packages/testing/fixtures/postgres/bootstrap.ts",
  "packages/testing/fixtures/postgres/suite-tables.sql",
  "packages/testing/fixtures/postgres/old-chain/catalog.json",
  "packages/testing/fixtures/postgres/old-chain/schema.sql",
  "packages/testing/fixtures/postgres/reset.ts",
  "packages/testing/fixtures/d1/bootstrap.ts",
  "packages/testing/fixtures/d1/suite-tables.sql",
  "packages/testing/fixtures/d1/old-chain/catalog.json",
  "packages/testing/fixtures/d1/old-chain/schema.sql",
  "packages/testing/fixtures/d1/reset.ts",
  "packages/testing/fixtures/mysql/bootstrap.ts",
  "packages/testing/fixtures/mysql/suite-tables.sql",
  "packages/testing/fixtures/mysql/old-chain/catalog.json",
  "packages/testing/fixtures/mysql/old-chain/schema.sql",
  "packages/testing/integration/shared/tableUses.ts",
  "packages/testing/integration/pg/repository.integration.test.ts",
  "packages/testing/integration/pg/transaction.integration.test.ts",
  "packages/testing/integration/pg/durability.integration.test.ts",
  "packages/testing/integration/d1/repository.integration.test.ts",
  "packages/testing/integration/d1/atomicBatch.integration.test.ts",
  "packages/testing/integration/d1/durability.integration.test.ts",
  "packages/testing/integration/mysql/repository.integration.test.ts",
  "packages/testing/integration/mysql/transaction.integration.test.ts",
  "packages/testing/integration/mysql/idempotency.integration.test.ts",
  "packages/testing/integration/mysql/job.integration.test.ts",
  "packages/testing/integration/mysql/schedule.integration.test.ts",
  "packages/testing/integration/mysql/workflow.integration.test.ts",
  "packages/testing/crash/pgWorkerEntry.mjs",
  "packages/testing/crash/d1WorkerEntry.mjs",
  "packages/testing/crash/mysqlWorkerEntry.mjs",
  "packages/testing/crash/processHarness.ts",
  "packages/testing/crash/failpoints.ts",
  "packages/testing/crash/oracle.ts",
  "packages/testing/conformance/guarantees/pg.conformance.test.ts",
  "packages/testing/conformance/guarantees/d1.conformance.test.ts",
  "packages/testing/conformance/guarantees/mysql.conformance.test.ts",
]
for (const path of required) {
  await access(new URL(`../../${path}`, import.meta.url))
  const source = await readFile(new URL(`../../${path}`, import.meta.url), "utf8")
  if (/apps\//i.test(source)) throw new Error(`consumer import detected in ${path}`)
}
// Every migration file on disk must be listed by its database's schema module, and the other way round. A published migration never
// destroys data, and records its domain and itself.
const migrationLists = [["postgres", "pg", "PG"], ["mysql", "mysql", "MYSQL"], ["d1", "d1", "D1"]]
for (const [database, dialect, constant] of migrationLists) {
  const source = await readFile(new URL(`../../packages/adapters/src/drizzle-${dialect}/schema/frameworkSchema.ts`, import.meta.url), "utf8")
  const listed = new RegExp(`${constant}_FRAMEWORK_MIGRATIONS[^=]*=\\s*Object\\.freeze\\(\\[([^\\]]*)\\]`).exec(source)?.[1]?.match(/"[^"]+"/g)?.map((name) => name.slice(1, -1))
  const directory = new URL(`../../packages/adapters/migrations/${database}/`, import.meta.url)
  const onDisk = (await readdir(fileURLToPath(directory), { recursive: true })).filter((name) => name.endsWith(".sql")).map((name) => name.slice(0, -4).replaceAll("\\", "/"))
  if (!listed || JSON.stringify([...listed].sort()) !== JSON.stringify([...onDisk].sort())) throw new Error(`${constant}_FRAMEWORK_MIGRATIONS (${JSON.stringify(listed)}) does not match the files in packages/adapters/migrations/${database} (${JSON.stringify(onDisk)})`)
  for (const id of listed) {
    const sql = (await readFile(new URL(`${id}.sql`, directory), "utf8")).split("\n").filter((line) => !line.trim().startsWith("--")).join("\n")
    if (/\b(?:DROP\s+TABLE|TRUNCATE)\b/i.test(sql)) throw new Error(`packages/adapters/migrations/${database}/${id}.sql contains DROP TABLE or TRUNCATE; a published migration must never destroy data`)
    for (const record of [id.split("/")[0], id]) if (!sql.includes(`'${record}'`)) throw new Error(`packages/adapters/migrations/${database}/${id}.sql does not record ${record} in the schema version table`)
  }
}
const rootPackage = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"))
const commands = ["test:integration:pg", "test:integration:d1", "test:integration:mysql", "test:conformance:pg", "test:conformance:d1", "test:conformance:mysql", "test:race:pg", "test:race:d1", "test:race:mysql", "test:crash:pg", "test:crash:d1", "test:crash:mysql"]
for (const command of commands) {
  const script = rootPackage.scripts?.[command]
  if (typeof script !== "string" || !script.includes("testing")) throw new Error(`missing independent framework command: ${command}`)
  if (/apps\//i.test(script)) throw new Error(`consumer dependency in command: ${command}`)
}
// Conformance vectors: the manifest declares the canonicalization and digest versions, and every listed vector file exists.
const vectorManifest = JSON.parse(await readFile(new URL("../../spec/conformance-vectors/manifest.json", import.meta.url), "utf8"))
if (vectorManifest.schema !== "framework.conformance-vector-manifest" || vectorManifest.canonicalizationVersion !== "jcs-rfc8785-v1" || vectorManifest.digestAlgorithmVersion !== "sha256-v1") throw new Error("Invalid conformance vector manifest")
for (const name of vectorManifest.vectors) await access(new URL(`../../spec/conformance-vectors/${vectorManifest.baseDirectory}/${name}`, import.meta.url))
console.log("Framework-owned PostgreSQL, D1 and MySQL fixtures verified")
