import { randomBytes } from "node:crypto"
import mysql from "mysql2/promise"
import {drizzle} from "drizzle-orm/mysql2"
import {type FrameworkDomain} from "@xonava/adapters/migrate"
import {applyMySqlSuiteTables,applyShippedMySqlMigrations,bootstrapMySqlFixture} from "../../fixtures/mysql/bootstrap.js"
export function mysqlCertificationUrl():string{const value=process.env.FRAMEWORK_TEST_MYSQL_URL;if(!value)throw new Error("MySQL integration tests require FRAMEWORK_TEST_MYSQL_URL");return value}
let onlyDomains:readonly FrameworkDomain[]|undefined
/**
 * Gives this test file a database of its own with only these domains (and the ones they need), so its stores are proven without the other
 * tables. It also holds the tables of the suites (`suite-tables.sql`), for their business rows. Call it before anything reads the URL; vitest runs every file in its own process.
 */
export function useOnlyMySqlDomains(domains:readonly FrameworkDomain[]):void{const url=new URL(mysqlCertificationUrl());url.pathname=`${url.pathname||"/framework_mysql_test"}_only_${domains.map(name=>name.replaceAll("-","")).join("_")}`;process.env.FRAMEWORK_TEST_MYSQL_URL=url.href;onlyDomains=domains}
export async function openMySqlFixture(){const url=new URL(mysqlCertificationUrl());const database=(url.pathname.slice(1)||"framework_mysql_test").replace(/[^a-zA-Z0-9_]/g,"");const admin=mysql.createPool({host:url.hostname,port:Number(url.port||3306),user:decodeURIComponent(url.username),password:decodeURIComponent(url.password),connectionLimit:4});await admin.query(`CREATE DATABASE IF NOT EXISTS \`${database}\``);await admin.end();const pool=mysql.createPool({uri:mysqlCertificationUrl(),connectionLimit:8});if(onlyDomains!==undefined){await applyShippedMySqlMigrations(pool,onlyDomains);await applyMySqlSuiteTables(pool);const [rows]=await pool.query("SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME NOT IN ('xonava_schema_version','governance_gate')");for(const {name} of rows as {name:string}[])await pool.query(`DELETE FROM \`${name}\``);return {pool,db:drizzle(pool)}}
await bootstrapMySqlFixture(pool);for(const table of ["sequences","temporal_snapshots","temporal_revisions","temporal_heads","job_progress","job_executions","jobs","schedules","workflow_signals","workflows","atomic_records","leases","audit","outbox","cache_generations","idempotency","records"])await pool.query(`DELETE FROM \`${table}\``);return {pool,db:drizzle(pool)}}

/**
 * A database name no other run shares. The integration files that create their own database on the shared server used fixed names, so two
 * runs against one server (two CI jobs, two agents) dropped each other's databases mid-test; the name now carries the process and a random
 * suffix. MySQL limits a name to 64 characters; `label` is the short per-file part.
 */
export function uniqueMySqlDatabase(label: string): string { return `framework_df_${label}_${process.pid}_${randomBytes(3).toString("hex")}` }
