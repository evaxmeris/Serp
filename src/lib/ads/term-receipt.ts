import {createHash} from 'node:crypto'
import type {Prisma,PrismaClient} from '@prisma/client'
import {activeUsAccount,currentAdsAdmin,currentAdsEditor,currentAdsViewer} from './bid-market'
import {termRates,termAmounts,termInsights,reconcileTerms,signalV1} from './term-insights'
import {archiveBinding,verifiedArchiveRows,hasSingleImport} from './report-archive'
import {performanceHeaders,performanceCells,matchesPerformance,type PerformanceFilter,receiptRank,type ReceiptSort,receiptFilters,reviewCell,decisions,reviewHintV1,reviewDifferenceV1,type ReviewDraft} from './term-review'

type Criteria={target:number;minimum:number;confirmed:true}
function validCriteria(c:Criteria){
  return c?.confirmed===true&&Number.isFinite(c.target)&&c.target>0&&Number.isSafeInteger(c.minimum)&&c.minimum>0
}
type Evidence={version:1;status:ReturnType<typeof signalV1>;hint:string;difference:string|null}
function snapshot(c:Criteria,decision:string,metrics:Parameters<typeof signalV1>[0]):Evidence{
  const status=signalV1(metrics,c.target,c.minimum,true)
  return {version:1,status,hint:reviewHintV1(status),difference:reviewDifferenceV1(status,decision)}
}
function matchesEvidence(saved:Evidence,expected:Evidence){
  return saved?.version===expected.version&&saved.status===expected.status&&saved.hint===expected.hint&&saved.difference===expected.difference
}
type Receipt={evidence?:Evidence;criteria?:Criteria;row:number;decision:ReviewDraft['decision'];outcome:'保留观察'|'人工已处理'|'执行失败'}
const digest=(input:unknown)=>createHash('sha256').update(JSON.stringify(input)).digest('hex')

type ReceiptLog={id:string;entityId:string|null;entityType:string;action:string;createdAt:Date;details:unknown}
function checkFollowUp(original:ReceiptLog|null|undefined,follow:ReceiptLog,reportId:string){
  const prior=original?.details as Receipt&{reportId:string}|null
  const detail=follow.details as Receipt&{reportId:string}|null
  if(!original||original.action!=='MANUAL_REVIEW'||original.entityType!=='AdTermReceipt'||
    original.id!=='tr_'+follow.entityId||original.entityId!==follow.entityId||
    follow.id!=='trf_'+follow.entityId||follow.action!=='MANUAL_RESOLVED'||follow.entityType!=='AdTermReceipt'||
    follow.createdAt<original.createdAt||prior?.reportId!==reportId||prior.outcome!=='执行失败'||
    detail?.reportId!==reportId||detail.decision!==prior.decision||detail.row!==prior.row||
    detail.outcome!=='人工已处理'||detail.criteria!==undefined||detail.evidence!==undefined)
    throw Error('跟进回执不一致')
}

// 身份由服务端提供。仅记录运营自报，不保存自由文本或原始搜索词，不触发投放。
export async function saveTermReceipts(db:PrismaClient,actor:string,accountId:string,reportId:string,entries:Receipt[],group?:number,resolveFailure=false,verifyOnly=false,expectedSource?:string){
  if(!actor?.trim()||!accountId?.trim()||!/^sp_[a-f0-9]{64}$/.test(reportId)||
    !Array.isArray(entries)||!entries.length||entries.length>100)throw Error('无效复核批次')
  const batch=structuredClone(entries)
  const write=()=>db.$transaction(async tx=>{
    if(verifyOnly)await tx.$executeRaw`SET TRANSACTION READ ONLY`
    const {rows,allowed,groupOf,sourceVersion}=await trustedSource(tx,actor,accountId,reportId)
    if(expectedSource!==undefined&&expectedSource!==sourceVersion)throw Error('同期报告版本已变化')
    const grouped=new Map<string,typeof rows>()
    const key=(line:typeof rows[number])=>digest([reportId,line.campaignId,line.adGroupId,line.customerSearchTerm.trim().toLowerCase()])
    if(resolveFailure||batch.some(e=>e.criteria))for(const line of rows){
      const id=key(line)
      const lines=grouped.get(id)??[]
      lines.push(line)
      grouped.set(id,lines)
    }
    // 每批至多 100 个来源，在同一事务一次读取原回执和跟进。
    const ids=batch.flatMap(({row})=>{
      if(!Number.isSafeInteger(row)||!rows[row])throw Error('无效回执')
      const entity=key(rows[row])
      return ['tr_'+entity,'trf_'+entity]
    })
    const logs=new Map((await tx.auditLog.findMany({where:{id:{in:ids}}})).map(log=>[log.id,log]))
    const seen=new Set<string>()
    let created=0
    for(const entry of batch.sort((a,b)=>a.row-b.row)){
      const {row,decision,outcome}=entry
      if(!Number.isSafeInteger(row)||!rows[row]||!decisions.includes(decision)||
        !['保留观察','人工已处理','执行失败'].includes(outcome))throw Error('无效回执')
      const line=rows[row]
      if(group!==undefined&&groupOf(line)!==group)throw Error('回执不属于所选广告组')
      const entityId=key(line)
      if(seen.has(entityId))throw Error('同一来源重复')
      seen.add(entityId)
      const id='tr_'+entityId
      const prior=logs.get(id)
      const followId='trf_'+entityId
      const existing=logs.get(followId)
      if(existing)checkFollowUp(prior,existing,reportId)
      const c=entry.criteria
      if(c!==undefined&&(resolveFailure||!validCriteria(c)))throw Error('复核门槛无效')
      const details={reportId,row,decision,outcome,...(c?{evidence:snapshot(c,decision,termInsights(grouped.get(entityId)).items[0]),criteria:{target:c.target,minimum:c.minimum,confirmed:true as const}}:{})}
      if(resolveFailure){
        const original=prior?.details as typeof details|null
        if(outcome!=='人工已处理'||!prior||prior.entityType!=='AdTermReceipt'||prior.entityId!==entityId||
          prior.action!=='MANUAL_REVIEW'||original?.outcome!=='执行失败'||original.reportId!==reportId||
          original.decision!==decision||original.row!==row)throw Error('未找到对应失败回执')
        if(original.criteria!==undefined&&!validCriteria(original.criteria))throw Error('原复核门槛无效')
        if(original.evidence!==undefined&&(!original.criteria||!matchesEvidence(original.evidence,
          snapshot(original.criteria,decision,termInsights(grouped.get(entityId)).items[0]))))throw Error('原复核依据不一致')
        if(existing){
          if(existing.userId!==actor)throw Error('已由其他人处理')
          continue
        }
        if(verifyOnly)throw Error('跟进记录未核实')
        await tx.auditLog.create({data:{id:followId,userId:actor,entityType:'AdTermReceipt',entityId,
          action:'MANUAL_RESOLVED',details}})
        created++
        continue
      }
      if(prior){
        const saved=prior.details as typeof details|null
        if(prior.userId!==actor||prior.entityId!==entityId||prior.entityType!=='AdTermReceipt'||prior.action!=='MANUAL_REVIEW'||saved?.decision!==decision||
          (saved.evidence!==undefined&&(!details.evidence||!matchesEvidence(saved.evidence,details.evidence)))||
          saved.criteria?.target!==c?.target||saved.criteria?.minimum!==c?.minimum||saved.criteria?.confirmed!==c?.confirmed||
          saved.outcome!==outcome||saved.reportId!==reportId||saved.row!==row)throw Error('已登记不同回执')
        continue
      }
      if(verifyOnly)throw Error('原回执未核实')
      await tx.auditLog.create({data:{id,userId:actor,entityType:'AdTermReceipt',entityId,action:'MANUAL_REVIEW',details}})
      created++
    }
    // Serializable 内重复读取仍使用原快照。提交前锁住原授权路径和账户，遇到并发撤销则整批回滚。
    if(!verifyOnly&&created){
      await tx.$queryRaw`SELECT ur.id FROM user_roles ur
        JOIN users u ON u.id=ur."userId" JOIN roles r ON r.id=ur."roleId"
        WHERE u.id=${actor} ORDER BY ur.id FOR SHARE OF u,ur,r`
      await tx.$queryRaw`SELECT rp.id FROM role_permissions rp
        JOIN permissions p ON p.id=rp."permissionId" JOIN user_roles ur ON ur."roleId"=rp."roleId"
        WHERE ur."userId"=${actor} AND p.code IN ('ads:view','ads:edit','ads:admin')
        ORDER BY rp.id FOR SHARE OF rp,p`
      await tx.$queryRaw`SELECT a.id FROM ad_accounts a
        JOIN ad_marketplaces m ON m."marketplaceId"=a."marketplaceId"
        JOIN ad_reports r ON r."adAccountId"=a.id
        WHERE a.id=${accountId} AND r.id=${reportId} FOR SHARE OF a,m,r`
      // 复核期间若导入凭证被修改或撤销，行锁会触发序列化冲突，整批回滚后重新核验。
      const evidence=await tx.$queryRaw<Array<{id:string}>>`SELECT id FROM audit_logs
        WHERE "entityType"='AdReport' AND "entityId"=${reportId} AND action='IMPORT' FOR SHARE`
      if(evidence.length!==1)throw Error('缺少可信归档')
      if(resolveFailure){
        const originals=Array.from(seen,key=>'tr_'+key)
        const locked=await tx.$queryRaw<Array<{id:string}>>`SELECT id FROM audit_logs
          WHERE id=ANY(${originals}::text[]) AND action='MANUAL_REVIEW' ORDER BY id FOR SHARE`
        if(locked.length!==originals.length)throw Error('未找到对应失败回执')
      }
    }
    if(!await activeUsAccount(tx,accountId,await allowed()))throw Error('复核权限变化')
    return {created,total:batch.length}
  },{isolationLevel:'Serializable'})
  // 两人并发写同一来源时，重读已提交回执再判断是重试还是冲突。
  try{return await write()}catch(error){
    const failure=error as {code?:string;meta?:{code?:string}}
    if(!['P2002','P2034'].includes(failure?.code??'')&&
      !(failure?.code==='P2010'&&failure.meta?.code==='40001'))throw error
    return write()
  }
}


async function trustedSource(tx:Prisma.TransactionClient,actor:string,accountId:string,reportId:string){
    if(!actor?.trim()||!accountId?.trim()||!/^sp_[a-f0-9]{64}$/.test(reportId))throw Error('无效范围')
    const allowed=async()=>await currentAdsViewer(tx,actor)&&await currentAdsEditor(tx,actor)&&await currentAdsAdmin(tx,actor)
    if(!await activeUsAccount(tx,accountId,await allowed()))throw Error('无复核权限')
    const report=await tx.adReport.findFirst({where:{id:reportId,adAccountId:accountId,source:'API',reportType:'SEARCH_TERM'},
      select:{updatedAt:true,consistencyCheck:true,rawRows:true,summary:true,startDate:true,endDate:true,rowCount:true,adAccount:{select:{updatedAt:true,externalId:true,name:true}}}})
    if(!report?.adAccount.externalId||!await hasSingleImport(tx,reportId,accountId,report,report.rowCount))
      throw Error('缺少可信归档')
    const rows=verifiedArchiveRows(reportId,{accountId,profileId:report.adAccount.externalId,
      startDate:report.startDate.toISOString().slice(0,10),endDate:report.endDate.toISOString().slice(0,10)},report.rawRows,report.consistencyCheck)
    if(reconcileTerms(termInsights(rows),report.rowCount,report.summary).length)throw Error('归档对账不符')
    // 同一内容摘要不区分行序，读写双方统一行号，避免重排后错记。
    const ordered=rows.map(({campaignName,adGroupName,...metrics})=>({line:{campaignName,adGroupName,...metrics},key:JSON.stringify(metrics)})).sort((a,b)=>a.key<b.key?-1:a.key>b.key?1:0)
    const pair=(r:typeof rows[number])=>r.campaignId+':'+r.adGroupId
    const ordinals=new Map([...new Set(rows.map(pair))].sort().map((key,i)=>[key,i+1]))
    const groupOf=(line:typeof rows[number])=>ordinals.get(pair(line))
    const {startDate,endDate}=report
    const profile=report.adAccount.externalId
    // 归档时间不是平台出数顺序。仅标记同期间其他绑定版本，禁止推断哪份更新。
    const siblings=(await tx.adReport.findMany({where:{adAccountId:accountId,source:'API',reportType:'SEARCH_TERM',
      startDate,endDate,id:{not:reportId}},select:{id:true,consistencyCheck:true},orderBy:{id:'asc'}}))
      .filter(r=>archiveBinding(r.id,accountId,profile,r.consistencyCheck)==='matched').map(r=>r.id)
    const sourceVersion=digest([actor,accountId,profile,reportId,siblings])
    const checkArchive=async()=>{
      const current=await tx.adReport.findFirst({where:{id:reportId,adAccountId:accountId,source:'API',reportType:'SEARCH_TERM',
        updatedAt:report.updatedAt,adAccount:{updatedAt:report.adAccount.updatedAt,externalId:profile}},select:{id:true}})
      if(!current||!await hasSingleImport(tx,reportId,accountId,report,report.rowCount))throw Error('缺少可信归档')
    }
    return {checkArchive,siblings,sourceVersion,profile,account:report.adAccount.name,rows:ordered.map(entry=>entry.line),groupOf,allowed,startDate:report.startDate,endDate:report.endDate}
}

export async function readTermReceipts(db:PrismaClient,actor:string,accountId:string,reportId:string,page=1,group?:number,filter:keyof typeof receiptFilters='all',
  decision?:Receipt['decision'],outcome?:Receipt['outcome'],query='',exportVersion?:string,sort:ReceiptSort='花费降序',performance:PerformanceFilter={},exact=false){
  if(!Number.isSafeInteger(page)||page<1||page>100000)throw Error('无效分页')
  return db.$transaction(async tx=>{
    const {checkArchive,rows,allowed,startDate,endDate,groupOf,account,profile,siblings,sourceVersion}=await trustedSource(tx,actor,accountId,reportId)
    const names=new Map<number,string|null>()
    for(const line of rows){
      const ordinal=groupOf(line)!
      const label=line.campaignName&&line.adGroupName?line.campaignName+' / '+line.adGroupName:null
      names.set(ordinal,names.has(ordinal)&&names.get(ordinal)!==label?null:label)
    }
    const sources=Array.from(names,([ordinal,name])=>({ordinal,name})).sort((a,b)=>a.ordinal-b.ordinal)
    // 先在全报告合并同一广告组的同名词，再分页。保留首行原编号用于写回。
    const groups=new Map<string,{line:typeof rows[number],row:number,id:string,lines:typeof rows}>()
    rows.forEach((line,row)=>{
      if(group!==undefined&&groupOf(line)!==group)return
      const id='tr_'+digest([reportId,line.campaignId,line.adGroupId,line.customerSearchTerm.trim().toLowerCase()])
      const entry=groups.get(id)??{line,row,id,lines:[] as typeof rows}
      entry.lines.push(line)
      groups.set(id,entry)
    })
    if(!groups.size)throw Error('来源范围不匹配')
    const scoped=[...groups.values()].map(({lines,...entry})=>{
      const metrics=termInsights(lines).items[0]
      return {...entry,metrics,rank:receiptRank(metrics,sort)}
    }).sort((a,b)=>a.rank-b.rank||b.metrics.spend-a.metrics.spend||a.row-b.row)
    // 在分页前按完整来源编号核验回执，避免跨页漏算。
    const readLogs=(ids:string[])=>tx.auditLog.findMany({where:{id:{in:ids}},
      select:{id:true,entityId:true,action:true,entityType:true,details:true,createdAt:true}})
    const byId=new Map(scoped.map(s=>[s.id,s.metrics]))
    const records=new Map<string,Awaited<ReturnType<typeof readLogs>>[number]>()
    const followUps:Awaited<ReturnType<typeof readLogs>>=[]
    for(let i=0;i<scoped.length;i+=2000){
      // 每个来源的两条记录共享查询快照，避免并发跟进导致误判。
      const ids=scoped.slice(i,i+2000).flatMap(({id})=>[id,'trf_'+id.slice(3)])
      for(const log of await readLogs(ids)){
        if(log.id.startsWith('trf_')){followUps.push(log);continue}
        const saved=log.details as (Receipt&{reportId:string})|null
        const original=saved&&rows[saved.row]
        if(!saved||!original||!Number.isSafeInteger(saved.row)||saved.reportId!==reportId||
          log.action!=='MANUAL_REVIEW'||log.entityType!=='AdTermReceipt'||log.id!=='tr_'+log.entityId||
          log.entityId!==digest([reportId,original.campaignId,original.adGroupId,original.customerSearchTerm.trim().toLowerCase()])||
          (saved.criteria!==undefined&&!validCriteria(saved.criteria))||!decisions.includes(saved.decision)||!['保留观察','人工已处理','执行失败'].includes(saved.outcome))
          throw Error('回执不一致')
        if(saved.evidence!==undefined&&(!saved.criteria||!matchesEvidence(saved.evidence,
          snapshot(saved.criteria,saved.decision,byId.get(log.id)!))))throw Error('复核依据不一致')
        records.set(log.id,log)
      }
    }
    const failed=new Set([...records.values()].filter(r=>(r.details as Receipt).outcome==='执行失败').map(r=>r.id))
    // 全范围查跟进，避免遗失首条回执后把来源误判为可重新登记。
    const resolved=new Map<string,Date>()
    for(const follow of followUps){
      const id='tr_'+follow.entityId
      checkFollowUp(records.get(id),follow,reportId)
      failed.delete(id)
      resolved.set(id,follow.createdAt)
    }
    // 决定与结果均按原回执筛选。追加处理不覆盖失败事实。
    const search=query.trim().toLowerCase()
    const selected=scoped.filter(({id,line,metrics})=>{
      if(!matchesPerformance(metrics,performance))return false
      if(exact?(!search||metrics.term.trim().toLowerCase()!==search):
        search&&![metrics.term,names.get(groupOf(line)!)].some(v=>v?.toLowerCase().includes(search)))return false
      const saved=records.get(id)?.details as Receipt|undefined
      return (!decision||saved?.decision===decision)&&(!outcome||saved?.outcome===outcome)
    })
    const termKey=(term:string)=>term.trim().toLowerCase()
    // 零订单筛选会隐藏同词已出单来源。仅在本次授权的广告组范围内提示，不改变筛选合计。
    const convertedTerms=new Set(scoped.filter(r=>r.metrics.orders).map(r=>termKey(r.metrics.term)))
    const counts={crossGroup:0,all:selected.length,pending:0,recorded:0,failed:0,resolved:0,different:0,unrated:0}
    // 状态按钮切换前的全页范围，已跟进的失败项不再计入。
    const backlogAmount=(match:(id:string)=>boolean)=>{
      const rows=selected.filter(r=>match(r.id)).map(r=>r.metrics)
      return {spend:termAmounts(rows).spend,zeroOrderSpend:termAmounts(rows.filter(r=>r.orders===0)).spend}
    }
    const backlog={pending:backlogAmount(id=>!records.has(id)),failed:backlogAmount(id=>failed.has(id))}
    const reasons=new Map<string,number>()
    const filtered=selected.filter(({id,metrics})=>{
      const saved=records.get(id)?.details as Receipt|undefined
      const difference=saved?.evidence?.difference
      const flags={crossGroup:metrics.orders===0&&convertedTerms.has(termKey(metrics.term)),pending:!saved,recorded:!!saved,failed:failed.has(id),resolved:resolved.has(id),
        different:!!difference,unrated:!!saved&&!saved.evidence}
      if(difference)reasons.set(difference,(reasons.get(difference)??0)+1)
      for(const key of Object.keys(flags) as (keyof typeof flags)[])if(flags[key])counts[key]++
      return filter==='all'||flags[filter]
    })
    const differenceReasons=Array.from(reasons,([label,count])=>({label,count})).sort((a,b)=>b.count-a.count)
    const totals={orders:0,clicks:0}
    for(const {metrics} of filtered){
      if(metrics.orders===undefined)throw Error('缺少订单量')
      totals.orders+=metrics.orders
      totals.clicks+=metrics.clicks
    }
    if(!Object.values(totals).every(Number.isSafeInteger))throw Error('筛选汇总超限')
    // 每个来源已按活动、广告组和词合并。仅比较本次筛选范围内的来源，跨页统计。
    const terms=new Map<string,{sources:number;withOrders:number}>()
    for(const {metrics} of filtered){
      const key=termKey(metrics.term)
      const term=terms.get(key)??{sources:0,withOrders:0}
      term.sources++
      if(metrics.orders)term.withOrders++
      terms.set(key,term)
    }
    const zeroOrders=filtered.filter(r=>r.metrics.orders===0)
    const conflicts=zeroOrders.filter(r=>convertedTerms.has(termKey(r.metrics.term)))
    const summary={conflictCount:conflicts.length,conflictSpend:termAmounts(conflicts.map(r=>r.metrics)).spend,distinctTerms:terms.size,...totals,...termAmounts(filtered.map(r=>r.metrics)),zeroOrderCount:zeroOrders.length,
      zeroOrderSpend:termAmounts(zeroOrders.map(r=>r.metrics)).spend}
    const current=Math.min(page,Math.max(1,Math.ceil(filtered.length/50)))
    // 导出必须对应用户刚复核的整份筛选结果，包括不在当前页的跟进记录。
    const context={otherVersions:siblings.length,mode:performance.mode??null,maxAcos:performance.maxAcos??null,minSpend:performance.minSpend??0,minClicks:performance.minClicks??0,zeroOrders:!!performance.zeroOrders,sort,account,from:startDate.toISOString().slice(0,10),to:endDate.toISOString().slice(0,10),
      report:reportId.slice(0,15),group:group===undefined?'全部广告组':'广告组 '+group,
      filter:receiptFilters[filter],decision:decision??'全部',outcome:outcome??'全部',query:query.trim(),exact}
    const version=digest([actor,accountId,reportId,context,siblings,
      filtered.map(({id,line})=>[id,groupOf(line),names.get(groupOf(line)!),records.get(id)?.details,
        records.get(id)?.createdAt,resolved.get(id)])])
    if(exportVersion!==undefined&&(!filtered.length||exportVersion!==version))throw Error('筛选结果已变化')
    const items=(exportVersion?filtered:filtered.slice((current-1)*50,current*50)).map(({line,row,id,metrics})=>{
      const log=records.get(id)
      const saved=log?.details as (Receipt&{reportId:string})|undefined
      const {sources,withOrders}=terms.get(termKey(metrics.term))!
      return {otherGroupConverted:metrics.orders===0&&convertedTerms.has(termKey(metrics.term)),termSources:sources,orderedSources:withOrders,row,term:metrics.term,clicks:metrics.clicks,spend:metrics.spend,sales:metrics.sales,
        orders:metrics.orders,impressions:metrics.impressions,acos:metrics.acos,lines:metrics.rows,
        source:id.slice(3,15),ordinal:groupOf(line)!,sourceName:names.get(groupOf(line)!)??null,receipt:saved?{
          basis:saved.criteria?{target:saved.criteria.target,minimum:saved.criteria.minimum,
            version:saved.evidence?.version,status:saved.evidence?.status,hint:saved.evidence?.hint,difference:saved.evidence?.difference}:null,row:saved.row,decision:saved.decision,outcome:saved.outcome,at:log?.createdAt,resolvedAt:resolved.get(id)}:null}
    })
    await checkArchive()
    if(!await activeUsAccount(tx,accountId,await allowed()))throw Error('复核权限变化')
    return {version,sourceVersion,context,sources,items,total:filtered.length,counts,backlog,differenceReasons,summary,startDate,endDate,page:current}
  })
}

export function receiptCsv(data:Awaited<ReturnType<typeof readTermReceipts>>){
  if(!data.total||data.items.length!==data.total)throw Error('导出范围不完整')
  const c=data.context
  const header=['站点','广告账户','报告版本','开始日期','结束日期','广告组范围','状态筛选','决定筛选','首次结果筛选','查询条件','搜索词','报告内广告组序号','广告活动及广告组','来源标识','合并行数','曝光','点击','花费 USD',
    '7天订单','点击率 %','转化率 %','CPC USD','7天销售 USD','ACoS %','目标 ACoS %','最低点击','规则版本','分类','原建议','决定差异',
    '人工决定','首次结果（人工自报）','登记时间 UTC','跟进结果（人工自报）','跟进时间 UTC','查询匹配方式','同期其他绑定版本数',...performanceHeaders,
    '零订单来源在所选广告组范围内有同词出单（筛选前）','筛选内同词来源数','其中有订单来源数','其他组有同词订单的零订单来源数（仅首行）','对应花费 USD（仅首行）','筛选去重词数（仅首行）','筛选零订单来源数（仅首行）','筛选零订单花费 USD（仅首行）','筛选来源数（仅首行）','筛选花费 USD（仅首行）','筛选7天销售 USD（仅首行）','筛选点击（仅首行）','筛选7天订单（仅首行）','筛选 ACoS %（仅首行）']
  const {spend,sales,clicks,orders,acos}=data.summary
  const totals=[data.summary.conflictCount,data.summary.conflictSpend,data.summary.distinctTerms,data.summary.zeroOrderCount,data.summary.zeroOrderSpend,data.total,spend,sales,clicks,orders,acos?.toFixed(2)]
  const rows=data.items.map((r,index)=>{
    const rates=termRates(r)
    const receipt=r.receipt,basis=receipt?.basis
    return ['美国站',c.account,c.report,c.from,c.to,c.group,c.filter,c.decision,c.outcome,c.query,r.term,r.ordinal,r.sourceName,r.source,
      r.lines,r.impressions,r.clicks,r.spend,r.orders,rates.ctr,rates.cvr,rates.cpc,r.sales,r.acos?.toFixed(2),basis?.target,basis?.minimum,
      basis?.version,basis?.status,basis?.hint,basis?.difference,receipt?.decision,receipt?.outcome??'待登记',
      receipt?.at?.toISOString(),receipt?.resolvedAt?'人工已处理':'',receipt?.resolvedAt?.toISOString(),c.exact?'搜索词精确':c.query?'搜索词或来源包含':'不限',c.otherVersions,...performanceCells({...c,mode:c.mode??undefined,maxAcos:c.maxAcos??undefined},c.sort),r.otherGroupConverted?'是':'',r.termSources,r.orderedSources,...(index?totals.map(()=>null):totals)]
  })
  return '\uFEFF'+[header,...rows].map(row=>row.map(reviewCell).join(',')).join('\r\n')
}
