import type {Prisma} from '@prisma/client'

export const usMarketplaceId='ATVPDKIKX0DER'
export const isUsMarket=(id:string)=>id===usMarketplaceId || id==='US'

// The platform/market check supplements the user's account grant.
export async function activeUsAccount(tx:Prisma.TransactionClient,id:string,grant:boolean){
  if(grant!==true || !id.trim()) return false
  const row=await tx.adAccount.findFirst({
    where:{id,platformCode:'amazon',isActive:true,deletedAt:null,marketplaceId:usMarketplaceId,
      marketplace:{is:{code:'US',currency:'USD',isActive:true}}},
    select:{id:true}
  })
  return row?.id===id
}

// Recheck the live assignment even when the general permission cache is warm.
export async function currentAdsEditor(tx:Prisma.TransactionClient,userId:string){
  if(!userId.trim()) return false
  return !!await tx.userRole.findFirst({
    where:{userId,user:{isActive:true,isApproved:true,disabledAt:null},
      role:{isActive:true,permissions:{some:{permission:{code:'ads:edit',isActive:true}}}}},
    select:{id:true}
  })
}

export const currentAdsViewer=(tx:Prisma.TransactionClient,userId:string)=>liveRole(tx,userId,'ads:view')
export const currentAdsAdmin=(tx:Prisma.TransactionClient,userId:string)=>liveRole(tx,userId,'ads:admin')

async function liveRole(tx:Prisma.TransactionClient,userId:string,code:'ads:view'|'ads:admin'){
  if(!userId.trim()) return false
  return !!await tx.userRole.findFirst({
    where:{userId,user:{isActive:true,isApproved:true,disabledAt:null},
      role:{isActive:true,OR:[{name:'super-admin'},
        {permissions:{some:{permission:{code,isActive:true}}}}]}},
    select:{id:true}
  })
}
