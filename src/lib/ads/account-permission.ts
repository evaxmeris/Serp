import {scopedCapabilities} from './role-capabilities'
import type {Prisma} from '@prisma/client'
import {activeUsAccount} from './bid-market'

// Provision only the catalogue entry. User and role assignments are separate decisions.
// Invoke in a serializable transaction after owner verification and explicit authorization.
export async function accountPermission(tx:Prisma.TransactionClient,id:string,version:string,mode:'inspect'|'register'='inspect'){
  if(!await activeUsAccount(tx,id,true))return 'blocked'
  const row=await tx.adAccount.findUnique({where:{id},select:{updatedAt:true,platformAccountId:true}})
  if(!row?.platformAccountId||row.updatedAt.toISOString()!==version)return 'blocked'
  const code='ads:account:'+id
  const existing=await tx.permission.findMany({where:{OR:[{name:code},{code}]},select:{isActive:true,code:true,name:true}})
  if(existing.length)return existing.length===1&&existing[0].isActive&&existing[0].code===code?'present':'conflict'
  if(mode!=='register')return 'missing'
  await tx.permission.create({data:{name:code,code,module:'ads',displayName:'美国站广告账户 · '+id.slice(-8),
    description:'仅限定账户范围。订单、库存、利润和复核仍需同角色相应权限。'}})
  return 'created'
}

// 诊断与数据读取共用角色范围。授权记录仅供服务端复核，响应只返回布尔值。
export async function ownerGrants(db:Prisma.TransactionClient,userId:string,account:string){
    const required=['ads:view','ads:account:'+account]
    const grants=await db.userRole.findMany({where:{userId,
      user:{isActive:true,isApproved:true,disabledAt:null},role:{isActive:true}},
      orderBy:{id:'asc'},select:{id:true,role:{select:{permissions:{
        where:{permission:{isActive:true,code:{in:[...required,'order:list','inventory:list','finance:report']}}},
        orderBy:{id:'asc'},select:{id:true,permission:{select:{code:true}}}
      }}}}})
    return grants.filter(({role})=>required.every(code=>role.permissions.some(p=>p.permission.code===code)))
}

export function ownerCapabilities(grants:Awaited<ReturnType<typeof ownerGrants>>){
  return scopedCapabilities(grants.map(({role})=>new Set(role.permissions.map(p=>p.permission.code))))
}
