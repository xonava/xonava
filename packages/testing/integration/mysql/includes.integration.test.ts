import { bigint, datetime, mysqlTable, varchar } from "drizzle-orm/mysql-core"
import { afterAll, beforeAll } from "vitest"
import mysql from "mysql2/promise"
import { drizzle } from "drizzle-orm/mysql2"
import { createDrizzleMySqlPersistenceProvider, DrizzleMySqlEntityRegistry, type MySqlDatabaseLike } from "@xonava/adapters/drizzle-mysql"
import { applicationIncludeSeed, authorDescriptor, bookDescriptor, defineIncludeSuite, entryDescriptor, includeSeed, shelfDescriptor } from "../shared/includes.js"
import { mysqlCertificationUrl } from "./database.js"

const authors = mysqlTable("inc_authors", { id: varchar("id", { length: 100 }).primaryKey(), tenantId: varchar("tenant_id", { length: 100 }).notNull(), name: varchar("name", { length: 255 }).notNull() })
const books = mysqlTable("inc_books", { id: varchar("id", { length: 100 }).primaryKey(), tenantId: varchar("tenant_id", { length: 100 }).notNull(), authorId: varchar("author_id", { length: 100 }).notNull(), title: varchar("title", { length: 255 }).notNull(), deletedAt: datetime("deleted_at", { mode: "date", fsp: 3 }), version: bigint("version", { mode: "number" }).notNull() })
const shelves = mysqlTable("inc_app_shelves", { id: varchar("id", { length: 100 }).primaryKey(), appId: varchar("app_id", { length: 100 }).notNull(), name: varchar("name", { length: 255 }).notNull() })
const entries = mysqlTable("inc_app_entries", { id: varchar("id", { length: 100 }).primaryKey(), appId: varchar("app_id", { length: 100 }).notNull(), shelfId: varchar("shelf_id", { length: 100 }).notNull(), authorId: varchar("author_id", { length: 100 }).notNull(), label: varchar("label", { length: 255 }).notNull() })
const pool = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 4 })
const registry = new DrizzleMySqlEntityRegistry()
  .register(authorDescriptor, authors, { id: authors.id, tenantId: authors.tenantId, name: authors.name })
  .register(bookDescriptor, books, { id: books.id, tenantId: books.tenantId, authorId: books.authorId, title: books.title, deletedAt: books.deletedAt, version: books.version })
  .register(shelfDescriptor, shelves, { id: shelves.id, appId: shelves.appId, name: shelves.name })
  .register(entryDescriptor, entries, { id: entries.id, appId: entries.appId, shelfId: entries.shelfId, authorId: entries.authorId, label: entries.label })
const provider = createDrizzleMySqlPersistenceProvider({ db: drizzle(pool) as unknown as MySqlDatabaseLike, registry })

beforeAll(async () => {
  await pool.query("DROP TABLE IF EXISTS inc_authors")
  await pool.query("DROP TABLE IF EXISTS inc_books")
  await pool.query("CREATE TABLE inc_authors (id VARCHAR(100) PRIMARY KEY, tenant_id VARCHAR(100) NOT NULL, name VARCHAR(255) NOT NULL) ENGINE=InnoDB")
  await pool.query("CREATE TABLE inc_books (id VARCHAR(100) PRIMARY KEY, tenant_id VARCHAR(100) NOT NULL, author_id VARCHAR(100) NOT NULL, title VARCHAR(255) NOT NULL, deleted_at DATETIME(3), version BIGINT NOT NULL) ENGINE=InnoDB")
  await pool.query("DROP TABLE IF EXISTS inc_app_shelves")
  await pool.query("DROP TABLE IF EXISTS inc_app_entries")
  await pool.query("CREATE TABLE inc_app_shelves (id VARCHAR(100) PRIMARY KEY, app_id VARCHAR(100) NOT NULL, name VARCHAR(255) NOT NULL) ENGINE=InnoDB")
  await pool.query("CREATE TABLE inc_app_entries (id VARCHAR(100) PRIMARY KEY, app_id VARCHAR(100) NOT NULL, shelf_id VARCHAR(100) NOT NULL, author_id VARCHAR(100) NOT NULL, label VARCHAR(255) NOT NULL) ENGINE=InnoDB")
  for (const s of applicationIncludeSeed.shelves) await pool.query("INSERT INTO inc_app_shelves VALUES (?,?,?)", [s.id, s.appId, s.name])
  for (const e of applicationIncludeSeed.entries) await pool.query("INSERT INTO inc_app_entries VALUES (?,?,?,?,?)", [e.id, e.appId, e.shelfId, e.authorId, e.label])
  for (const a of includeSeed.authors) await pool.query("INSERT INTO inc_authors VALUES (?,?,?)", [a.id, a.tenantId, a.name])
  for (const b of includeSeed.books) await pool.query("INSERT INTO inc_books VALUES (?,?,?,?,?,?)", [b.id, b.tenantId, b.authorId, b.title, b.deletedAt, b.version])
})
afterAll(async () => {
  await pool.query("DROP TABLE IF EXISTS inc_authors")
  await pool.query("DROP TABLE IF EXISTS inc_books")
  await pool.query("DROP TABLE IF EXISTS inc_app_shelves")
  await pool.query("DROP TABLE IF EXISTS inc_app_entries")
  await pool.end()
})

defineIncludeSuite("MySQL", { provider: () => provider })
