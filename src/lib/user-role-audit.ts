import type {Prisma} from '@prisma/client'

export function roleSnapshot(tx:Prisma.TransactionClient,userId:string){
  return tx.userRole.findMany({where:{userId},select:{roleId:true,isPrimary:true},orderBy:{roleId:'asc'}})
}

export async function auditRoleChange(tx:Prisma.TransactionClient,actor:string,target:string,
  before:Awaited<ReturnType<typeof roleSnapshot>>){
  const after=await roleSnapshot(tx,target)
  if(JSON.stringify(before)===JSON.stringify(after))return
  await tx.auditLog.create({data:{userId:actor,entityId:target,entityType:'User',
    action:'USER_ROLES_CHANGED',details:{before,after}}})
}
