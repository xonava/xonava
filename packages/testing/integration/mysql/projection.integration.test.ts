import {describe,expect,it} from "vitest"
import type {VersionedEntityDescriptor} from "@xonava/core/persistence"
import {createDrizzleMySqlPersistenceProvider,DrizzleMySqlEntityRegistry} from "@xonava/adapters/drizzle-mysql"
import {mysqlRecords} from "../../fixtures/mysql/schema.js"
import {openMySqlFixture} from "./database.js"

interface RecordRow{id:string;tenantId:string;name:string;version:number;value:unknown}
const entity:VersionedEntityDescriptor<RecordRow>={name:"records",primaryKey:"id",versionField:"version",fields:{id:{type:"string"},tenantId:{type:"string"},name:{type:"string"},version:{type:"number"},value:{type:"json"}}}

describe("MySQL findMany projection integration",()=>{
  it("returns exactly the projected columns from a real server, with the same shape as the other dialects",async()=>{
    const fixture=await openMySqlFixture()
    try{
      const registry=new DrizzleMySqlEntityRegistry().register(entity,mysqlRecords,{id:mysqlRecords.id,tenantId:mysqlRecords.tenantId,name:mysqlRecords.name,version:mysqlRecords.version,value:mysqlRecords.value})
      const repository=createDrizzleMySqlPersistenceProvider({db:fixture.db,registry}).repository(entity)
      await repository.insert({id:"p1",tenantId:"t1",name:"alpha",value:{n:1}} as Partial<RecordRow>)
      await repository.insert({id:"p2",tenantId:"t1",name:"beta",value:{n:2}} as Partial<RecordRow>)

      const projected=await repository.findMany!({sort:[{field:"id",direction:"asc"}],projection:{fields:["name","id"]}})
      expect(projected.rows.map(row=>Object.keys(row).sort())).toEqual([["id","name"],["id","name"]])
      expect(projected.rows).toEqual([{id:"p1",name:"alpha"},{id:"p2",name:"beta"}])

      const unprojected=await repository.findMany!({sort:[{field:"id",direction:"asc"}]})
      expect(Object.keys(unprojected.rows[0]!).sort()).toEqual(["id","name","tenantId","value","version"])
    }finally{
      await fixture.pool.end()
    }
  })
})
