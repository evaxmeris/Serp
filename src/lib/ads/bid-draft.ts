import type {Prisma} from '@prisma/client'
import {bindTransactionalAudit,previewSimulation,bindSimulationView} from './bid-audit'
import {usMarketplaceId,activeUsAccount} from './bid-market'

// Only explicitly tagged snapshots are eligible. Existing optimization reports
// keep their own schema and cannot be interpreted as bid rehearsal inputs.
export async function readSimulationDraft(tx:Prisma.TransactionClient,id:string,account?:string){
  const row=await tx.adRecommendation.findFirst({
    where:{id,...(account===undefined?{}:{adAccountId:account}),version:'bid-simulation-v1',report:{is:{reportType:'TARGETING',analyzeStatus:'ANALYZED'}}},
    select:{adAccountId:true,result:true,report:{select:{id:true,adAccountId:true,updatedAt:true}}}
  })
  if(!row || !row.result || typeof row.result!=='object' || Array.isArray(row.result)) return null
  const {author,inputs,digest}=row.result
  if(typeof author!=='string'||!author.trim()||!Array.isArray(inputs)||inputs.length!==6 ||
     typeof digest!=='string') return null
  const draft={id,author,inputs:inputs as unknown as Parameters<typeof previewSimulation>[0]['inputs']}
  try{
    const [target,,,evidence]=draft.inputs
    if(row.report.adAccountId!==row.adAccountId || evidence.reportId!==row.report.id ||
       evidence.reportUpdatedAt!==row.report.updatedAt.toISOString()) return null
    if(target.adAccountId!==row.adAccountId || target.marketplaceId!==usMarketplaceId ||
       target.currency!=='USD' || previewSimulation(draft).digest!==digest) return null
    return buildSimulationSnapshot(draft)?draft:null
  }catch{return null}
}

// Build from server-resolved evidence. This is a pure snapshot, never an
// instruction to add a row to the live recommendation or execution queue.
export function buildSimulationSnapshot(draft:Parameters<typeof previewSimulation>[0]){
  const [target,created,,evidence]=draft.inputs
  if(!draft.id.trim() || !draft.author.trim() || !evidence.reportId?.trim() ||
     target.marketplaceId!==usMarketplaceId || target.currency!=='USD' ||
     !Number.isSafeInteger(created) || !evidence.reportUpdatedAt ||
     !Number.isFinite(Date.parse(evidence.reportUpdatedAt)) ||
     new Date(evidence.reportUpdatedAt).toISOString()!==evidence.reportUpdatedAt ||
     Date.parse(evidence.reportUpdatedAt)>created) return null
  const preview=previewSimulation(draft)
  if(preview.reasons.includes('REPORT_SCOPE')) return null
  return {id:draft.id,adAccountId:target.adAccountId,adReportId:evidence.reportId,
    version:'bid-simulation-v1' as const,
    result:JSON.parse(JSON.stringify({author:draft.author,inputs:draft.inputs,
      digest:preview.digest})) as Prisma.InputJsonObject}
}


// Only simulation reads and reviews. Both permissions must belong to one live role.
async function roleAllows(tx:Prisma.TransactionClient,userId:string,code:'ads:view'|'ads:admin',account:string){
  if(!account.trim() || account!==account.trim()) return false
  const codes=[code,`ads:account:${account}`]
  return !!await tx.userRole.findFirst({where:{userId,role:{isActive:true,
    AND:codes.map(value=>({permissions:{some:{permission:{code:value,isActive:true}}}}))}},
    select:{id:true}})
}

export async function activeAdsUser(tx:Prisma.TransactionClient,id:string){
  return !!id.trim() && !!await tx.user.findFirst({
    where:{id,isApproved:true,isActive:true,disabledAt:null},select:{id:true}
  })
}

// Check account membership before loading evidence and once more before display.
export function bindAccountPreview(tx:Prisma.TransactionClient,deps:{
  currentUser:()=>Promise<{id:string}|null>
  hasPermission:(user:string,code:'ads:view')=>Promise<boolean>
  grant:(user:string,account:string)=>Promise<boolean>
  clock:()=>number
}){
  return async (account:string,id:string)=>{
    const actor=(await deps.currentUser())?.id
    if(!actor?.trim() || !id.trim() || !await deps.hasPermission(actor,'ads:view')) return null
    const allowed=async(user:string,key:string)=>user===actor && key===account && await activeAdsUser(tx,user) &&
      await roleAllows(tx,user,'ads:view',key) && activeUsAccount(tx,key,await deps.grant(user,key))
    if(!await allowed(actor,account)) return null
    const result=await bindSimulationView({...deps,accountAllowed:allowed,
      loadDraft:key=>readSimulationDraft(tx,key,account)})(id)
    if(!result) return null
    const latest=await readSimulationDraft(tx,id,account)
    if(!latest || previewSimulation(latest).digest!==result.digest ||
       !await allowed(actor,account) || (await deps.currentUser())?.id!==actor ||
       !await deps.hasPermission(actor,'ads:view')) return null
    const now=deps.clock()
    return Number.isSafeInteger(now) && now>=latest.inputs[1] && now<result.expiresAt ? result:null
  }
}

type AuditParameters = Parameters<typeof bindTransactionalAudit<Prisma.TransactionClient>>

export function bindAccountAudit(client:AuditParameters[0],deps:AuditParameters[1]){
  return bindTransactionalAudit<Prisma.TransactionClient>(client,{
    ...deps,
    account:async(tx,user,id)=>await roleAllows(tx,user,'ads:admin',id) && activeUsAccount(tx,id,await deps.account(tx,user,id)),
    permission:async(tx,user,code)=>await activeAdsUser(tx,user) &&
      await deps.permission(tx,user,code)
  })
}
