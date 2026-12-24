import type {Prisma} from '@prisma/client'
import {createHash} from 'node:crypto'
import {termInsights,reconcileTerms,termAmounts,termConversions} from './term-insights'
import {usMarketplaceId} from './bid-market'

function normalize(row:Record<string,unknown>){
  function id(v:unknown){
    if(typeof v!=='string'||!/^\d{1,24}$/.test(v))throw Error('缺少投放归属')
    return v
  }
  function count(v:unknown){
    if(typeof v!=='number'||!Number.isSafeInteger(v)||v<0)throw Error('无效计数')
    return v
  }
  function amount(v:unknown){
    if(typeof v!=='number'||v<0||!Number.isSafeInteger(Math.round(v*1e6)))throw Error('无效金额')
    return v
  }
  if(typeof row.searchTerm!=='string'||!row.searchTerm.trim())throw Error('缺少搜索词')
  const named=typeof row.campaignName==='string'&&typeof row.adGroupName==='string'&&
    row.campaignName.trim()&&row.adGroupName.trim()&&row.campaignName.length<=512&&row.adGroupName.length<=512
  return {...(named?{campaignName:String(row.campaignName),adGroupName:String(row.adGroupName)}:{}),campaignId:id(row.campaignId),adGroupId:id(row.adGroupId),customerSearchTerm:row.searchTerm,
    clicks:count(row.clicks),impressions:count(row.impressions),spend:amount(row.cost),
    attributedSales7d:amount(row.sales7d),purchases7d:count(row.purchases7d)}
}
type Scope={accountId:string;profileId:string;startDate:string;endDate:string;reportId:string}

// 列表只做轻量归属提示，打开明细仍须重新计算完整报告摘要。
function profileTag(id:string,account:string,profile:string){
  return createHash('sha256').update(JSON.stringify(['sp-owner-v1',id,account,profile])).digest('hex')
}
export function archiveBinding(id:string,account:string,profile:string|null,metadata:unknown){
  const tag=(metadata as {profileTag?:unknown}|null)?.profileTag
  if(!profile||typeof tag!=='string'||!/^[a-f0-9]{64}$/.test(tag))return 'unknown'
  return tag===profileTag(id,account,profile)?'matched':'mismatch'
}

// 在调用方已验权的事务中执行。内容相同但平台报告号或行序不同不重复入库，修订保留原版本。
export async function archiveTerms(tx:Prisma.TransactionClient,s:Scope,rows:unknown[]){
  if(!rows.length||!/^\d{1,24}$/.test(s.profileId)||!/^[a-f0-9-]{36}$/i.test(s.reportId))throw Error('缺少报告来源')
  const dates=[s.startDate,s.endDate].map(d=>{
    const date=new Date(d)
    if(date.toISOString().slice(0,10)!==d)throw Error('无效日期')
    return date
  })
  if(+dates[0]>+dates[1])throw Error('报告窗口倒置')
  const rawRows=rows.map(r=>normalize(r as Record<string,unknown>))
  const data=termInsights(rawRows)
  const summary={spend:0,sales:0,clicks:0,orders:0,impressions:0}
  for(const r of rawRows){
    summary.spend+=Math.round(r.spend*1e6)
    summary.sales+=Math.round(r.attributedSales7d*1e6)
    summary.clicks+=r.clicks
    summary.orders+=r.purchases7d
    summary.impressions+=r.impressions
  }
  summary.spend/=1e6
  summary.sales/=1e6
  if(!Number.isSafeInteger(summary.orders)||reconcileTerms(data,rows.length,summary).length)throw Error('明细核对失败')
  const id=archiveId(s,rawRows)
  const account=await tx.adAccount.findFirst({where:{id:s.accountId,externalId:s.profileId,platformCode:'amazon',
    marketplaceId:usMarketplaceId,deletedAt:null,isActive:true,marketplace:{isActive:true,code:'US',currency:'USD'}},select:{id:true}})
  if(!account)throw Error('账户绑定已变更')
  await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${id}))`
  const existing=await tx.adReport.findUnique({where:{id},select:{id:true,adAccountId:true,source:true,startDate:true,endDate:true,reportType:true,rowCount:true,consistencyCheck:true,rawRows:true,summary:true}})
  if(existing){
    if(existing.adAccountId!==s.accountId||existing.source!=='API')throw Error('报告归属冲突')
    if(existing.reportType!=='SEARCH_TERM'||+existing.startDate!==+dates[0]||+existing.endDate!==+dates[1]||
      verifiedArchiveRows(id,s,existing.rawRows,existing.consistencyCheck).length!==existing.rowCount||
      reconcileTerms(data,existing.rowCount,existing.summary).length)throw Error('历史报告与本次明细不符')
    return {id,created:false}
  }
  await tx.adReport.create({data:{id,adAccountId:s.accountId,source:'API',reportType:'SEARCH_TERM',
    uploadBatchId:id,originalName:'Amazon SP · '+s.startDate+' – '+s.endDate,
    startDate:dates[0],endDate:dates[1],rawRows,rowCount:rows.length,summary,
    consistencyCheck:{reportId:s.reportId,checked:true,profileTag:profileTag(id,s.accountId,s.profileId)}}})
  return {id,created:true}
}

function archiveId(s:Omit<Scope,'reportId'>,rawRows:ReturnType<typeof normalize>[]){
  const hash=createHash('sha256').update(JSON.stringify([s.accountId,s.profileId,s.startDate,s.endDate,'spSearchTerm']))
  for(const line of rawRows.map(({campaignName,adGroupName,...metrics})=>JSON.stringify(metrics)).sort())hash.update('\n'+line)
  return 'sp_'+hash.digest('hex')
}

// JSONB 可能调整键序，重建入库时的规范字段再验证来源与内容。
export function verifiedArchiveRows(id:string,s:Omit<Scope,'reportId'>,stored:unknown,metadata:unknown){
  // 历史归档可缺少标记，仍须核对内容与账户摘要。明确冲突时禁止复用。
  const binding=archiveBinding(id,s.accountId,s.profileId,metadata)
  if(binding==='mismatch')throw Error('归档账户标记冲突')
  if(binding==='unknown'&&metadata&&typeof metadata==='object'&&Object.hasOwn(metadata,'profileTag'))
    throw Error('归档账户标记损坏')
  if(!Array.isArray(stored)||!stored.length)throw Error('缺少归档明细')
  const rows=stored.map(r=>normalize({...r,searchTerm:r.customerSearchTerm,cost:r.spend,sales7d:r.attributedSales7d}))
  if(archiveId(s,rows)!==id)throw Error('归档内容或账户归属变化')
  return rows
}

// 名称只用于历史展示，不因重命名重复导入同一份指标。
export function reportVersion(scope:Omit<Scope,'reportId'>,rows:unknown[]){
  return archiveId(scope,rows.map(r=>normalize(r as Record<string,unknown>)))
}

// 归档、状态查询和人工回执须对同一版本使用相同的导入凭证判定。
export async function hasSingleImport(tx:Prisma.TransactionClient,id:string,accountId:string,
  period:{startDate:Date|string;endDate:Date|string},rowCount:number){
  const evidence=await tx.auditLog.findMany({where:{entityId:id,entityType:'AdReport',action:'IMPORT'},select:{details:true},take:2})
  if(evidence.length!==1)return false
  const details=evidence[0].details
  if(!details||typeof details!=='object'||Array.isArray(details))return false
  const day=(value:Date|string)=>typeof value==='string'?value:value.toISOString().slice(0,10)
  return details.source==='API'&&details.accountId===accountId&&details.rowCount===rowCount&&
    details.startDate===day(period.startDate)&&details.endDate===day(period.endDate)
}

// 仅在调用者已验证账户和角色后读取。未找到当前版本与归档已损坏分开处理。
export async function archiveStatus(tx:Prisma.TransactionClient,s:Omit<Scope,'reportId'>,id:string){
  return (await archiveEvidence(tx,s,id)).verification
}

export async function archiveEvidence(tx:Prisma.TransactionClient,s:Omit<Scope,'reportId'>,id:string,collect?:(items:ReturnType<typeof termInsights>['items'])=>void){
  const where={adAccountId:s.accountId,source:'API',reportType:'SEARCH_TERM',
    startDate:new Date(s.startDate),endDate:new Date(s.endDate)}
  const row=await tx.adReport.findFirst({where:{...where,id},select:{consistencyCheck:true,rawRows:true,rowCount:true,summary:true}})
  if(!row)return {verification:await tx.adReport.count({where})?'different':'missing'}
  if(!await hasSingleImport(tx,id,s.accountId,s,row.rowCount))
    return {verification:'unverified'}
  try{
    const rows=verifiedArchiveRows(id,s,row.rawRows,row.consistencyCheck)
    const data=termInsights(rows)
    if(reconcileTerms(data,row.rowCount,row.summary).length)return {verification:'unverified'}
    const {clicks,orders}=termConversions(data.items)
    const metrics={terms:data.items.length,clicks,orders,...termAmounts(data.items)}
    collect?.(data.items)
    return {verification:'verified',metrics}
  }catch{return {verification:'unverified'}}
}
