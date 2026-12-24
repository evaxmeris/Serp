import {createHash} from 'node:crypto'
import {assessBidCandidate} from './bid-advice'

type Candidate=Parameters<typeof assessBidCandidate>
type Draft={id:string,author:string,inputs:Candidate}
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value,(_key,item)=>
  item && typeof item==='object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]]))
    : item)).digest('hex')

// Server-side only. Includes the original scope, evidence and policy in the digest.
export function previewSimulation(draft:Draft){
  const result=assessBidCandidate(...draft.inputs)
  return {...result,digest:hash(draft)}
}

// Caller supplies authenticated reviewer and reloads draft from trusted storage.
// Event is for rehearsal only. No platform payload, queue or approval token.
export function simulationReview(draft:Draft, reviewer:string, digest:string,
  decision:'WOULD_ACCEPT'|'WOULD_REJECT', at:number){
  const preview=previewSimulation(draft)
  const [target,created]=draft.inputs
  if(!draft.id.trim() || !draft.author.trim() || !reviewer.trim() ||
     reviewer.trim()===draft.author.trim() || preview.digest!==digest ||
     preview.reasons.includes('REPORT_SCOPE') ||
     !Number.isSafeInteger(created) || !Number.isSafeInteger(target.startMs) ||
     !Number.isSafeInteger(target.endMs) || created<target.startMs ||
     !Number.isSafeInteger(at) || at<created || at>=target.endMs ||
     !['WOULD_ACCEPT','WOULD_REJECT'].includes(decision) ||
     (decision==='WOULD_ACCEPT' && preview.status!=='SIMULATION_ONLY')) return null
  return Object.freeze({key:hash([target.adAccountId,draft.id,digest]),digest,
    reviewer,decision,at,mode:'SIMULATION_ONLY',executable:false})
}

type Review = NonNullable<ReturnType<typeof simulationReview>>
interface AuditStore {
  createMany(args:{data:{id:string,action:string,entityType:string,entityId:string,
    userId:string,details:{digest:string,at:number,executable:false}},skipDuplicates:true}):Promise<{count:number}>
  findUnique(args:{where:{id:string}}):Promise<{action:string,userId:string|null,
    entityType:string,entityId:string,details:unknown}|null>
}

// Inject the existing Prisma auditLog delegate after server-side account checks.
// A single deterministic ID per draft revision protects against racing decisions.
export async function recordSimulation(store:AuditStore, draft:Draft, reviewer:string,
  digest:string, decision:Review['decision'], at:number){
  const event=simulationReview(draft,reviewer,digest,decision,at)
  if(!event) return 'INVALID'
  const id='ads_sim_'+event.key
  const data={id,action:'ADS_SIM_'+event.decision,entityType:'AdBidSimulation',
    entityId:draft.id,userId:reviewer,details:{digest,at,executable:false as const}}
  const {count}=await store.createMany({data,skipDuplicates:true})
  if(count===1) return 'RECORDED'
  const prior=await store.findUnique({where:{id}})
  if(!prior) throw Error('Simulation audit unavailable')
  const details=prior.details as Record<string,unknown>|null
  return prior.action===data.action && prior.entityType===data.entityType &&
    prior.entityId===draft.id && prior.userId===reviewer && details?.digest===digest &&
    details.executable===false?'DUPLICATE':'CONFLICT'
}

// Bind per request. The UI supplies only a draft reference and review choice.
export function bindSimulationReview(deps:{
  currentUser:()=>Promise<{id:string}|null>
  hasPermission:(user:string,code:'ads:admin')=>Promise<boolean>
  accountAllowed:(user:string,account:string)=>Promise<boolean>
  loadDraft:(id:string)=>Promise<Draft|null>
  store:AuditStore
  clock:()=>number
}){
  return async (id:string,digest:string,decision:Review['decision'])=>{
    const actor=(await deps.currentUser())?.id
    if(!actor?.trim() || !await deps.hasPermission(actor,'ads:admin')) return 'DENIED'
    const draft=await deps.loadDraft(id)
    if(!draft || draft.id!==id || !await deps.accountAllowed(actor,draft.inputs[0].adAccountId) ||
       (await deps.currentUser())?.id!==actor || !await deps.hasPermission(actor,'ads:admin'))
      return 'DENIED'
    // The draft may have been replaced while the permissions were checked.
    const latest=await deps.loadDraft(id)
    if(!latest || latest.id!==id || hash(latest)!==digest ||
       !await deps.accountAllowed(actor,latest.inputs[0].adAccountId) ||
       (await deps.currentUser())?.id!==actor || !await deps.hasPermission(actor,'ads:admin')) return 'DENIED'
    return recordSimulation(deps.store,latest,actor,digest,decision,deps.clock())
  }
}

// Read-only view. Never serialize raw reports, account credentials or budget rows.
export function bindSimulationView(deps:{
  currentUser:()=>Promise<{id:string}|null>
  hasPermission:(user:string,code:'ads:view')=>Promise<boolean>
  accountAllowed:(user:string,account:string)=>Promise<boolean>
  loadDraft:(id:string)=>Promise<Draft|null>
  clock:()=>number
}){
  return async (id:string)=>{
    const actor=(await deps.currentUser())?.id
    if(!actor?.trim() || !await deps.hasPermission(actor,'ads:view')) return null
    const draft=await deps.loadDraft(id)
    if(!draft || draft.id!==id) return null
    const [target,created,,report]=draft.inputs
    if(!await deps.accountAllowed(actor,target.adAccountId) ||
       (await deps.currentUser())?.id!==actor || !await deps.hasPermission(actor,'ads:view')) return null
    const now=deps.clock()
    if(!Number.isSafeInteger(target.startMs) || created<target.startMs ||
       !Number.isSafeInteger(now) || !Number.isSafeInteger(created) || created>now ||
       !Number.isSafeInteger(target.endMs) || now>=target.endMs) return null
    const periods=report.review?.periods
    const last=periods?.[periods.length-1]
    const preview=previewSimulation(draft)
    if(preview.reasons.includes('REPORT_SCOPE')) return null
    return {...preview,id,mode:'SIMULATION_ONLY' as const,expiresAt:target.endMs,
      baselineMicros:last?.kind==='stable' && !preview.reasons.includes('BID_CHANGED_AFTER_REPORT')
        ?last.bidMicros:null}
  }
}

type ReviewDependencies=Parameters<typeof bindSimulationReview>[0]

// Bind reads and audit writes to the same Prisma interactive transaction.
// Do not retry a serialization conflict with a stale operator decision.
export function transactionalSimulationReview<T>(
  client:{$transaction<R>(work:(tx:T)=>Promise<R>,options:{isolationLevel:'Serializable'}):Promise<R>},
  bind:(tx:T)=>ReviewDependencies
){
  return async (...args:Parameters<ReturnType<typeof bindSimulationReview>>)=>{
    try {
      return await client.$transaction(tx=>bindSimulationReview(bind(tx))(...args),
        {isolationLevel:'Serializable'})
    } catch(error){
      if((error as {code?:string}|null)?.code==='P2034') return 'CONFLICT'
      throw error
    }
  }
}

// The transaction supplies the audit delegate. All authorization and draft
// lookups receive the same transaction instead of using a global client.
export function bindTransactionalAudit<T extends {auditLog:AuditStore}>(
  client:Parameters<typeof transactionalSimulationReview<T>>[0],
  deps:{
    currentUser:ReviewDependencies['currentUser']
    clock:ReviewDependencies['clock']
    permission:(tx:T,user:string,code:'ads:admin')=>Promise<boolean>
    account:(tx:T,user:string,account:string)=>Promise<boolean>
    draft:(tx:T,id:string)=>Promise<Draft|null>
  }
){
  return transactionalSimulationReview<T>(client,tx=>({
    currentUser:deps.currentUser,clock:deps.clock,store:tx.auditLog,
    hasPermission:(user,code)=>deps.permission(tx,user,code),
    accountAllowed:(user,account)=>deps.account(tx,user,account),
    loadDraft:id=>deps.draft(tx,id)
  }))
}
