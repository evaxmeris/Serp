import type {PrismaClient,Prisma} from '@prisma/client'
import {createHash} from 'node:crypto'
import {z} from 'zod'
import {activeUsAccount,currentAdsAdmin,currentAdsViewer} from './bid-market'

const proposal=z.object({accountId:z.string().min(1),approver:z.string().min(1),
  startsAt:z.string().datetime(),expiresAt:z.string().datetime()}).strict()
const grant=proposal.extend({executor:z.string().min(1),action:z.literal('IMPORT_US_SP_SEARCH_TERMS'),
  accountVersion:z.string().datetime(),enabled:z.boolean(),state:z.enum(['pending','approved','rejected','revoked'])})
export const approvedGrant=grant.extend({enabled:z.literal(true),state:z.literal('approved')})
type RecordVersion={id:string;key:string;value:string;updatedAt:Date}
export function grantDigest(row:RecordVersion){
  return createHash('sha256').update(JSON.stringify([row.key,row.id+'/'+row.updatedAt.toISOString(),row.value])).digest('hex')
}
const keyOf=(id:string)=>'ads.sp.grant.'+z.string().regex(/^[a-z0-9-]{1,64}$/i).parse(id)
async function authorized(tx:Prisma.TransactionClient,user:string){
  if(!await currentAdsViewer(tx,user)||!await currentAdsAdmin(tx,user))throw Error('缺少广告委托权限')
}
async function audit(tx:Prisma.TransactionClient,row:RecordVersion,userId:string,action:string){
  const digest=grantDigest(row)
  await tx.auditLog.create({data:{entityType:'AdsReportGrant',entityId:row.id,userId,action,
    details:{digest,grant:grant.parse(JSON.parse(row.value))}}})
  return digest
}

// 执行人来自认证会话。相同请求编号不可覆盖已审核或撤回的委托。
export function requestReportGrant(db:PrismaClient,executor:string,id:string,input:unknown){
  const data=proposal.parse(input)
  if(data.approver===executor)throw Error('不能自批')
  if(Date.parse(data.expiresAt)<=Math.max(Date.now(),Date.parse(data.startsAt)))throw Error('有效期错误')
  return db.$transaction(async tx=>{
    await authorized(tx,executor)
    await authorized(tx,data.approver)
    if(!await activeUsAccount(tx,data.accountId,true))throw Error('无效美站账户')
    const account=await tx.adAccount.findUniqueOrThrow({where:{id:data.accountId},select:{updatedAt:true,externalId:true}})
    if(!account.externalId||!/^\d{1,24}$/.test(account.externalId))throw Error('未绑定美站授权')
    const value=JSON.stringify({...data,executor,accountVersion:account.updatedAt.toISOString(),
      action:'IMPORT_US_SP_SEARCH_TERMS',state:'pending',enabled:false})
    const row=await tx.systemConfig.create({data:{key:keyOf(id),value}})
    return audit(tx,row,executor,'REQUEST')
  })
}

// 审核操作必须绑定本人看过的版本。撤销后须重新申请。
export function decideReportGrant(db:PrismaClient,actor:string,id:string,expected:string,action:'APPROVE'|'REJECT'|'REVOKE'){
  return db.$transaction(async tx=>{
    await authorized(tx,actor)
    const row=await tx.systemConfig.findUniqueOrThrow({where:{key:keyOf(id)}})
    const data=grant.parse(JSON.parse(row.value))
    if(grantDigest(row)!==expected||data.approver===data.executor)throw Error('委托版本不匹配')
    const revoke=action==='REVOKE'
    if(revoke?actor!==data.executor&&actor!==data.approver:actor!==data.approver)throw Error('非指定审核人')
    if(data.state!=='pending'&&!(revoke&&data.state==='approved'))throw Error('委托已经处理')
    if(!revoke&&!await tx.auditLog.findFirst({where:{entityType:'AdsReportGrant',entityId:row.id,
      action:'REQUEST',userId:data.executor,details:{path:['digest'],equals:expected}}}))throw Error('缺少申请记录')
    if(action==='APPROVE'){
      await authorized(tx,data.executor)
      if(Date.parse(data.expiresAt)<=Date.now()||!await activeUsAccount(tx,data.accountId,true)||
        !await tx.adAccount.findFirst({where:{id:data.accountId,updatedAt:new Date(data.accountVersion)}}))
        throw Error('委托或账户已失效')
    }
    const state=revoke?'revoked':action==='APPROVE'?'approved':'rejected'
    const value=JSON.stringify({...data,state,enabled:state==='approved'})
    const updated=await tx.systemConfig.update({where:{id:row.id,value:row.value,updatedAt:row.updatedAt},data:{value}})
    return audit(tx,updated,actor,action)
  })
}

// 仅向双方返回有相应审计依据的版本。审核界面用返回的摘要提交操作。
export async function reviewReportGrant(db:PrismaClient,actor:string,id:string){
  return db.$transaction(async tx=>{
    await authorized(tx,actor)
    const row=await tx.systemConfig.findUnique({where:{key:keyOf(id)}})
    if(!row)return null
    const parsed=grant.safeParse(JSON.parse(row.value))
    if(!parsed.success)return null
    const data=parsed.data
    if(actor!==data.executor&&actor!==data.approver)return null
    const digest=grantDigest(row)
    const action={pending:'REQUEST',approved:'APPROVE',rejected:'REJECT',revoked:'REVOKE'}[data.state]
    const audit=await tx.auditLog.findFirst({where:{entityType:'AdsReportGrant',entityId:row.id,
      action,details:{path:['digest'],equals:digest}},select:{userId:true,createdAt:true}})
    if(!audit?.userId)return null
    const participants=data.state==='revoked'?[data.executor,data.approver]:
      [data.state==='pending'?data.executor:data.approver]
    if(!participants.includes(audit.userId))return null
    const current=await tx.adAccount.findFirst({where:{id:data.accountId,updatedAt:new Date(data.accountVersion)},
      select:{name:true}})
    await authorized(tx,actor)
    return {...data,digest,accountName:current?.name??null,changedAt:audit.createdAt}
  })
}

// 从本人参与的申请留痕定位委托，逐项核对当前版本及审批证据。
export async function reportGrantInbox(db:PrismaClient,actor:string,accountId:string){
  await authorized(db,actor)
  if(!await activeUsAccount(db,accountId,true))return null
  const users=await db.user.findMany({where:{isActive:true,isApproved:true,disabledAt:null,
    AND:['ads:view','ads:admin'].map(code=>({userRoles:{some:{role:{isActive:true,
      OR:[{name:'super-admin'},{permissions:{some:{permission:{code,isActive:true}}}}]}}}}))},
    select:{id:true,name:true},orderBy:[{name:'asc'},{id:'asc'}]})
  const people=users.map(u=>({id:u.id,name:(u.name||'管理员')+' · '+u.id.slice(-6)}))
  const name=(id:string)=>people.find(p=>p.id===id)?.name??'已停用或权限已变更'
  const logs=await db.auditLog.findMany({where:{entityType:'AdsReportGrant',action:'REQUEST',
    details:{path:['grant','accountId'],equals:accountId},
    OR:[{userId:actor},{details:{path:['grant','approver'],equals:actor}}]},
    orderBy:[{createdAt:'desc'},{id:'desc'}],select:{entityId:true}})
  // 近期记录之外的有效委托仍需允许撤销，并参与时段重叠提示。
  const candidates=new Map<string,string>()
  for(let i=0;i<logs.length;i+=200){
    const rows=await db.systemConfig.findMany({where:{id:{in:logs.slice(i,i+200).map(l=>l.entityId)},
      key:{startsWith:'ads.sp.grant.'}},select:{id:true,key:true,value:true}})
    for(const row of rows){
      if(i>0||!logs.slice(0,20).some(l=>l.entityId===row.id)){
        const old=grant.safeParse(JSON.parse(row.value))
        if(!old.success||!['pending','approved'].includes(old.data.state)||Date.parse(old.data.expiresAt)<=Date.now())continue
      }
      candidates.set(row.id,row.key.slice('ads.sp.grant.'.length))
    }
  }
  const grants=[]
  for(const log of logs){
    const id=candidates.get(log.entityId)
    if(!id||!z.string().uuid().safeParse(id).success)continue
    const item=await reviewReportGrant(db,actor,id)
    if(!item||item.accountId!==accountId)continue
    const {digest,state,executor,approver,startsAt,expiresAt}=item
    grants.push({id,digest,state,executor:name(executor),approver:name(approver),startsAt,expiresAt,canReview:actor===approver})
  }
  await authorized(db,actor)
  if(!await activeUsAccount(db,accountId,true))return null
  const scope=createHash('sha256').update(JSON.stringify(['grant-inbox',actor,accountId])).digest('hex')
  return {scope,people:people.filter(p=>p.id!==actor),grants}
}
