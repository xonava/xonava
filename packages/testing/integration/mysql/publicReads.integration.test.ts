import { bigint, datetime, mysqlTable, varchar } from "drizzle-orm/mysql-core"
import { afterAll, beforeAll } from "vitest"
import mysql from "mysql2/promise"
import { drizzle } from "drizzle-orm/mysql2"
import { createDrizzleMySqlPersistenceProvider, DrizzleMySqlEntityRegistry, type MySqlDatabaseLike } from "@xonava/adapters/drizzle-mysql"
import { definePublicCursorSuite, definePublicReadSuite, prAuthorDescriptor, prPostDescriptor, publicReadSeed } from "../shared/publicReads.js"
import { mysqlCertificationUrl } from "./database.js"

const v = (name: string, length = 255) => varchar(name, { length })
const authors = mysqlTable("pr_authors", { id: v("id", 100).primaryKey(), tenantId: v("tenant_id", 100).notNull(), name: v("name").notNull(), secret: v("secret").notNull(), status: v("status").notNull() })
const posts = mysqlTable("pr_posts", { id: v("id", 100).primaryKey(), tenantId: v("tenant_id", 100).notNull(), authorId: v("author_id", 100).notNull(), title: v("title").notNull(), secret: v("secret").notNull(), status: v("status").notNull(), deletedAt: datetime("deleted_at", { mode: "date", fsp: 3 }), version: bigint("version", { mode: "number" }).notNull() })
const pool = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 4 })
const registry = new DrizzleMySqlEntityRegistry()
  .register(prAuthorDescriptor, authors, { id: authors.id, tenantId: authors.tenantId, name: authors.name, secret: authors.secret, status: authors.status })
  .register(prPostDescriptor, posts, { id: posts.id, tenantId: posts.tenantId, authorId: posts.authorId, title: posts.title, secret: posts.secret, status: posts.status, deletedAt: posts.deletedAt, version: posts.version })
const provider = createDrizzleMySqlPersistenceProvider({ db: drizzle(pool) as unknown as MySqlDatabaseLike, registry })

beforeAll(async () => {
  await pool.query("DROP TABLE IF EXISTS pr_authors")
  await pool.query("DROP TABLE IF EXISTS pr_posts")
  await pool.query("CREATE TABLE pr_authors (id VARCHAR(100) PRIMARY KEY, tenant_id VARCHAR(100) NOT NULL, name VARCHAR(255) NOT NULL, secret VARCHAR(255) NOT NULL, status VARCHAR(255) NOT NULL) ENGINE=InnoDB")
  await pool.query("CREATE TABLE pr_posts (id VARCHAR(100) PRIMARY KEY, tenant_id VARCHAR(100) NOT NULL, author_id VARCHAR(100) NOT NULL, title VARCHAR(255) NOT NULL, secret VARCHAR(255) NOT NULL, status VARCHAR(255) NOT NULL, deleted_at DATETIME(3), version BIGINT NOT NULL) ENGINE=InnoDB")
  for (const a of publicReadSeed.authors) await pool.query("INSERT INTO pr_authors VALUES (?,?,?,?,?)", [a.id, a.tenantId, a.name, a.secret, a.status])
  for (const p of publicReadSeed.posts) await pool.query("INSERT INTO pr_posts VALUES (?,?,?,?,?,?,?,?)", [p.id, p.tenantId, p.authorId, p.title, p.secret, p.status, p.deletedAt, p.version])
})
afterAll(async () => { await pool.query("DROP TABLE IF EXISTS pr_authors"); await pool.query("DROP TABLE IF EXISTS pr_posts"); await pool.end() })

definePublicReadSuite("MySQL", { provider: () => provider })
definePublicCursorSuite("MySQL", { provider: () => provider })
