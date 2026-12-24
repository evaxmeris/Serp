import type {PrismaClient} from '@prisma/client'

export function replaceRolePermissions(db:PrismaClient,roleId:string,ids:string[],expected?:string[]){
  return db.$transaction(async tx=>{
    const role=await tx.role.findUnique({where:{id:roleId},select:{id:true}})
    if(!role)return {status:'missing'} as const
    const existing=await tx.rolePermission.findMany({where:{roleId},select:{permissionId:true}})
    const current=new Set(existing.map(row=>row.permissionId))
    if(expected&&(expected.length!==current.size||new Set(expected).size!==current.size||expected.some(id=>!current.has(id))))
      return {status:'changed'} as const
    const requested=new Set(ids)
    const items=await tx.permission.findMany({where:{id:{in:ids}}})
    if(!ids.length||items.length!==ids.length||items.some(p=>!p.isActive&&!current.has(p.id)))
      return {status:'invalid'} as const
    const removed=[...current].filter(id=>!requested.has(id))
    const added=ids.filter(id=>!current.has(id))
    if(removed.length)await tx.rolePermission.deleteMany({where:{roleId,permissionId:{in:removed}}})
    if(added.length)await tx.rolePermission.createMany({data:added.map(permissionId=>({roleId,permissionId}))})
    return {status:'ok',items} as const
  },{isolationLevel:'Serializable'})
}
