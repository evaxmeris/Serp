import type {PrismaClient,Prisma} from '@prisma/client'
import {decrypt} from '@/lib/crypto-utils'
import {withApprovedSchedule} from './report-schedule'
import {currentAdsAdmin,currentAdsViewer,usMarketplaceId} from './bid-market'
import {dailyReport} from './day-report'
import {daySnapshot,dayScope} from './report-v1'
import {archiveDay} from './day-archive'
import {pacificDay} from './live-report'

function read(value:string|null){
  if(!value||!/^[a-f0-9]{60,}$/.test(value))throw Error('加密配置不完整')
  const plain=decrypt(value)
  if(!plain||plain===value)throw Error('配置读取失败')
  return plain
}

// Internal scheduler only. No caller-provided dates, profiles, report IDs or rows.
export function runScheduledDay(db:PrismaClient,grantId:string,digest:string,window:'today'|'yesterday',expectedDay?:string){
  if(!/^[a-f0-9]{64}$/.test(digest)||!['today','yesterday'].includes(window))throw Error('委托版本或期间无效')
  return withApprovedSchedule(db,grantId,digest,async({executor,accountId,accountVersion,check})=>{
    const allowed=async(tx:Prisma.TransactionClient)=>await check(tx)&&await currentAdsViewer(tx,executor)&&await currentAdsAdmin(tx,executor)
    const row=await db.adAccount.findFirst({where:{id:accountId,updatedAt:new Date(accountVersion),platformCode:'amazon',
      marketplaceId:usMarketplaceId,deletedAt:null,isActive:true,platformAccountId:{not:null},
      marketplace:{is:{code:'US',currency:'USD',isActive:true}}},
      select:{externalId:true,clientId:true,clientSecret:true,refreshToken:true}})
    if(!row?.externalId||!/^\d{1,24}$/.test(row.externalId))throw Error('缺少有效美站绑定')
    const profile=row.externalId
    const credentials={externalId:profile,clientId:read(row.clientId),clientSecret:read(row.clientSecret),refreshToken:read(row.refreshToken)}
    const day=pacificDay(new Date(),window==='yesterday').startDate
    if(expectedDay!==undefined&&day!==expectedDay)throw Error("原任务期间变化")
    const scope=dayScope(accountId,accountVersion,credentials.clientId,profile,day)
    if(!await allowed(db))throw Error('账户或授权已变更')
    let empty=false
    let saved:{id:string;created:boolean}|undefined
    const result=await dailyReport(credentials,day,accountId,accountVersion,async material=>{
      if(material.day!==day||daySnapshot(scope,material.rows).digest!==material.digest)throw Error('单日明细版本不符')
      if(!material.rows.length){
        empty=true
        saved=await db.$transaction(async tx=>{
          if(!await allowed(tx))throw Error('账户或授权已变更')
          const id='spd_'+material.digest
          const key='empty_'+digest+'_'+material.digest
          const data={id:key,userId:executor,action:'EMPTY_DAY',entityType:'AdAccount',entityId:accountId}
          const created=await tx.auditLog.createMany({data:[{...data,details:{digest,day,scope}}],skipDuplicates:true})
          if(!await tx.auditLog.findFirst({where:{...data,details:{equals:{digest,day,scope}}},select:{id:true}})||!await allowed(tx))
            throw Error('空报告核验失败')
          return {id,created:created.count===1}
        })
        return
      }
      saved=await db.$transaction(async tx=>{
        const record=await archiveDay(tx,{account:accountId,version:accountVersion,client:credentials.clientId,
          profile,day,actor:executor,report:material.report},material.rows,allowed)
        if(record.created)await tx.auditLog.create({data:{userId:executor,action:'SCHEDULE_DAY',entityType:'AdReport',
          entityId:record.id,details:{digest,day,window}}})
        return record
      })
    },digest)
    if(!await allowed(db))throw Error('账户或授权已变更')
    if(result.status==='pending')return {status:result.status,state:result.state,retrySeconds:result.retrySeconds}
    if(!saved||saved.id!=='spd_'+result.dayDigest)throw Error('单日归档复核失败')
    return {status:'ready' as const,empty,reused:!saved.created}
  })
}
