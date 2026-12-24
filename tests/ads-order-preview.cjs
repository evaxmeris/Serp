const test=require('node:test'),assert=require('node:assert/strict')
const fs=require('node:fs'),source=fs.readFileSync('scripts/check-ads-live.cjs','utf8')
const start=source.indexOf('async function run()')
const run=source.slice(start,source.indexOf('run().catch('))
async function preview({conflict=false,fail=false,fba=false}={}){
  const report=[],calls=[]
  const key='a'.repeat(64)
  const credentials={sellerId:'FIXTURE',marketplaceId:'ATVPDKIKX0DER'}
  const stock={sku:'private-row',asin:'FIXTURE',fnsku:'FIXTURE',platformCode:'amazon',marketplaceId:credentials.marketplaceId,availableQty:4,reservedQty:0,inboundQty:0}
  const db={
    platformInventorySnapshot:{findMany:async()=>[stock]},
    adAccount:{findMany:async()=>[{platformAccountId:'shop',clientId:key,clientSecret:key,refreshToken:key}]},
    platformAccount:{findMany:async()=>[{id:'shop',isActive:true,shopId:'FIXTURE'}]},
    platformSyncConfig:{findUnique:async()=>({enabled:true,credentials:fba?key:credentials})},
    platformOrder:{count:async()=>Number(conflict),findMany:async({where})=>{
      assert.equal(where.platformAccountId,'shop')
      assert.equal(where.sellerId,null)
      assert.deepEqual(where.items,{equals:[]})
      return ['private-row','other','missing'].map(platformOrderId=>({platformOrderId,orderedAt:new Date(1),totalAmount:{equals:v=>v===1}}))
    }}
  }
  const load=file=>{
    if(file.endsWith('inventory-review.ts')){
      const out={}
      const compile=name=>require('typescript').transpileModule(fs.readFileSync(name,'utf8'),{compilerOptions:{module:1,target:9}}).outputText
      const diff={}
      new Function('exports',compile('src/lib/ads/inventory-diff.ts'))(diff)
      new Function('exports','require',compile(file))(out,n=>n==='./inventory-diff'?diff:require(n))
      return out
    }
    return {decryptCredentials:()=>credentials,amazonAdapter:{
    fetchInventorySnapshots:async()=>[{...stock,availableQty:1},{...stock,sku:'extra'}],
    fetchUsFinanceAudit:async()=>[{seller:'FIXTURE'}],
    fetchOrderDetail:async(id,config,strict)=>{
      calls.push({strict,marketplace:config.marketplaceId})
      if(fail)throw Error('private-row')
      return {createdAt:new Date(1),status:'SHIPPED',currency:'USD',totalAmount:id==='private-row'?1:2,items:[{}]}
    }
  }}}
  const execute=new Function('db','process','load','live','decrypt','console','setTimeout','require',run+';return run()')
  const action=execute(db,{argv:['--owner-check',fba?'--preview-fba':'--preview-missing']},load,{usSession:async()=>({sellerId:'FIXTURE'})},()=> JSON.stringify(credentials),{log:x=>report.push(x)},f=>f(),require)
  if(conflict)await assert.rejects(action)
  else await action
  assert.doesNotMatch(JSON.stringify(report),/private-row|FIXTURE/)
  return {calls,summary:report.at(-1)}
}
test('preflight only reads verified US orders and reports aggregate mismatch counts',async()=>{
 const {calls,summary}=await preview()
 assert.equal(calls.length,3)
 assert(calls.every(v=>v.strict&&v.marketplace==='ATVPDKIKX0DER'))
 assert.deepEqual(summary,{sample:3,more:false,matched:1,mismatch:2,failed:0,lines:1,unchecked:0})
})
test('preflight refuses conflicts and stops after two read errors',async()=>{
 assert.equal((await preview({conflict:true})).calls.length,0)
 assert.deepEqual((await preview({fail:true})).summary,{sample:3,more:false,matched:0,mismatch:0,failed:2,lines:0,unchecked:1})
})

test('FBA preview compares product identifiers separately from quantities and suppresses SKU data',async()=>{
 const {summary}=await preview({fba:true})
 assert.deepEqual(summary,{local:1,live:2,legacy:1,conflicts:0,unmatched:0,reviewable:true,quantityChanges:1,identifierIssues:0,onlyLocal:0,onlyLive:1})
})
