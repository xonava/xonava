import mysql from "mysql2/promise"
import type {Pool} from "mysql2/promise"
import {mysqlCertificationUrl} from "./database.js"
import {mysqlMigrationStatements} from "../../fixtures/mysql/bootstrap.js"
import {readShippedMigrations} from "../../fixtures/domainFiles.js"

/** Tables re-created under renamed names in the alternate database. */
export const ALT_TABLES=["jobs","job_executions","job_progress","schedules","workflows","workflow_signals","sequences","temporal_heads","temporal_revisions","temporal_snapshots","atomic_records","leases","cache_generations"] as const
export type AltTable=(typeof ALT_TABLES)[number]
export const altName=(table:AltTable)=>`alt_${table}`

/**
 * Creates a throwaway database (framework_alt_<pid>) holding every store table under an `alt_` prefix, built from the
 * shipped files. The returned pool is connected to the regular test database, so the stores must qualify
 * their SQL with the alternate database to reach the renamed tables.
 */
export async function openAltDatabase():Promise<{pool:Pool;database:string;drop:()=>Promise<void>}>{
  const database=`framework_alt_${process.pid}`
  const pool=mysql.createPool({uri:mysqlCertificationUrl(),connectionLimit:8})
  await pool.query(`DROP DATABASE IF EXISTS \`${database}\``)
  await pool.query(`CREATE DATABASE \`${database}\``)
  const wanted=new Set<string>(ALT_TABLES)
  for(const file of await readShippedMigrations("mysql"))for(const statement of mysqlMigrationStatements(file.sql)){
    const table=/^CREATE TABLE IF NOT EXISTS `(\w+)`/.exec(statement)?.[1]
    if(table===undefined||!wanted.has(table))continue
    // The table itself and the tables its foreign keys name.
    await pool.query(statement.replace(/(EXISTS|REFERENCES) `(\w+)`/g,(_,word:string,name:string)=>`${word} \`${database}\`.\`${altName(name as AltTable)}\``))
  }
  return {pool,database,drop:async()=>{try{await pool.query(`DROP DATABASE IF EXISTS \`${database}\``)}finally{await pool.end()}}}
}

export async function clearAltDatabase(pool:Pool,database:string):Promise<void>{for(const table of ALT_TABLES)await pool.query(`DELETE FROM \`${database}\`.\`${altName(table)}\``)}
