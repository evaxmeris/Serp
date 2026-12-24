import {accountPermission,ownerGrants,ownerCapabilities} from './account-permission'
import {createHash,randomUUID} from 'node:crypto'
import type {Prisma,PrismaClient} from '@prisma/client'
import {currentAdsAdmin,currentAdsViewer,usMarketplaceId} from './bid-market'
import {archiveStatus,archiveTerms,hasSingleImport,archiveEvidence} from './report-archive'
import {platformReportId,readSearchReport,reportWindow} from './live-report'
import {precedingWeek} from './report-timing'
import {decrypt} from '@/lib/crypto-utils'

// 仅受信维护流程提供已复核的原期间，不接受平台报告编号或自定义拉取区间。
export type Recovery={startDate:string;endDate:string;confirmResume:true}

function parseCheckpoint(value:string){
  try{
    const parsed=JSON.parse(value)
    if(typeof parsed?.id==='string'&&platformReportId.test(parsed.id)&&
      typeof parsed.startDate==='string'&&typeof parsed.endDate==='string')
      return {id:parsed.id as string,startDate:parsed.startDate as string,endDate:parsed.endDate as string}
  }catch{}
  throw Error('报表断点格式异常')
}

function resumeDigest(scope:string,row:{id:string;value:string;updatedAt:Date}){
  return createHash('sha256').update(JSON.stringify(['resume-v1',scope,row.id,row.value,row.updatedAt])).digest('hex')
}

function resumeReceipt(scope:string,key:string){
  return 'resume_'+createHash('sha256').update(JSON.stringify([scope,key])).digest('hex')
}

function recoverablePeriod(start:string,end:string,cutoff:string){
  const date=(v:string)=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&
    Number.isFinite(Date.parse(v))&&new Date(v).toISOString().slice(0,10)===v
  return date(start)&&date(end)&&Date.parse(end)-Date.parse(start)===6*86400000&&end<cutoff
}

// 同账户、同版本的人工请求仅允许一个进行中。网络期间不占用数据库连接。
const manualKey=(accountId:string,version:string)=>'ads.sp.manual.'+createHash('sha256').update(JSON.stringify([accountId,version])).digest('hex')
const leaseCutoff=()=>new Date(Date.now()-300000)
async function claimManual(db:PrismaClient,accountId:string,version:string){
  const key=manualKey(accountId,version)
  const value=randomUUID()
  const claimed=await db.$transaction(async tx=>{
    const replaced=await tx.systemConfig.updateMany({where:{key,updatedAt:{lte:leaseCutoff()}},data:{value}})
    if(replaced.count)return true
    return (await tx.systemConfig.createMany({data:[{key,value}],skipDuplicates:true})).count===1
  })
  if(!claimed)throw Error('人工归档进行中')
  return {
    async valid(tx:Prisma.TransactionClient){
      if(tx===db)return !!await tx.systemConfig.findFirst({where:{key,value,updatedAt:{gt:leaseCutoff()}},select:{id:true}})
      const locked=await tx.$queryRaw<Array<{id:string}>>`SELECT id FROM system_configs
        WHERE key=${key} AND value=${value} AND "updatedAt">${leaseCutoff()} FOR UPDATE`
      return locked.length===1
    },
    release:()=>db.systemConfig.deleteMany({where:{key,value}})
  }
}

// 服务端单轮导入。调用者提供已认证身份，不能传入凭证、下载链接、原始明细或平台账户编号。
export async function importSearchReport(db:PrismaClient,userId:string,accountId:string,request:typeof fetch=fetch,
  delegation?:{scope:string;worker?:string;check:(tx:Prisma.TransactionClient)=>Promise<boolean>},recovery?:Recovery,expectedVersion?:string,manualResumeKey?:string,continueKey?:string){
  const allowed=async(tx:Prisma.TransactionClient)=>await currentAdsViewer(tx,userId)&&await currentAdsAdmin(tx,userId)&&(!delegation||await delegation.check(tx))
  if(!await allowed(db))throw Error('缺少报表归档权限')
  const where={id:accountId,platformCode:'amazon',marketplaceId:usMarketplaceId,isActive:true,deletedAt:null,
    marketplace:{isActive:true,code:'US',currency:'USD'}}
  const account=await db.adAccount.findFirst({where,select:{updatedAt:true,externalId:true,clientId:true,clientSecret:true,refreshToken:true}})
  if(!account?.externalId||!/^\d{1,24}$/.test(account.externalId))throw Error('缺少有效美站绑定')
  if(expectedVersion!==undefined&&expectedVersion!==account.updatedAt.toISOString())throw Error('账户版本变化')
  const {updatedAt:accountVersion,clientId,clientSecret,refreshToken}=account
  const profileId=account.externalId
  function read(value:string|null){
    if(!value||!/^[a-f0-9]{60,}$/.test(value))throw Error('加密配置不完整')
    const plain=decrypt(value)
    if(!plain||plain===value)throw Error('配置读取失败')
    return plain
  }
  // 一个身份与账户版本一个断点。跨美西午夜先补齐未完成窗口。
  const scope=pendingScope(userId,accountId,profileId,account.updatedAt.toISOString(),delegation?.scope)
  const manual=!delegation&&expectedVersion!==undefined
  const lease=manual?await claimManual(db,accountId,expectedVersion):null
  try{return await run()}finally{await lease?.release()}
  async function run(){
    const valid=async(tx:Prisma.TransactionClient)=>{
      if(lease&&!await lease.valid(tx))return false
      // 调度侧同时锁定委托和账户。人工导入仅保护本账户版本，允许同版本调度并发读取。
      if(!delegation&&tx!==db){
        const locked=await tx.$queryRaw<Array<{id:string}>>`SELECT id FROM ad_accounts
          WHERE id=${accountId} AND "updatedAt"=${accountVersion} FOR SHARE`
        if(locked.length!==1)return false
      }
      return await allowed(tx)&&await tx.adAccount.findFirst({
        where:{...where,externalId:profileId,updatedAt:accountVersion},select:{id:true}})
    }
    const prior=await db.systemConfig.findUnique({where:{key:scope}})
    const now=new Date()
    let period=reportWindow(now)
    let resumeId:string|undefined
    if(continueKey!==undefined&&(!manual||recovery||manualResumeKey!==undefined||!prior||resumeDigest(scope,prior)!==continueKey))
      throw Error('原任务已变化')
    if(manualResumeKey!==undefined){
      if(!manual||recovery||!prior||resumeDigest(scope,prior)!==manualResumeKey)throw Error('原任务已变化')
      const {startDate,endDate}=parseCheckpoint(prior.value)
      recovery={startDate,endDate,confirmResume:true}
    }
    if(recovery&&!prior)throw Error('无可恢复的原任务')
    if(prior){
      const old=parseCheckpoint(prior.value)
      const previous=reportWindow(now,true)
      if(recovery){
        const {startDate,endDate}=recovery
        if(recovery.confirmResume!==true||!recoverablePeriod(startDate,endDate,previous.endDate)||
          old.startDate!==startDate||old.endDate!==endDate)
          throw Error('原任务期间不符')
        period={startDate,endDate}
        resumeId=old.id
      }else if([period,previous].some(w=>w.startDate===old.startDate&&w.endDate===old.endDate)){
        period={startDate:old.startDate,endDate:old.endDate}
        resumeId=old.id
      }else if(recoverablePeriod(old.startDate,old.endDate,previous.endDate)){
        throw Error('未完成报表已超出自动续查窗口，请核对原任务后再恢复')
      }else throw Error('报表断点期间异常')
    }
    // 账户锁内仅阻止重复申请。不同操作人不能接管原任务或获知其编号。
    if(manual&&!prior&&await peerPending(db,userId,accountId,profileId,accountVersion.toISOString(),period))
      throw Error('同期报告已申请')
    const windowKey=windowDigest(scope,period)
    const doneId='spdone_'+windowKey
    // 先检查轮询记录，避免已完成窗口的旧回执掩盖丢失的任务号。
    const delayKey=delayFor(scope)
    // 手动入口也须遵守平台等待期，浏览器刷新或服务重启均不能绕过。
    const persistDelay=manual||!!delegation?.worker
    const delay=persistDelay?await db.systemConfig.findUnique({where:{key:delayKey}}):null
    const timing=delay?pollDelay(delay,!!prior):null
    if(delegation){
      // 只在快照内读取完成凭证与对应明细，事务结束后实时核对委托和账户。
      const completed=await db.$transaction(async tx=>{
        const checkpoint=await tx.systemConfig.findUnique({where:{key:scope},select:{id:true,value:true,updatedAt:true}})
        if(checkpoint?.id!==prior?.id||checkpoint?.value!==prior?.value||
          checkpoint?.updatedAt.getTime()!==prior?.updatedAt.getTime())throw Error('报表断点已变化')
        const evidence=await tx.auditLog.findMany({where:{id:{in:[doneId,'empty_'+windowKey]}}})
        const previous=evidence.find(r=>r.id===doneId)
        const emptyProof=evidence.find(r=>r.id==='empty_'+windowKey)
        // 同一窗口的断点与完成凭证应在一次事务中交替，不自动清除异常断点或重发请求。
        if(prior&&evidence.length)throw Error('报表断点与完成凭证并存，请核对原任务')
        if(emptyProof&&!previous)throw Error('空报告缺少完成回执')
        if(!previous)return null
        const details=previous.details as {id:string|null;startDate:string;endDate:string}|null
        if(previous.userId!==userId||previous.entityId!==accountId||previous.entityType!=='AdAccount'||
          previous.action!=='REPORT_COMPLETE'||details?.startDate!==period.startDate||details.endDate!==period.endDate)throw Error('委托完成记录不符')
        if(details.id!==null){
          if(emptyProof||typeof details.id!=='string'||await archiveStatus(tx,{accountId,profileId,...period},details.id)!=='verified')
            throw Error('已完成归档需复核')
        }else if(!validEmpty(emptyProof,userId,accountId,period))throw Error('空报告凭证缺失')
        return details
      },{isolationLevel:'RepeatableRead',timeout:15000})
      if(completed){
        if(!await valid(db))throw Error('账户或授权已变更')
        return {status:'ready' as const,...period,empty:completed.id===null,reused:true,
          saved:completed.id?{id:completed.id,created:false}:undefined}
      }
    }
    const finish=async(tx:Prisma.TransactionClient,id:string|null)=>{
      if(!delegation){
        if(manual)await tx.systemConfig.deleteMany({where:{key:delayKey}})
        return
      }
      if(id!==null&&await tx.auditLog.findUnique({where:{id:'empty_'+windowKey},select:{id:true}}))
        throw Error('同一委托期间出现不同报告')
      await tx.systemConfig.deleteMany({where:{key:delayKey}})
      const entry=await tx.auditLog.upsert({where:{id:doneId},update:{},create:{id:doneId,userId,
        entityId:accountId,entityType:'AdAccount',action:'REPORT_COMPLETE',details:{...period,id}}})
      const details=entry.details as {id:string|null;startDate:string;endDate:string}|null
      if(entry.userId!==userId||entry.entityId!==accountId||entry.entityType!=='AdAccount'||entry.action!=='REPORT_COMPLETE'||
        details?.id!==id||details.startDate!==period.startDate||details.endDate!==period.endDate)throw Error('同一委托期间出现不同报告')
    }
    // 同一任务号也可能被撤销后重建。只允许消费本轮读到的那一版断点。
    const priorKey=prior?{id:prior.id,key:scope,value:prior.value,updatedAt:prior.updatedAt}:null
    const clear=async(tx:Prisma.TransactionClient)=>{
      if(priorKey){
        if((await tx.systemConfig.deleteMany({where:priorKey})).count!==1)throw Error('报表断点已变化')
      }else if(await tx.systemConfig.findUnique({where:{key:scope},select:{id:true}})){
        throw Error('已有其他报表任务')
      }
    }
    // 数据库断点跨轮次复用，内存中的下载只属于本轮。
    if(timing){
      const {state,retryAt}=timing
      const retrySeconds=Math.ceil((retryAt-Date.now())/1000)
      if(retrySeconds>0){
        if(!await valid(db))throw Error('账户或授权已变更')
        return {status:'pending' as const,...period,state,localWait:true,ageMinutes:null,retrySeconds,saved:undefined,empty:false}
      }
    }
    const checkpoint={scope,accountId,accountVersion:accountVersion.toISOString(),singleUse:persistDelay,resumeId,
      clear:async()=>db.$transaction(async tx=>{
        if(!await valid(tx))throw Error('账户或授权已变更')
        await clear(tx)
        if(persistDelay)await tx.systemConfig.deleteMany({where:{key:delayKey}})
        if(recovery&&prior)await tx.auditLog.create({data:{userId,action:'REPORT_UNAVAILABLE',
          entityType:'AdsReportCheckpoint',entityId:prior.id,details:{accountId,...period}}})
      }),
      save:async(id:string)=>{
        const value=JSON.stringify({...period,id})
        await db.$transaction(async tx=>{
          if(!await valid(tx))throw Error('账户或授权已变更')
          if(priorKey){
            if(priorKey.value===value){
              if(!await tx.systemConfig.findFirst({where:priorKey,select:{id:true}}))throw Error('报表断点已变化')
            }else if((await tx.systemConfig.updateMany({where:priorKey,data:{value}})).count!==1)
              throw Error('报表断点已变化')
          }else{
            const active=await tx.systemConfig.upsert({where:{key:scope},create:{key:scope,value},update:{}})
            if(active.value!==value)throw Error('已有其他报表任务')
          }
          if(!await valid(tx))throw Error('账户或授权已变更')
        })
      }}

    let saved:{id:string;created:boolean}|undefined
    // 外部请求之间也可能发生委托撤销，逐次复核后才能继续。
    const guarded:typeof fetch=async(input,init)=>{
      if(!await valid(db))throw Error('账户或授权已变更')
      if(recovery){
        if(!priorKey||!await db.systemConfig.findFirst({where:priorKey,select:{id:true}}))throw Error('报表断点已变化')
        if(new URL(String(input)).pathname==='/reporting/reports')throw Error('恢复时禁止申请新报告')
      }
      return request(input,init)
    }
    const result=await readSearchReport({externalId:profileId,clientId:read(clientId),
      clientSecret:read(clientSecret),refreshToken:read(refreshToken)},guarded,period,async(reportId,rows)=>{
      saved=await db.$transaction(async tx=>{
        if(!await valid(tx))throw Error('账户或授权已变更')
        // 空数组是已完成的空报告。留审计证据和日期，不伪造零花费明细。
        if(!rows.length){
          const id='empty_'+windowKey
          const event=await tx.auditLog.upsert({where:{id},create:{id,userId,action:'EMPTY_REPORT',
            entityType:'AdAccount',entityId:accountId,details:{...period,source:'API',rowCount:0}},update:{}})
          if(!validEmpty(event,userId,accountId,period)||!await valid(tx))
            throw Error('空报告核验失败')
          if(recovery&&prior)await tx.auditLog.create({data:{userId,action:'RESUME_REPORT',
            ...(manualResumeKey?{id:resumeReceipt(scope,manualResumeKey)}:{}),
            entityType:'AdsReportCheckpoint',entityId:prior.id,details:{accountId,...period,created:false,empty:true}}})
          await finish(tx,null)
          await clear(tx)
          return undefined
        }
        const record=await archiveTerms(tx,{accountId,profileId,reportId,...period},rows)
        if(record.created)await tx.auditLog.create({data:{userId,action:'IMPORT',entityType:'AdReport',
          entityId:record.id,details:{accountId,...period,source:'API',rowCount:rows.length,...(delegation?{delegation:delegation.scope}:{})}}})
        // 复用已有报告时不能凭明细补造导入审计，或为缺证据的报告签发完成回执。
        else if(!await hasSingleImport(tx,record.id,accountId,period,rows.length))
          throw Error('历史报告导入凭证缺失、重复或与归档不符')
        if(!await valid(tx))throw Error('账户或授权已变更')
        await finish(tx,record.id)
        await clear(tx)
        if(recovery&&prior)await tx.auditLog.create({data:{userId,action:'RESUME_REPORT',
            ...(manualResumeKey?{id:resumeReceipt(scope,manualResumeKey)}:{}),
          entityType:'AdsReportCheckpoint',entityId:prior.id,details:{accountId,...period,...(manualResumeKey?{reportVersion:record.id}:{}),created:record.created}}})
        return record
      })
    },checkpoint)
    if(persistDelay&&result.status==='pending'){
      await db.$transaction(async tx=>{
        if(!await valid(tx))throw Error('账户或授权已变更')
        if(manual){
          const active=await tx.systemConfig.findUnique({where:{key:scope},select:{value:true}})
          if(!active&&result.state!=='throttled')throw Error('报表断点已变化')
          if(active){
            const saved=parseCheckpoint(active.value)
            if(saved.startDate!==period.startDate||saved.endDate!==period.endDate)throw Error('报表期间已变化')
          }
          const latest=await tx.systemConfig.findUnique({where:{key:delayKey}})
          if(latest&&pollDelay(latest,!!active).retryAt>=Date.now()+result.retrySeconds*1000)return
        }
        const value=result.state+'/'+result.retrySeconds
        await tx.systemConfig.upsert({where:{key:delayKey},create:{key:delayKey,value},update:{value,updatedAt:new Date()}})
      },manual?{isolationLevel:'Serializable'}:undefined)
    }
    return {status:result.status,...period,saved,empty:result.status==='ready'&&result.rowCount===0,...(result.status==='pending'?
      {state:result.state,ageMinutes:result.ageMinutes,retrySeconds:result.retrySeconds}:{})}
  }
}

function pendingScope(user:string,account:string,profile:string,version:string,grant?:string){
  return 'ads.sp.pending.'+createHash('sha256').update(JSON.stringify([
    user,account,profile,version,...(grant?[grant]:[])
  ])).digest('hex')
}
function windowDigest(scope:string,period:ReturnType<typeof reportWindow>){
  return createHash('sha256').update(JSON.stringify([scope,period.startDate,period.endDate])).digest('hex')
}

function validEmpty(row:{userId:string|null;action:string;entityId:string|null;entityType:string;details:unknown}|undefined,
  userId:string,accountId:string,period:ReturnType<typeof reportWindow>){
  if(!row||row.userId!==userId||row.action!=='EMPTY_REPORT'||row.entityId!==accountId||row.entityType!=='AdAccount')return false
  const d=row?.details as Record<string,unknown>|null
  return d?.startDate===period.startDate&&d.endDate===period.endDate&&d.source==='API'&&d.rowCount===0
}

// 只报告本委托版本的完成凭证，不用手动导入或其他账户的归档推断调度成功。
export async function recentWindows(db:PrismaClient,grant:{executor:string;accountId:string;accountVersion:string},revision:string,openWindow?:string,collect?:(period:'before'|'after',items:import('./term-insights').TermItem[])=>void){
  // 完成凭证、明细、导入记录与断点必须来自同一数据库快照。调用方仍在读完后实时复核权限。
  return db.$transaction(tx=>readWindowSnapshot(tx,grant,revision,openWindow,collect),
    {isolationLevel:'RepeatableRead',timeout:15000})
}

async function readWindowSnapshot(db:Prisma.TransactionClient,grant:{executor:string;accountId:string;accountVersion:string},revision:string,openWindow?:string,collect?:(period:'before'|'after',items:import('./term-insights').TermItem[])=>void){
  const {executor,accountId,accountVersion}=grant
  const account=await db.adAccount.findFirst({where:{id:accountId,updatedAt:new Date(accountVersion)},select:{externalId:true}})
  if(!account?.externalId)throw Error('账户版本变化')
  const scope=pendingScope(executor,accountId,account.externalId,accountVersion,revision)
  const now=new Date()
  const periods=[reportWindow(now),reportWindow(now,true)]
  // 调度只续查最近两个滚动窗口，周对比仅复用已有凭证。
  const lookup=[...periods,precedingWeek(periods[0])]
  const ids=lookup.map(p=>'spdone_'+windowDigest(scope,p))
  const emptyIds=lookup.map(p=>'empty_'+windowDigest(scope,p))
  const records=await db.auditLog.findMany({where:{id:{in:[...ids,...emptyIds]}},
    select:{id:true,createdAt:true,details:true,userId:true,entityType:true,entityId:true,action:true}})
  const profileId=account.externalId
  const verified=await Promise.all(lookup.map(async(period,i)=>{
    const entry=records.find(r=>r.id===ids[i])
    const d=entry?.details as {startDate?:string;endDate?:string;id?:string|null}|null
    const hasEmpty=records.find(r=>r.id===emptyIds[i])
    const valid=entry&&entry.userId===executor&&entry.entityType==='AdAccount'&&entry.entityId===accountId&&
      entry.action==='REPORT_COMPLETE'&&(!hasEmpty||d?.id===null)&&d?.startDate===period.startDate&&d.endDate===period.endDate&&
      (d.id===null||typeof d.id==='string'&&/^sp_[a-f0-9]{64}$/.test(d.id))
    if(!entry)return {...period,completedAt:null,empty:false,verification:hasEmpty?'invalid-empty':'missing-receipt'}
    const proof=!valid||d?.id===undefined?{verification:'invalid-receipt'}:d.id===null?
      {verification:validEmpty(hasEmpty,executor,accountId,period)?'empty':'invalid-empty'}:
      await archiveEvidence(db,{accountId,profileId,...period},d.id,collect&&i!==1?items=>collect(i===0?'after':'before',items):undefined)
    const analysisKey = d?.id && proof.verification === 'verified'
      ?createHash('sha256').update(JSON.stringify([entry.id,d.id])).digest('hex'):undefined
    return {...period,analysisKey,...(analysisKey&&analysisKey===openWindow?{reportId:d?.id}:{}),completedAt:entry.createdAt.toISOString(),empty:proof.verification==='empty',...proof}
  }))
  const windows=verified.slice(0,2)
  const keys=[scope,delayFor(scope)]
  const config=await db.systemConfig.findMany({where:{key:{in:keys}},select:{key:true,value:true,updatedAt:true}})
  const pending=config.find(c=>c.key===scope)
  const poll=pollSummary(pending,config.find(c=>c.key===keys[1]),periods,now)
  // 轮询间隔损坏时仍独立核对断点，避免同期间完成凭证被误判为可分析。
  const checkpoint=poll?.state==='invalid'&&pending?pollSummary(pending,undefined,periods,now):poll
  if(checkpoint?.state==='review'&&'startDate' in checkpoint&&checkpoint.startDate&&checkpoint.endDate){
    const key=windowDigest(scope,{startDate:checkpoint.startDate,endDate:checkpoint.endDate})
    const collision=await db.auditLog.findFirst({where:{id:{in:['spdone_'+key,'empty_'+key]}},select:{id:true}})
    if(collision)return {windows,baseline:undefined,poll:{state:'conflict',startDate:checkpoint.startDate,endDate:checkpoint.endDate}}
  }
  const index=checkpoint?.window==='current'?0:checkpoint?.window==='previous'?1:-1
  if(index>=0&&windows[index].verification!=='missing-receipt'){
    return {baseline:undefined,windows:windows.map((w,i)=>i!==index?w:{...periods[i],completedAt:null,empty:false,
      verification:'invalid-receipt',analysisKey:undefined,reportId:undefined,metrics:undefined}),poll:{state:'conflict',...periods[index]}}
  }
  const prior=verified[2]
  // 前期下钻同时绑定两份归档，本期换版后不能沿用旧对比入口。
  const current=windows[0]
  const pairKey='analysisKey' in current&&current.analysisKey&&'analysisKey' in prior&&prior.analysisKey?
    createHash('sha256').update(JSON.stringify(['week',current.analysisKey,prior.analysisKey])).digest('hex'):undefined
  const priorReport=records.find(r=>r.id===ids[2])?.details as {id?:string}|null
  const baseline=pairKey&&windows[0].verification==='verified'&&prior?.verification==='verified'&&
    'metrics' in prior&&prior.metrics&&poll?.state!=='invalid'?
    {startDate:prior.startDate,endDate:prior.endDate,metrics:prior.metrics,analysisKey:pairKey,
      ...(openWindow===pairKey?{reportId:priorReport?.id}:{})}:undefined
  const baselineIssue=windows[0].verification==='verified'&&prior&&prior.verification!=='verified'&&poll?.state!=='invalid'?
    {startDate:prior.startDate,endDate:prior.endDate,verification:prior.verification}:undefined
  return {windows,poll,baseline,baselineIssue}
}

const delayFor=(scope:string)=>'ads.sp.delay.'+scope.slice('ads.sp.pending.'.length)
type PollRow={value:string;updatedAt:Date}
function pollDelay(delay:PollRow,hasCheckpoint:boolean){
  const [state,seconds,...rest]=delay.value.split('/')
  if(state!=='queued'&&state!=='processing'&&state!=='throttled')throw Error('轮询状态异常')
  if(!hasCheckpoint&&state!=='throttled')throw Error('轮询缺少报表断点')
  const retryAt=delay.updatedAt.getTime()+Number(seconds)*1000
  if(rest.length||!/^\d+$/.test(seconds)||!Number.isFinite(new Date(retryAt).getTime())||
    (state==='throttled'?Number(seconds)<60:!['20','60','120'].includes(seconds)))throw Error('轮询间隔异常')
  return {state,retryAt}
}

async function peerPending(db:Prisma.TransactionClient,userId:string,accountId:string,profileId:string,version:string,period:ReturnType<typeof reportWindow>){
  const recent=await db.systemConfig.findMany({
    where:{key:{startsWith:'ads.sp.pending.'},createdAt:{gt:new Date(Date.now()-7200000)}},
    select:{key:true,value:true}
  })
  if(recent.length){
    const peers=await db.user.findMany({where:{id:{not:userId},isActive:true},select:{id:true}})
    const keys=new Set(peers.map(u=>pendingScope(u.id,accountId,profileId,version)))
    for(const row of recent){
      if(!keys.has(row.key))continue
      const other=parseCheckpoint(row.value)
      if(other.startDate===period.startDate&&other.endDate===period.endDate)
        return true
    }
  }
  return false
}

// 在线查看可以只读续查本人同一期间的归档任务，不能消费、替换或重置归档断点。
export async function onlineResume(db:PrismaClient,user:string,accountId:string,profile:string,version:string,period:ReturnType<typeof reportWindow>){
  const scope=pendingScope(user,accountId,profile,version)
  const rows=await db.systemConfig.findMany({where:{key:{in:[scope,delayFor(scope)]}},select:{key:true,id:true,value:true,updatedAt:true}})
  const row=rows.find(r=>r.key===scope)
  const delay=rows.find(r=>r.key!==scope)
  const old=row?parseCheckpoint(row.value):null
  if(!old||old.startDate!==period.startDate||old.endDate!==period.endDate){
    if(await peerPending(db,user,accountId,profile,version,period))return {peer:true}
    if(old)return
  }
  const wait=delay?pollDelay(delay,!!row):null
  const seconds=wait?Math.ceil((wait.retryAt-Date.now())/1000):0
  const pending=wait&&seconds>0?{...period,status:'pending' as const,state:wait.state,ageMinutes:null,
    retrySeconds:seconds,platformReceipt:old?{reportSuffix:old.id.slice(-6)}:undefined}:undefined
  if(!row||!old)return pending?{pending}:undefined
  return {pending,checkpoint:{scope:resumeDigest(scope,row),resumeId:old.id,save:async()=>{},clear:async()=>{}},
    valid:async()=>!!await db.systemConfig.findFirst({where:row,select:{id:true}})}
}

function pollSummary(pending:PollRow|undefined,delay:PollRow|undefined,periods:ReturnType<typeof reportWindow>[],now:Date){
  if(!pending&&!delay)return null
  try{
    const timing=delay?pollDelay(delay,!!pending):null
    let window='new'
    if(pending){
      const old=parseCheckpoint(pending.value)
      const index=periods.findIndex(w=>w.startDate===old.startDate&&w.endDate===old.endDate)
      if(index<0)return recoverablePeriod(old.startDate,old.endDate,periods[1].endDate)?
        {state:'review',startDate:old.startDate,endDate:old.endDate,
          ...(timing&&timing.retryAt>now.getTime()?{retryAt:new Date(timing.retryAt).toISOString()}:{})}:{state:'invalid'}
      window=index?'previous':'current'
    }
    if(!timing)return {state:'pending',window}
    const {state,retryAt}=timing
    return {state,window,retryAt:retryAt>now.getTime()?new Date(retryAt).toISOString():null}
  }catch{return {state:'invalid'}}
}

// 人工归档只读回本人断点和账户最近归档，不推断调度或本次提交成功。
export async function manualArchiveState(db:PrismaClient,user:string,accountId:string,version:string,endDate?:string,receiptKey?:string){
  if(new Date(version).toISOString()!==version)return null
  const access=async()=>{
    if(!await currentAdsViewer(db,user)||!await currentAdsAdmin(db,user))return null
    return db.adAccount.findFirst({where:{id:accountId,updatedAt:new Date(version),platformCode:'amazon',
      marketplaceId:usMarketplaceId,isActive:true,deletedAt:null,marketplace:{isActive:true,code:'US',currency:'USD'}},
      select:{externalId:true}})
  }
  const account=await access()
  if(!account?.externalId)return null
  const profileId=account.externalId
  const state=await db.$transaction(tx=>readManualSnapshot(tx,user,accountId,profileId,version,endDate,receiptKey),
    {isolationLevel:'RepeatableRead',timeout:15000})
  return (await access())?.externalId===profileId?state:null
}

async function readManualSnapshot(db:Prisma.TransactionClient,user:string,accountId:string,profileId:string,
  version:string,endDate?:string,receiptKey?:string){
  const scope=pendingScope(user,accountId,profileId,version)
  const pending=await db.systemConfig.findUnique({where:{key:scope},select:{value:true,id:true,createdAt:true,updatedAt:true}})
  const now=new Date()
  const windows=[reportWindow(now),reportWindow(now,true)]
  const old=pending?parseCheckpoint(pending.value):null
  const checkpoint=old?windows.find(p=>p.startDate===old.startDate&&p.endDate===old.endDate):undefined
  const historical=pending&&old&&!checkpoint&&recoverablePeriod(old.startDate,old.endDate,windows[1].endDate)
    ?{startDate:old.startDate,endDate:old.endDate}:undefined
  if(old&&!checkpoint&&!historical)throw Error('请核对原期间')
  // 续查完成时断点已清除。按提交响应中的美西结束日回查，避免误查新一天。
  let period=endDate===undefined?historical??checkpoint??windows[0]:windows.find(p=>p.endDate===endDate)
  let submitted:string|undefined
  let submittedEmpty=false
  let receiptAction:'created'|'reused'|undefined
  if(receiptKey){
    if(endDate||!/^[a-f0-9]{64}$/.test(receiptKey))throw Error('续查凭证不符')
    if(!pending||resumeDigest(scope,pending)!==receiptKey){
      const receipt=await db.auditLog.findUnique({where:{id:resumeReceipt(scope,receiptKey)}})
      const details=receipt?.details as {accountId:string;startDate:string;endDate:string;reportVersion?:string;empty?:boolean;created?:boolean}|null
      if(receipt?.userId!==user||receipt.action!=='RESUME_REPORT'||receipt.entityType!=='AdsReportCheckpoint'||
        details?.accountId!==accountId||!recoverablePeriod(details.startDate,details.endDate,windows[1].endDate))
        throw Error('未找到原任务续查凭证')
      period={startDate:details.startDate,endDate:details.endDate}
      submittedEmpty=details.empty===true
      // 续查凭证必须明确指向本次版本或空报告，禁止回退到同期最近归档。
      if(submittedEmpty){
        if(details.created!==false||details.reportVersion!==undefined)throw Error('原任务版本不符')
      }else{
        if(typeof details.created!=='boolean'||details.empty!==undefined||
          typeof details.reportVersion!=='string'||!/^sp_[a-f0-9]{64}$/.test(details.reportVersion))
          throw Error('原任务版本不符')
        submitted=details.reportVersion
        receiptAction=details.created?'created':'reused'
      }
    }
  }
  if(!period)throw Error('归档期间已过期')
  const recent=await db.adReport.findFirst({where:{adAccountId:accountId,source:'API',reportType:'SEARCH_TERM',
    startDate:new Date(period.startDate),endDate:new Date(period.endDate)},
    orderBy:[{createdAt:'desc'},{id:'desc'}],select:{id:true}})
  const empty=await db.auditLog.findUnique({where:{id:'empty_'+windowDigest(scope,period)}})
  const verified=recent?await archiveStatus(db,{accountId,profileId,...period},recent.id)==='verified':false
  const exactVerified=submitted===undefined||!empty&&(submitted===recent?.id?verified:
    await archiveStatus(db,{accountId,profileId,...period},submitted)==='verified')
  const status=!exactVerified||submittedEmpty&&!empty?'unverified':recent&&empty?'conflict':recent?verified?'verified':'unverified':
    empty?validEmpty(empty,user,accountId,period)?'empty':'unverified':'missing'
  const busy=!!await db.systemConfig.findFirst({where:{key:manualKey(accountId,version),updatedAt:{gt:leaseCutoff()}},select:{id:true}})
  const wait=await db.systemConfig.findUnique({where:{key:delayFor(scope)}})
  const timing=wait?pollDelay(wait,!!pending):null
  const retrySeconds=timing?Math.max(0,Math.ceil((timing.retryAt-Date.now())/1000)):0
  // ERP 的首次记录时间与亚马逊的创建时间可能不同，尤其是重复请求续查。
  const task=pending&&old&&(period===checkpoint||period===historical)?{
    reportSuffix:old.id.slice(-6),
    recordedAt:pending.createdAt.toISOString(),
    lastWait:wait&&timing&&wait.updatedAt>=pending.createdAt?{at:wait.updatedAt.toISOString(),state:timing.state}:undefined
  }:undefined
  // The peer flag only describes the same local duplicate-prevention window.
  // It is not an Amazon queue state and conveys no permission to resume.
  const peer=!pending&&!endDate&&!receiptKey&&await peerPending(db,user,accountId,profileId,version,period)
  const accountScope=await accountPermission(db,accountId,version,'inspect')
  const capabilities=accountScope==='present'?ownerCapabilities(await ownerGrants(db,user,accountId)):undefined
  return {...period,status,task,peer,accountScope,capabilities,receiptAction:status==='verified'?receiptAction:undefined,receiptVersion:status==='verified'?submitted:undefined,pending:period===checkpoint||period===historical,continueKey:period===checkpoint&&pending?resumeDigest(scope,pending):undefined,resumeKey:period===historical&&pending?resumeDigest(scope,pending):undefined,retrySeconds,busy,reportVersion:status==='verified'?recent?.id:undefined} as const
}

// Metadata only. A missing or replaced checkpoint never falls back to report creation.
const inspectionDelay=new Map<string,number>()
export async function inspectManualReport(db:PrismaClient,user:string,accountId:string,version:string,key:string,request:typeof fetch=fetch){
  const checked=async()=>{
    const state=await manualArchiveState(db,user,accountId,version)
    if(!state?.task||state.busy||state.retrySeconds||!(state.continueKey===key||state.resumeKey===key))
      throw Error('无法核验原任务')
    return state
  }
  const state=await checked()
  const account=await db.adAccount.findFirstOrThrow({where:{id:accountId,updatedAt:new Date(version)},
    select:{clientId:true,clientSecret:true,refreshToken:true,externalId:true}})
  const externalId=account.externalId
  if(!externalId||!/^\d{1,24}$/.test(externalId))throw Error('绑定异常')
  const scope=pendingScope(user,accountId,externalId,version)
  const cursor=await db.systemConfig.findUniqueOrThrow({where:{key:scope}})
  if(resumeDigest(scope,cursor)!==key)throw Error('断点变更')
  const prior=parseCheckpoint(cursor.value)
  const read=(value:string|null)=>{
    if(!value||!/^[a-f0-9]{60,}$/.test(value))throw Error('配置异常')
    const plain=decrypt(value)
    if(!plain||plain===value)throw Error('配置异常')
    return plain
  }
  for(const [k,end] of inspectionDelay)if(end<=Date.now())inspectionDelay.delete(k)
  const wait=inspectionDelay.get(key)
  if(wait)return {retrySeconds:Math.max(1,Math.ceil((wait-Date.now())/1000))}
  inspectionDelay.set(key,Date.now()+60000)
  const {usSession}=await import('./live-read')
  const {base,headers}=await usSession({externalId,clientId:read(account.clientId),clientSecret:read(account.clientSecret),
    refreshToken:read(account.refreshToken)},request)
  await checked()
  const res=await request(base+'/reporting/reports/'+prior.id,{method:'GET',redirect:'error',cache:'no-store',
    headers:{...headers,'Amazon-Advertising-API-Scope':externalId},signal:AbortSignal.timeout(30000)})
  if(res.status===429){
    const hint=res.headers.get('retry-after')?.trim()??''
    const seconds=/^\d+$/.test(hint)?Number(hint):Math.ceil((Date.parse(hint)-Date.now())/1000)
    const retrySeconds=Number.isFinite(new Date(Date.now()+seconds*1000).getTime())?Math.max(60,seconds):60
    inspectionDelay.set(key,Date.now()+retrySeconds*1000)
    await checked()
    return {retrySeconds}
  }
  if(res.status===404){
    await checked()
    return {platformState:'NOT_FOUND',message:state.startDate+' 至 '+state.endDate+' · 亚马逊未找到原报告，可能已过期。本次保留续查记录，请先核对同期归档。'}
  }
  if(!res.ok)throw Error('平台核验失败')
  const info=await res.json()
  const cfg=info.configuration
  if(info.reportId!==prior.id||info.startDate!==state.startDate||info.endDate!==state.endDate||
    cfg?.reportTypeId!=='spSearchTerm'||cfg.timeUnit!=='SUMMARY'||cfg.adProduct!=='SPONSORED_PRODUCTS'||
    !['PENDING','PROCESSING','COMPLETED','FAILED'].includes(info.status))throw Error('平台任务不符')
  await checked()
  const labels={PENDING:'排队中',PROCESSING:'生成中',COMPLETED:'已生成，请续查并核验归档',FAILED:'生成失败，请复核原任务'}
  return {platformState:String(info.status),message:state.startDate+' 至 '+state.endDate+' · 亚马逊返回'+labels[info.status as keyof typeof labels]+'。本次仅查询状态，未下载或归档。'}
}
