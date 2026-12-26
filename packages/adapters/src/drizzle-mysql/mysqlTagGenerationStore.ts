import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import type {Pool,RowDataPacket,ResultSetHeader} from "mysql2/promise"
import {sql} from "drizzle-orm"
import { CacheAdapterError } from "@xonava/core/cache"
import type { PersistenceProvider } from "@xonava/core/persistence"
import type {TagGenerationStore} from "../cache/dbTagGenerationStore"
import {resolveMySqlTables,type MySqlTableOptions} from "./mysqlIdentifiers"
import {mySqlSessions} from "./mysqlSessions"
import type {MySqlDatabaseLike} from "./drizzleRepository"

/** Production table name for cache tag generations. */
export const MYSQL_TAG_GENERATION_TABLES=Object.freeze({cacheGenerations:"cache_generations"})
export type MySqlTagGenerationStoreOptions=MySqlTableOptions<keyof typeof MYSQL_TAG_GENERATION_TABLES>

/**
 * The advance is one statement, so the row lock it takes serializes concurrent advances of one tag. Each caller reads back
 * its own generation through LAST_INSERT_ID(), which is per connection and therefore belongs to that caller's advance.
 */
const readGenerationSql=(table:string)=>`SELECT generation FROM ${table} WHERE scope=?`
const advanceGenerationSql=(table:string)=>`INSERT INTO ${table}(scope,generation) VALUES(?,LAST_INSERT_ID(1)) ON DUPLICATE KEY UPDATE generation=LAST_INSERT_ID(generation+1)`
const lastInsertIdSql="SELECT LAST_INSERT_ID() generation"

type GenerationRows=(RowDataPacket&{scope:string;generation:number|string})[]
/** One `WHERE scope IN (...)` statement; a tag with no row has generation "0". */
async function readGenerations(tags:readonly string[],fetch:(unique:string[])=>Promise<GenerationRows>):Promise<string[]>{
  const unique=[...new Set(tags)]
  if(unique.length===0)return []
  const byTag=new Map((await fetch(unique)).map((row)=>[String(row.scope),String(row.generation)]))
  return tags.map((tag)=>byTag.get(tag)??"0")
}
export class MySqlTagGenerationStore implements TagGenerationStore{
  private readonly table:string
  /** @param tableOrOptions a table name or `{database?, tables?: {cacheGenerations?}}`. */
  constructor(private readonly pool:Pick<Pool,"query"|"getConnection">,tableOrOptions:string|MySqlTagGenerationStoreOptions="cache_generations"){this.table=resolveMySqlTables(MYSQL_TAG_GENERATION_TABLES,typeof tableOrOptions==="string"?{tables:{cacheGenerations:tableOrOptions}}:tableOrOptions).cacheGenerations}
  async getTagGeneration(tag:string){const [rows]=await this.pool.query<(RowDataPacket&{generation:number|string})[]>(readGenerationSql(this.table),[tag]);return rows[0]?String(rows[0].generation):"0"}
  async getTagGenerations(tags:readonly string[]){return readGenerations(tags,async(unique)=>{const [rows]=await this.pool.query<GenerationRows>(`SELECT scope,generation FROM ${this.table} WHERE scope IN (${unique.map(()=>"?").join(",")})`,unique);return rows})}
  /** Standalone: opens its own transaction on its own connection and commits the advance before returning. */
  async advanceTagGeneration(tag:string){const connection=await this.pool.getConnection();try{await connection.beginTransaction();await connection.query<ResultSetHeader>(advanceGenerationSql(this.table),[tag]);const [rows]=await connection.query<(RowDataPacket&{generation:number|string})[]>(lastInsertIdSql);await connection.commit();return String(rows[0]!.generation)}catch(error){await connection.rollback();throw new CacheAdapterError("advanceTagGeneration",{cause:error})}finally{connection.release()}}
  /**
   * The same store joined to a business transaction. `persistence` is the provider that `runInTransaction` hands its work.
   * The returned store runs its reads and advances on that transaction's connection and never opens a transaction of its
   * own, so an advance commits with the mutations it invalidates and is undone by their rollback. This is the MySQL
   * counterpart of PostgreSQL's `createDbTagGenerationStore({ db: tx })`.
   */
  joinTransaction(persistence:PersistenceProvider):TagGenerationStore{return new JoinedMySqlTagGenerationStore(mySqlSessions.resolve(persistence),this.table)}

  static { explainMissingDomain(this.prototype, "mysql") }
}

/** Runs on a business transaction's session. Errors propagate: the caller's transaction then rolls back. */
class JoinedMySqlTagGenerationStore implements TagGenerationStore{
  constructor(private readonly session:MySqlDatabaseLike,private readonly table:string){}
  async getTagGeneration(tag:string){const [rows]=await this.run(sql`SELECT generation FROM ${sql.raw(this.table)} WHERE scope=${tag}`);const row=rows[0];return row?String(row.generation):"0"}
  async getTagGenerations(tags:readonly string[]){return readGenerations(tags,async(unique)=>(await this.session.execute(sql`SELECT scope,generation FROM ${sql.raw(this.table)} WHERE scope IN (${sql.join(unique.map((tag)=>sql`${tag}`),sql`, `)})`) as unknown as [GenerationRows,unknown])[0])}
  async advanceTagGeneration(tag:string){
    try{
      await this.run(sql`INSERT INTO ${sql.raw(this.table)}(scope,generation) VALUES(${tag},LAST_INSERT_ID(1)) ON DUPLICATE KEY UPDATE generation=LAST_INSERT_ID(generation+1)`)
      const [rows]=await this.run(sql.raw(lastInsertIdSql))
      return String(rows[0]!.generation)
    }catch(error){throw new CacheAdapterError("advanceTagGeneration",{cause:error})}
  }
  private run(query:ReturnType<typeof sql>){return this.session.execute(query) as unknown as Promise<[(RowDataPacket&{generation:number|string})[],unknown]>}
}
export const createMySqlTagGenerationStore=(pool:Pick<Pool,"query"|"getConnection">,tableOrOptions?:string|MySqlTagGenerationStoreOptions)=>new MySqlTagGenerationStore(pool,tableOrOptions)
