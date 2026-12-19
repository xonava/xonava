import { bigint, int, mysqlTable, text, varchar } from "drizzle-orm/mysql-core"
import { afterAll, beforeAll } from "vitest"
import mysql from "mysql2/promise"
import { drizzle } from "drizzle-orm/mysql2"
import { createDrizzleMySqlPersistenceProvider, DrizzleMySqlEntityRegistry, type MySqlDatabaseLike } from "@xonava/adapters/drizzle-mysql"
import { defineAbacPushdownSuite, docDescriptor, personDescriptor, seedDocs, seedPeople } from "../shared/abacProjectionPushdown.js"
import { mysqlCertificationUrl } from "./database.js"

const docs = mysqlTable("pd_doc", { id: varchar("id", { length: 100 }).primaryKey(), tenantId: varchar("tenant_id", { length: 100 }).notNull(), version: bigint("version", { mode: "number" }).notNull(), authorId: varchar("author_id", { length: 100 }), title: varchar("title", { length: 255 }).notNull(), status: varchar("status", { length: 100 }).notNull(), owner: varchar("owner", { length: 100 }), classification: varchar("classification", { length: 100 }), ranking: int("ranking").notNull(), body: text("body").notNull(), secret: varchar("secret", { length: 255 }).notNull() })
const people = mysqlTable("pd_person", { id: varchar("id", { length: 100 }).primaryKey(), tenantId: varchar("tenant_id", { length: 100 }).notNull(), name: varchar("name", { length: 255 }).notNull(), secret: varchar("secret", { length: 255 }).notNull() })
const statements: string[] = []
const pool = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 4 })
const registry = new DrizzleMySqlEntityRegistry()
  .register(docDescriptor, docs, { id: docs.id, tenantId: docs.tenantId, version: docs.version, authorId: docs.authorId, title: docs.title, status: docs.status, owner: docs.owner, classification: docs.classification, ranking: docs.ranking, body: docs.body, secret: docs.secret })
  .register(personDescriptor, people, { id: people.id, tenantId: people.tenantId, name: people.name, secret: people.secret })
const provider = createDrizzleMySqlPersistenceProvider({ db: drizzle(pool, { logger: { logQuery: (query: string) => { statements.push(query) } } }) as unknown as MySqlDatabaseLike, registry })

beforeAll(async () => {
  await pool.query("DROP TABLE IF EXISTS pd_doc")
  await pool.query("DROP TABLE IF EXISTS pd_person")
  await pool.query("CREATE TABLE pd_doc (id VARCHAR(100) PRIMARY KEY, tenant_id VARCHAR(100) NOT NULL, version BIGINT NOT NULL, author_id VARCHAR(100), title VARCHAR(255) NOT NULL, status VARCHAR(100) NOT NULL, owner VARCHAR(100), classification VARCHAR(100), ranking INT NOT NULL, body TEXT NOT NULL, secret VARCHAR(255) NOT NULL) ENGINE=InnoDB")
  await pool.query("CREATE TABLE pd_person (id VARCHAR(100) PRIMARY KEY, tenant_id VARCHAR(100) NOT NULL, name VARCHAR(255) NOT NULL, secret VARCHAR(255) NOT NULL) ENGINE=InnoDB")
  for (const d of seedDocs) await pool.query("INSERT INTO pd_doc VALUES (?,?,?,?,?,?,?,?,?,?,?)", [d.id, d.tenantId, d.version, d.authorId, d.title, d.status, d.owner, d.classification, d.ranking, d.body, d.secret])
  for (const p of seedPeople) await pool.query("INSERT INTO pd_person VALUES (?,?,?,?)", [p.id, p.tenantId, p.name, p.secret])
})
afterAll(async () => {
  await pool.query("DROP TABLE IF EXISTS pd_doc")
  await pool.query("DROP TABLE IF EXISTS pd_person")
  await pool.end()
})

defineAbacPushdownSuite("MySQL", { provider: () => provider, drainSql: () => statements.splice(0), columns: { tenantId: "tenant_id", authorId: "author_id" } })
