import {randomUUID} from 'node:crypto'
import type {PrismaClient,Prisma} from '@prisma/client'
import {approvedGrant,grantDigest} from './report-grant'
import {currentAdsAdmin,currentAdsViewer} from './bid-market'
import {importSearchReport,type Recovery} from './report-import'

// 只消费事先审批的独立委托，不从订单同步配置或登录会话推断执行人。
export async function runScheduledReport(db:PrismaClient,grantId:string,request:typeof fetch=fetch,recovery?:Recovery,expectedDigest?:string){
  return withApprovedSchedule(db,grantId,expectedDigest,({executor,accountId,scope,worker,check})=>
    importSearchReport(db,executor,accountId,request,{scope,worker,check},recovery))
}

type ScheduledContext={executor:string;accountId:string;accountVersion:string;scope:string;worker:string;
  check:(tx:Prisma.TransactionClient)=>Promise<boolean>}
export async function withApprovedSchedule<T>(db:PrismaClient,grantId:string,expectedDigest:string|undefined,
  execute:(context:ScheduledContext)=>Promise<T>){
  if(!/^[a-z0-9-]{1,64}$/i.test(grantId))throw Error('无效委托编号')
  const key='ads.sp.grant.'+grantId
  const row=await db.systemConfig.findUnique({where:{key}})
  if(!row)throw Error('未配置报表委托')
  const grant=approvedGrant.parse(JSON.parse(row.value))
  const {executor,approver,accountId,accountVersion}=grant
  if(executor===approver)throw Error('报表执行人不能自批')
  // 同名委托替换后不能继承之前的断点、下载结果或执行权限。
  const scope=row.id+'/'+row.updatedAt.toISOString()
  // 配置中的审批人姓名或编号不足以证明本人批准，必须匹配该版本的审批留痕。
  const digest=grantDigest(row)
  if(expectedDigest!==undefined&&digest!==expectedDigest)throw Error('委托版本已变化')
  const check=async(tx:Prisma.TransactionClient)=>{
    if(!await currentAdsViewer(tx,approver)||!await currentAdsAdmin(tx,approver))return false
    if(!await tx.adAccount.findFirst({where:{id:accountId,updatedAt:new Date(accountVersion)},select:{id:true}}))return false
    const approval=await tx.auditLog.findFirst({where:{userId:approver,entityType:'AdsReportGrant',
      entityId:row.id,action:'APPROVE',details:{path:['digest'],equals:digest}},select:{id:true}})
    if(!approval)return false
    const active=await tx.systemConfig.findFirst({where:{id:row.id,key,value:row.value,updatedAt:row.updatedAt},select:{id:true}})
    const now=Date.now()
    return !!active&&Date.parse(grant.startsAt)<=now&&now<Date.parse(grant.expiresAt)
  }
  // 跨进程只认领一次，外部请求不占数据库事务。旧任务不能交付到已被接管的轮次。
  if(!await check(db)||!await currentAdsViewer(db,executor)||!await currentAdsAdmin(db,executor))
    throw Error('缺少报表归档权限')
  const leaseKey='ads.sp.lease.'+digest
  const token=randomUUID()
  const ttl=5*60_000
  const claimed=await db.$transaction(async tx=>{
    const existing=await tx.systemConfig.findUnique({where:{key:leaseKey}})
    if(existing){
      if(+existing.updatedAt>Date.now()-ttl)return false
      return (await tx.systemConfig.updateMany({where:{id:existing.id,updatedAt:existing.updatedAt,value:existing.value},
        data:{value:token}})).count===1
    }
    return (await tx.systemConfig.createMany({data:[{key:leaseKey,value:token}],skipDuplicates:true})).count===1
  })
  if(!claimed)throw Error('本轮报表已被认领')
  const lease={key:leaseKey,value:token}
  const guarded=async(tx:Prisma.TransactionClient)=>{
    // 归档、轮询或断点写入前固定委托与广告账户，防止最后一次核验和提交之间被撤销或换绑。
    // 平台请求前的检查使用普通连接，不跨网络持锁。
    if(tx!==db){
      const scopeRows=await tx.$queryRaw<Array<{id:string}>>`SELECT g.id FROM system_configs g
        JOIN ad_accounts a ON a.id=${accountId}
        WHERE g.id=${row.id} AND g.key=${key} AND g.value=${row.value}
        AND g."updatedAt"=${row.updatedAt} AND a."updatedAt"=${new Date(accountVersion)}
        FOR SHARE OF g,a`
      if(scopeRows.length!==1)return false
    }
    if(!await check(tx))return false
    const cutoff=new Date(Date.now()-ttl)
    if(tx===db)return !!await tx.systemConfig.findFirst({
      where:{...lease,updatedAt:{gt:cutoff}},select:{id:true}})
    // 写事务持锁到提交，避免校验通过后被另一进程接管。
    const locked=await tx.$queryRaw<Array<{id:string}>>`SELECT id FROM system_configs
      WHERE key=${leaseKey} AND value=${token} AND "updatedAt" > ${cutoff} FOR UPDATE`
    return locked.length===1
  }
  try{
    return await execute({executor,accountId,accountVersion,scope,worker:token,check:guarded})
  }finally{
    await db.systemConfig.deleteMany({where:lease})
  }
}
