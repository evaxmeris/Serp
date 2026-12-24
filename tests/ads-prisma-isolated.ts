import {bindAccountAudit,bindAccountPreview,buildSimulationSnapshot,readSimulationDraft} from '../src/lib/ads/bid-draft'
import {activeUsAccount,usMarketplaceId} from '../src/lib/ads/bid-market'
import {PrismaClient,type Prisma} from '@prisma/client'
import {previewSimulation} from '../src/lib/ads/bid-audit'
import {strict as assert} from 'node:assert'
import {reviewTargetReport} from '../src/lib/ads/bid-review-report'
import type {ScopedBudget,SpendTarget} from '../src/lib/ads/bid-guardrails'
const epoch=Date.parse('2026-01-10T00:00:00Z')
const windowScope={adAccountId:'demo',marketplaceId:usMarketplaceId,currency:'USD',timeZone:'UTC',startMs:epoch+100,endMs:epoch+200}
const key={amazonCampaignId:'a',adGroupId:'b',externalId:'c',matchType:'EXACT' as const}
const target:SpendTarget={...windowScope,...key,productId:'p',attributionDays:7}
const budgets:ScopedBudget[]=(['GLOBAL','PRODUCT','KEYWORD'] as const).map(level=>({...windowScope,level,
  ...(level==='GLOBAL'?{}:{productId:'p'}),...(level==='KEYWORD'?key:{}),limit:100,spent:50,reserved:20,hard:true}))
const observation={...windowScope,productId:'p',day:'2026-01-01',orders:0,final:true,source:'fixture'}
const stability={days:2,minimumOrders:1,observations:[observation,{...observation,day:'2025-12-31',orders:1}]}
const scenario={budgets,stability,phase:'growth' as const,provenBroad:false,inventoryReady:true,currency:'USD' as const,
  incrementalSpend:20,incrementalContributionBeforeAds:50,minimumIncrementalProfit:20}
const day='2026-01-01'
const report={...target,id:'fixture',updatedAt:'2026-01-10T00:00:00.120Z',reportType:'TARGETING',granularity:'DAILY',from:day,through:day,matureThrough:day,
  rawRows:[{...key,campaignId:'a',date:day,targeting:'example',impressions:30,clicks:2,spend:1,attributedSales7d:5}]}
const coverage={from:day,through:day,openingBidMicros:200000,source:'synthetic'}
const data=reviewTargetReport(target,report,[],coverage)

async function run(){
  const url=new URL(process.env.ADS_ISOLATED_URL || '')
  assert.equal(url.hostname,'127.0.0.1')
  assert.equal(url.pathname,'/ads_simulation_fixture')
  assert.equal(url.search,'')
  const db=new PrismaClient({datasourceUrl:url.href})
  try{
    await db.$executeRawUnsafe(`CREATE TABLE audit_logs (
      id text PRIMARY KEY, action text NOT NULL, "entityType" text NOT NULL,
      "entityId" text NOT NULL, "userId" text, details jsonb, "ipAddress" text,
      "userAgent" text, "createdAt" timestamp DEFAULT now())`)
    await db.$executeRawUnsafe(`CREATE TABLE ad_marketplaces (
      id text PRIMARY KEY, "marketplaceId" text UNIQUE, code text, currency text, "isActive" boolean)`)
    await db.$executeRawUnsafe(`CREATE TABLE ad_accounts (
      id text PRIMARY KEY, "marketplaceId" text, "platformCode" text, "isActive" boolean, "deletedAt" timestamp)`)
    await db.$executeRaw`INSERT INTO ad_marketplaces VALUES ('m',${usMarketplaceId},'US','USD',true)`
    await db.$executeRaw`INSERT INTO ad_accounts VALUES (${target.adAccountId},${usMarketplaceId},'amazon',true,NULL)`
    assert.equal(await activeUsAccount(db,target.adAccountId,false),false)
    const draft:Parameters<typeof previewSimulation>[0]={id:'fixture',author:'author',
      inputs:[target,epoch+150,scenario,data,210000,10000]}
    const {digest}=previewSimulation(draft)
    await db.$executeRawUnsafe(`CREATE TABLE ad_reports (
      id text PRIMARY KEY, "adAccountId" text, "reportType" text, "analyzeStatus" text, "updatedAt" timestamp)`)
    await db.$executeRaw`INSERT INTO ad_reports VALUES
      (${report.id},${target.adAccountId},'TARGETING','ANALYZED',${new Date(report.updatedAt)})`
    await db.$executeRawUnsafe(`CREATE TABLE ad_recommendations (
      id text PRIMARY KEY, "adAccountId" text, "adReportId" text, version text, result jsonb, params jsonb, "createdAt" timestamp)`)
    const snapshot=buildSimulationSnapshot(draft)
    assert.ok(snapshot)
    assert.equal(buildSimulationSnapshot({...draft,inputs:[target,epoch+110,scenario,data,210000,10000]}),null)
    assert.equal(buildSimulationSnapshot({...draft,inputs:[target,epoch+150,scenario,
      {...data,reportUpdatedAt:undefined},210000,10000]}),null)
    await db.adRecommendation.create({data:snapshot,select:{id:true}})
    await db.$executeRaw`UPDATE ad_recommendations SET version='v20'`
    assert.equal(await readSimulationDraft(db,draft.id),null)
    await db.$executeRaw`UPDATE ad_recommendations SET version='bid-simulation-v1',"adAccountId"='other'`
    assert.equal(await readSimulationDraft(db,draft.id),null)
    await db.$executeRaw`UPDATE ad_recommendations SET "adAccountId"=${target.adAccountId}`
    for(const change of [`"adAccountId"='other'`,`"reportType"='SEARCH_TERM'`,
      `"analyzeStatus"='ANALYZING'`,`"updatedAt"='2026-01-03'`]){
      await db.$executeRawUnsafe('UPDATE ad_reports SET '+change)
      assert.equal(await readSimulationDraft(db,draft.id),null)
      await db.$executeRaw`UPDATE ad_reports SET "adAccountId"=${target.adAccountId},
        "reportType"='TARGETING',"analyzeStatus"='ANALYZED',"updatedAt"=${new Date(report.updatedAt)}`
    }
    await db.$executeRawUnsafe(`CREATE TABLE users (
      id text PRIMARY KEY, "isApproved" boolean, "isActive" boolean, "disabledAt" timestamp)`)
    await db.$executeRaw`INSERT INTO users VALUES ('reader',true,true,NULL)`
    await db.$executeRawUnsafe('CREATE TABLE roles (id text PRIMARY KEY,"isActive" boolean)')
    await db.$executeRawUnsafe('CREATE TABLE permissions (id text PRIMARY KEY,code text,"isActive" boolean)')
    await db.$executeRawUnsafe('CREATE TABLE user_roles (id text PRIMARY KEY,"userId" text,"roleId" text)')
    await db.$executeRawUnsafe('CREATE TABLE role_permissions (id text PRIMARY KEY,"permissionId" text,"roleId" text)')
    await db.$executeRaw`INSERT INTO roles VALUES ('viewer',true),('audit',true)`
    await db.$executeRaw`INSERT INTO permissions VALUES ('v','ads:view',true),('a','ads:admin',false)`
    await db.$executeRaw`INSERT INTO user_roles VALUES ('1','reader','viewer'),('2','reviewer','audit')`
    await db.$executeRaw`INSERT INTO role_permissions VALUES ('1','v','viewer'),('2','a','audit')`
    const viewDeps={currentUser:async()=>({id:'reader'}),hasPermission:async()=>true,
      grant:async()=>true,clock:()=>epoch+160}
    const view=bindAccountPreview(db,viewDeps)
    await db.$executeRaw`UPDATE roles SET "isActive"=false WHERE id='viewer'`
    assert.equal(await view(target.adAccountId,draft.id),null)
    await db.$executeRaw`UPDATE roles SET "isActive"=true WHERE id='viewer'`
    assert.equal(await view(target.adAccountId,draft.id),null)
    await db.$executeRaw`INSERT INTO permissions VALUES ('scope','ads:account:demo',true),('other','ads:account:other',true)`
    await db.$executeRaw`INSERT INTO role_permissions VALUES ('3','other','viewer'),('4','scope','audit')`
    await db.$executeRaw`INSERT INTO user_roles VALUES ('3','reader','audit')`
    assert.equal(await view(target.adAccountId,draft.id),null)
    await db.$executeRaw`INSERT INTO role_permissions VALUES ('5','scope','viewer')`
    const visible=await view(target.adAccountId,draft.id)
    assert.equal(visible?.digest,digest)
    assert.equal(visible?.executable,false)
    assert.ok(!('inputs' in visible!))
    assert.equal(await view('other',draft.id),null)
    await db.$executeRaw`UPDATE users SET "isApproved"=false`
    assert.equal(await view(target.adAccountId,draft.id),null)
    await db.$executeRaw`UPDATE users SET "isApproved"=true,"isActive"=false`
    assert.equal(await view(target.adAccountId,draft.id),null)
    await db.$executeRaw`UPDATE users SET "isActive"=true,"disabledAt"=now()`
    assert.equal(await view(target.adAccountId,draft.id),null)
    await db.$executeRaw`UPDATE users SET "disabledAt"=NULL`
    let checks=0
    const revoked=bindAccountPreview(db,{...viewDeps,grant:async()=>++checks===1})
    assert.equal(await revoked(target.adAccountId,draft.id),null)
    let grants=0
    const stale=bindAccountPreview(db,{...viewDeps,grant:async()=>{
      if(++grants===2) await db.$executeRaw`UPDATE ad_reports SET "analyzeStatus"='ANALYZING'`
      return true
    }})
    assert.equal(await stale(target.adAccountId,draft.id),null)
    await db.$executeRaw`UPDATE ad_reports SET "analyzeStatus"='ANALYZED'`
    let ticks=0
    const expired=bindAccountPreview(db,{...viewDeps,clock:()=>epoch+(++ticks===1?160:200)})
    assert.equal(await expired(target.adAccountId,draft.id),null)
    const review=bindAccountAudit(db,{
      currentUser:async()=>({id:'reviewer'}),clock:()=>epoch+160,permission:async()=>true,
      account:async(_tx,user,id)=>user==='reviewer'&&id===target.adAccountId,
      draft:async(tx,id)=>{
        const [row]=await tx.$queryRaw<Array<{level:string}>>`SELECT current_setting('transaction_isolation') AS level`
        assert.equal(row.level,'serializable')
        return readSimulationDraft(tx,id)
      }
    })
    const accept=()=>review(draft.id,digest,'WOULD_ACCEPT')
    assert.equal(await accept(),'DENIED')
    await db.$executeRaw`INSERT INTO users VALUES ('reviewer',true,true,now())`
    assert.equal(await accept(),'DENIED')
    assert.equal(await db.auditLog.count(),0)
    await db.$executeRaw`UPDATE users SET "disabledAt"=NULL WHERE id='reviewer'`
    assert.equal(await accept(),'DENIED')
    await db.$executeRaw`UPDATE permissions SET "isActive"=true WHERE id='a'`
    await db.$executeRaw`UPDATE permissions SET "isActive"=false WHERE id='scope'`
    assert.equal(await accept(),'DENIED')
    assert.equal(await view(target.adAccountId,draft.id),null)
    assert.equal(await db.auditLog.count(),0)
    await db.$executeRaw`UPDATE permissions SET "isActive"=true WHERE id='scope'`
    const results=await Promise.all([accept(),accept()])
    assert.equal(results.filter(r=>r==='RECORDED').length,1)
    assert.ok(results.includes('CONFLICT')||results.includes('DUPLICATE'))
    assert.equal(await accept(),'DUPLICATE')
    assert.equal(await review(draft.id,digest,'WOULD_REJECT'),'CONFLICT')
    await db.$executeRaw`UPDATE ad_marketplaces SET "isActive"=false`
    assert.equal(await view(target.adAccountId,draft.id),null)
    assert.equal(await accept(),'DENIED')
    await db.$executeRaw`UPDATE ad_marketplaces SET "isActive"=true`
    await db.$executeRaw`UPDATE ad_accounts SET "deletedAt"=now()`
    assert.equal(await accept(),'DENIED')
    await db.$executeRaw`UPDATE ad_recommendations SET result=result || '{"author":"changed"}'::jsonb`
    assert.equal(await readSimulationDraft(db,draft.id),null)
    const rows=await db.auditLog.findMany()
    assert.equal(rows.length,1)
    assert.deepEqual(rows[0].details,{digest,at:epoch+160,executable:false})
    console.log('PASS serializable audit, concurrent duplicate, conflict and readback')
  } finally {await db.$disconnect()}
}
run().catch(error=>{console.error('Isolated audit failed',error?.code??'unknown');process.exitCode=1})
