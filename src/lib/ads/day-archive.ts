import type {Prisma} from '@prisma/client'
import {isDeepStrictEqual} from 'node:util'
import {daySnapshot,dayScope,type parseDayCsv} from './report-v1'
import {summarizeSearchRows} from './live-report'
import {usMarketplaceId} from './bid-market'

type Tx=Prisma.TransactionClient
type Origin={account:string;version:string;profile:string;client:string;day:string;report:string;actor:string}

// Called only with verified V1 rows inside the caller's transaction. Never use the
// seven-day receipt or its delegation as authority for this snapshot.
export async function archiveDay(tx:Tx,s:Origin,rows:ReturnType<typeof parseDayCsv>,allowed:(tx:Tx,s:Origin)=>Promise<boolean>){
  const date=new Date(s.day)
  if(!rows.length||date.toISOString().slice(0,10)!==s.day||!s.actor||!s.client||!s.report||
    !/^\d{1,24}$/.test(s.profile)||!await allowed(tx,s))throw Error('单日归档条件不足')
  const bound=()=>tx.adAccount.findFirst({where:{id:s.account,updatedAt:new Date(s.version),externalId:s.profile,
    platformCode:'amazon',marketplaceId:usMarketplaceId,platformAccountId:{not:null},isActive:true,deletedAt:null,
    marketplace:{is:{code:'US',currency:'USD',isActive:true}}},select:{id:true}})
  if(!await bound())throw Error('账户已变化')
  const scope=dayScope(s.account,s.version,s.client,s.profile,s.day)
  const {digest}=daySnapshot(scope,rows)
  const id='spd_'+digest
  const {summary}=dayTotals(rows)
  const base={id,adAccountId:s.account,uploadBatchId:id,source:'API_V1_DAY',reportType:'SP_DAY',
    startDate:date,endDate:date,rowCount:rows.length}
  const event={action:'IMPORT_DAY',entityType:'AdReport',entityId:id}
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${id}))::text`
  const prior=await tx.adReport.findUnique({where:{id},select:{id:true}})
  if(!prior){
    const evidence={scope,digest,report:s.report}
    await tx.adReport.create({data:{...base,summary,rawRows:rows,consistencyCheck:evidence}})
    await tx.auditLog.create({data:{...event,userId:s.actor,details:evidence}})
  }
  const saved=await tx.adReport.findFirstOrThrow({where:base,select:{rawRows:true,summary:true,consistencyCheck:true}})
  const logs=await tx.auditLog.findMany({where:event,take:2,select:{details:true,userId:true}})
  const report=(saved.consistencyCheck as {report?:string}|null)?.report
  if(!report||typeof report!=='string'||!isDeepStrictEqual(saved.consistencyCheck,{scope,digest,report})||
    logs.length!==1||!logs[0].userId||!isDeepStrictEqual(logs[0].details,saved.consistencyCheck)||
    !isDeepStrictEqual(saved.summary,summary)||!Array.isArray(saved.rawRows)||saved.rawRows.length!==rows.length||
    daySnapshot(scope,saved.rawRows as unknown as typeof rows).digest!==digest||
    !await bound()||!await allowed(tx,s))throw Error('单日归档复核失败')
  return {id,created:!prior}
}

// Snapshot access requires explicit account membership on the same live role.
// Global dashboard access alone does not establish this relationship.
export async function canReadDay(tx:Tx,userId:string,accountId:string,version:string){
  if(!userId.trim()||!accountId.trim()||!Number.isFinite(Date.parse(version))||new Date(version).toISOString()!==version)return false
  const member=await tx.userRole.findFirst({where:{userId,user:{isApproved:true,isActive:true,disabledAt:null},
    role:{isActive:true,AND:['ads:view','ads:account:'+accountId].map(code=>({
      permissions:{some:{permission:{code,isActive:true}}}
    }))}},select:{id:true}})
  if(!member)return false
  return !!await tx.adAccount.findFirst({where:{id:accountId,updatedAt:new Date(version),
    platformCode:'amazon',marketplaceId:usMarketplaceId,platformAccountId:{not:null},deletedAt:null,isActive:true,
    marketplace:{is:{code:'US',currency:'USD',isActive:true}}},select:{id:true}})
}

function dayTotals(rows:ReturnType<typeof parseDayCsv>){
  const {items}=summarizeSearchRows(rows)
  const summary={impressions:0,clicks:0,purchases:0,costMicros:0,salesMicros:0}
  for(const r of rows){
    summary.impressions+=r.impressions
    summary.clicks+=r.clicks
    summary.purchases+=r.purchases7d
    summary.costMicros+=Math.round(r.cost*1e6)
    summary.salesMicros+=Math.round(r.sales7d*1e6)
  }
  if(!Object.values(summary).every(Number.isSafeInteger))throw Error('单日汇总越界')
  return {items,summary}
}

// Exact revision from an exported worklist. Never substitute a newer day or a weekly report.
export async function readDay(tx:Tx,user:string,account:string,version:string,id:string){
  if(!/^spd_[a-f0-9]{64}$/.test(id)||!await canReadDay(tx,user,account,version))return null
  const where={id,adAccountId:account,uploadBatchId:id,source:'API_V1_DAY',reportType:'SP_DAY'}
  const saved=await tx.adReport.findFirst({where,select:{startDate:true,endDate:true,summary:true,
    rawRows:true,consistencyCheck:true,rowCount:true,createdAt:true,updatedAt:true,adAccount:{select:{externalId:true,clientId:true}}}})
  if(!saved)return null
  const {externalId,clientId}=saved.adAccount
  if(!externalId||!/^\d{1,24}$/.test(externalId)||!clientId||!/^[a-f0-9]{60,}$/.test(clientId))return null
  const {decrypt}=await import('@/lib/crypto-utils')
  const client=decrypt(clientId)
  if(!client||client===clientId)return null
  const day=saved.startDate.toISOString().slice(0,10)
  if(+saved.startDate!==Date.parse(day)||+saved.endDate!==+saved.startDate||
    !Array.isArray(saved.rawRows)||!saved.rowCount||saved.rawRows.length!==saved.rowCount)return null
  const rows=saved.rawRows as unknown as ReturnType<typeof parseDayCsv>
  const scope=dayScope(account,version,client,externalId,day)
  const {digest}=daySnapshot(scope,rows)
  const report=(saved.consistencyCheck as {report?:string}|null)?.report
  if(id!=='spd_'+digest||!report||typeof report!=='string'||!isDeepStrictEqual(saved.consistencyCheck,{scope,digest,report}))return null
  const {items,summary}=dayTotals(rows)
  if(!isDeepStrictEqual(summary,saved.summary))return null
  const logs=await tx.auditLog.findMany({where:{action:'IMPORT_DAY',entityType:'AdReport',entityId:id},
    select:{details:true,userId:true},take:2})
  if(logs.length!==1||!logs[0].userId||!isDeepStrictEqual(logs[0].details,saved.consistencyCheck)||
    !await tx.adReport.findFirst({where:{...where,updatedAt:saved.updatedAt},select:{id:true}})||
    !await canReadDay(tx,user,account,version))return null
  return {day,digest,items,archivedAt:saved.createdAt.toISOString(),rowCount:saved.rowCount}
}

export async function dayVersions(tx:Tx,user:string,account:string,version:string,day:string,page:number){
  if(!/^\d{4}-\d{2}-\d{2}$/.test(day)||!Number.isFinite(Date.parse(day))||new Date(day).toISOString().slice(0,10)!==day||
    !Number.isSafeInteger(page)||page<1||page>500||!await canReadDay(tx,user,account,version))return null
  const binding=await tx.adAccount.findFirst({where:{id:account,updatedAt:new Date(version)},select:{clientId:true,externalId:true}})
  if(!binding?.clientId||!/^[a-f0-9]{60,}$/.test(binding.clientId)||!binding.externalId||!/^\d{1,24}$/.test(binding.externalId))return null
  const {decrypt}=await import('@/lib/crypto-utils')
  const client=decrypt(binding.clientId)
  if(!client||client===binding.clientId)return null
  const scope=dayScope(account,version,client,binding.externalId,day)
  const date=new Date(day)
  const list=()=>tx.adReport.findMany({where:{adAccountId:account,source:'API_V1_DAY',reportType:'SP_DAY',
    startDate:date,endDate:date,consistencyCheck:{path:['scope'],equals:scope}},
    orderBy:[{createdAt:'desc'},{id:'desc'}],select:{id:true,createdAt:true,updatedAt:true},take:6,skip:(page-1)*5})
  const records=await list()
  const versions=[]
  for(const entry of records.slice(0,5)){
    const snapshot=await readDay(tx,user,account,version,entry.id)
    if(!snapshot||snapshot.day!==day)return null
    versions.push({digest:snapshot.digest,at:entry.createdAt.toISOString(),rowCount:snapshot.rowCount,terms:snapshot.items.length})
  }
  if(!isDeepStrictEqual(records,await list())||!await canReadDay(tx,user,account,version))return null
  return {day,page,versions,more:records.length>5}
}

// Latest business date within the current binding, not the most recent import time.
export async function latestDay(tx:Tx,user:string,account:string,version:string,today:string){
  if(!/^\d{4}-\d{2}-\d{2}$/.test(today)||!Number.isFinite(Date.parse(today))||
    new Date(today).toISOString().slice(0,10)!==today||!await canReadDay(tx,user,account,version))return null
  const row=await tx.adAccount.findFirst({where:{id:account,updatedAt:new Date(version)},select:{clientId:true,externalId:true}})
  if(!row?.clientId||!/^[a-f0-9]{60,}$/.test(row.clientId)||!row.externalId||!/^\d{1,24}$/.test(row.externalId))return null
  const client=(await import('@/lib/crypto-utils')).decrypt(row.clientId)
  if(!client||client===row.clientId)return null
  const profile=row.externalId
  const OR=Array.from({length:30},(_,offset)=>{
    const date=new Date(Date.parse(today)-offset*86400000)
    const scope=dayScope(account,version,client,profile,date.toISOString().slice(0,10))
    return {startDate:date,endDate:date,consistencyCheck:{path:['scope'],equals:scope}}
  })
  const newest=()=>tx.adReport.findFirst({where:{adAccountId:account,source:'API_V1_DAY',reportType:'SP_DAY',OR},
    orderBy:[{startDate:'desc'},{createdAt:'desc'},{id:'desc'}],select:{id:true,startDate:true,updatedAt:true}})
  const entry=await newest()
  const snapshot=entry?await readDay(tx,user,account,version,entry.id):null
  if(entry&&(!snapshot||snapshot.day!==entry.startDate.toISOString().slice(0,10)))return null
  if(!isDeepStrictEqual(entry,await newest())||!await canReadDay(tx,user,account,version))return null
  return {day:snapshot?.day??null}
}

// Compare the live snapshot only with evidence for this binding, never a weekly report.
export async function dailyArchiveStatus(tx:Tx,user:string,account:string,version:string,day:string,digest:string){
  if(!/^[a-f0-9]{64}$/.test(digest)||!await canReadDay(tx,user,account,version))return undefined
  const id='spd_'+digest
  const exact=await readDay(tx,user,account,version,id)
  if(exact)return exact.day===day?'verified':'unverified'
  const list=await dayVersions(tx,user,account,version,day,1)
  if(!list||await tx.adReport.findUnique({where:{id},select:{id:true}}))return 'unverified'
  if(!await canReadDay(tx,user,account,version))return undefined
  return list.versions.length?'different':'missing'
}
