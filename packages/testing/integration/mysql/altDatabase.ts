import {readFile} from "node:fs/promises"
import {dirname,join} from "node:path"
import {fileURLToPath} from "node:url"
import mysql from "mysql2/promise"
import type {Pool} from "mysql2/promise"
import {mysqlCertificationUrl} from "./database.js"
import {readMySqlMigrationStatements} from "../../fixtures/mysql/bootstrap.js"

/** Tables re-created under renamed names in the alternate database. */
export const ALT_TABLES=["jobs","job_executions","job_progress","schedules","workflows","workflow_signals","sequences","temporal_heads","temporal_revisions","temporal_snapshots","atomic_records","leases","cache_generations"] as const
export type AltTable=(typeof ALT_TABLES)[number]
export const altName=(table:AltTable)=>`alt_${table}`

/**
 * Creates a throwaway database (framework_alt_<pid>) holding every store table under an `alt_` prefix, built from the
 * fixture migration DDL. The returned pool is connected to the regular test database, so the stores must qualify
 * their SQL with the alternate database to reach the renamed tables.
 */
export async function openAltDatabase():Promise<{pool:Pool;database:string;drop:()=>Promise<void>}>{
  const database=`framework_alt_${process.pid}`
  const pool=mysql.createPool({uri:mysqlCertificationUrl(),connectionLimit:8})
  await pool.query(`DROP DATABASE IF EXISTS \`${database}\``)
  await pool.query(`CREATE DATABASE \`${database}\``)
  const source=await readFile(join(dirname(fileURLToPath(import.meta.url)),"../../fixtures/mysql/migrations/0001_framework.sql"),"utf8")
  const wanted=new Set<string>(ALT_TABLES)
  for(const statement of source.split(";").map(value=>value.trim()).filter(Boolean)){
    const match=/^CREATE TABLE (?:IF NOT EXISTS )?([a-z_]+)/.exec(statement)
    if(!match||!wanted.has(match[1]!))continue
    await pool.query(statement.replace(match[0],`CREATE TABLE \`${database}\`.\`${altName(match[1] as AltTable)}\``))
  }
  // Later fixture migrations alter the tables created above; re-target their statements at the renamed copies.
  for(const statement of await readMySqlMigrationStatements("0002_workflow_signal_buffering.sql"))await pool.query(statement.replace(/\b(workflows|workflow_signals)\b/g,name=>`\`${database}\`.\`${altName(name as AltTable)}\``))
  for(const statement of await readMySqlMigrationStatements("0003_schedule_next_run_nullable.sql"))await pool.query(statement.replace(/\bschedules\b/g,`\`${database}\`.\`${altName("schedules")}\``))
  for(const statement of await readMySqlMigrationStatements("0004_job_partition_head_index.sql"))await pool.query(statement.replace(/\bjobs\b/g,`\`${database}\`.\`${altName("jobs")}\``))
  for(const statement of await readMySqlMigrationStatements("0005_job_scope_key.sql"))await pool.query(statement.replace(/\b(jobs|schedules)\b/g,name=>`\`${database}\`.\`${altName(name as AltTable)}\``))
  const alt=new Set<string>(ALT_TABLES)
  for(const statement of await readMySqlMigrationStatements("0006_byte_exact_identifiers.sql")){
    const table=/^ALTER TABLE ([a-z_]+)/.exec(statement)?.[1]
    if(table===undefined||!alt.has(table))continue
    await pool.query(statement.replace(`ALTER TABLE ${table}`,`ALTER TABLE \`${database}\`.\`${altName(table as AltTable)}\``))
  }
  // The alternate database has no schema version table: only the column change of 0008 and the key swap of 0009 apply to it.
  for(const statement of await readMySqlMigrationStatements("0008_schedule_failure_count.sql"))if(statement.startsWith("ALTER TABLE"))await pool.query(statement.replace(/\bschedules\b/g,`\`${database}\`.\`${altName("schedules")}\``))
  for(const statement of await readMySqlMigrationStatements("0009_workflow_signal_scope.sql"))if(statement.startsWith("ALTER TABLE"))await pool.query(statement.replace(/\bworkflow_signals\b(?=\s+DROP)/,`\`${database}\`.\`${altName("workflow_signals")}\``))
  for(const statement of await readMySqlMigrationStatements("0010_durable_execution_authority.sql"))if(statement.startsWith("ALTER TABLE"))await pool.query(statement.replace(/\b(jobs|schedules|workflows)\b/,name=>`\`${database}\`.\`${altName(name as AltTable)}\``))
  // 0012 changes schedules and workflow_signals (the outbox of its other statements is not an alternate table); the version row has no table here.
  for(const statement of await readMySqlMigrationStatements("0012_quarantine_and_retention.sql")){
    const table=/^ALTER TABLE ([a-z_]+)/.exec(statement)?.[1]
    if(table===undefined||!alt.has(table))continue
    await pool.query(statement.replace(`ALTER TABLE ${table}`,`ALTER TABLE \`${database}\`.\`${altName(table as AltTable)}\``))
  }
  // 0013 widens idempotency_scope of the jobs copy (its idempotency and outbox statements are not alternate tables).
  for(const statement of await readMySqlMigrationStatements("0013_idempotency_scope_width.sql")){
    const table=/^ALTER TABLE ([a-z_]+)/.exec(statement)?.[1]
    if(table===undefined||!alt.has(table))continue
    await pool.query(statement.replace(`ALTER TABLE ${table}`,`ALTER TABLE \`${database}\`.\`${altName(table as AltTable)}\``))
  }
  // 0014 adds the child workflow linkage columns and keys to the workflows copy (its version row has no table here).
  for(const statement of await readMySqlMigrationStatements("0014_workflow_children.sql"))if(statement.startsWith("ALTER TABLE"))await pool.query(statement.replace("ALTER TABLE workflows",`ALTER TABLE \`${database}\`.\`${altName("workflows")}\``))
  // 0016 adds the claimable column and its claim-order key to the jobs copy (its atomic_records statement targets a table that is not an alternate one).
  for(const statement of await readMySqlMigrationStatements("0016_dispatch_indexes.sql"))if(statement.startsWith("ALTER TABLE jobs "))await pool.query(statement.replace("ALTER TABLE jobs",`ALTER TABLE \`${database}\`.\`${altName("jobs")}\``))
  const [failure]=await pool.query("SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=? AND TABLE_NAME=? AND COLUMN_NAME='failure'",[database,altName("workflows")])
  if((failure as unknown[]).length===0)await pool.query(`ALTER TABLE \`${database}\`.\`${altName("workflows")}\` ADD failure JSON NULL`)
  return {pool,database,drop:async()=>{try{await pool.query(`DROP DATABASE IF EXISTS \`${database}\``)}finally{await pool.end()}}}
}

export async function clearAltDatabase(pool:Pool,database:string):Promise<void>{for(const table of ALT_TABLES)await pool.query(`DELETE FROM \`${database}\`.\`${altName(table)}\``)}
