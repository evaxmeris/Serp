import type {Prisma} from '@prisma/client'
import {createHash} from 'node:crypto'
import {canReadDay,readDay} from './day-archive'
import {dayChanges} from './term-insights'
import {changeTask} from './term-review'

type Tx=Prisma.TransactionClient
type Scope={account:string;version:string;day:string;base:string;digest:string}
type Review={id:string;revision:number}
type Outcome='观察'|'已核对'|'需复查'
export type DayCommand=Scope&({action:'list'}|{action:'add';terms:string[]}|({action:'review';outcome:Outcome}&Review)|{action:'batchReview';items:Review[];outcome:Outcome})
const hash=(data:unknown)=>createHash('sha256').update(JSON.stringify(data)).digest('hex')

// Personal workbench only. Creator comes from the session. Never accepts a recipient or ad mutation.
export async function dayWorkbench(tx:Tx,actor:string,c:DayCommand){
  const {account,version,day,base,digest}=c
  const allowed=async()=>{
    if(!await canReadDay(tx,actor,account,version))return false
    const roles=await tx.userRole.findMany({where:{userId:actor,role:{isActive:true}},
      select:{role:{select:{name:true,permissions:{where:{permission:{isActive:true,code:{in:['workbench:view','ads:view','ads:account:'+account]}}},
        select:{permission:{select:{code:true}}}}}}}})
    const names=roles.map(r=>r.role.name)
    const admin=names.some(n=>['admin','super-admin','super_admin'].includes(n))
    if(!admin&&(names.includes('owner')||!names.some(n=>['ops','Operator_Manager'].includes(n))))return false
    return roles.some(r=>new Set(r.role.permissions.map(p=>p.permission.code)).size===3)
  }
  if(base===digest||!await allowed())throw Error('不可用')
  const a=await readDay(tx,actor,account,version,'spd_'+base)
  const b=await readDay(tx,actor,account,version,'spd_'+digest)
  if(a?.day!==day||b?.day!==day)throw Error('不可用')
  const scope=hash([actor,account,version,day,base,digest])
  const tasks=dayChanges(a.items,b.items).map(r=>({id:hash([scope,r.term]),term:r.term,task:changeTask(r,{baseAt:a.archivedAt,selectedAt:b.archivedAt})}))
  const where={kind:'ADS_DAY',creatorId:actor,note:scope}
  if(c.action==='add'){
    const keys=new Set(c.terms)
    const selected=tasks.filter(r=>keys.has(r.term))
    if(!selected.length||selected.length>100||selected.length!==c.terms.length)throw Error('选择已变化')
    for(const {id} of selected.sort((x,y)=>x.id.localeCompare(y.id))){
      const created=await tx.workbenchItem.createMany({data:[{...where,id,title:'单日广告差异复核'}],skipDuplicates:true})
      if(created.count)await tx.auditLog.create({data:{action:'ADS_DAY_ADD',userId:actor,entityType:'WorkbenchItem',entityId:id,
        details:{account,version,day,base,digest,scope}}})
    }
  }
  if(c.action==='review'||c.action==='batchReview'){
    const items=c.action==='review'?[c]:c.items
    const ids=new Set(items.map(t=>t.id))
    if(!items.length||items.length>100||ids.size!==items.length||tasks.filter(t=>ids.has(t.id)).length!==items.length||
      !['观察','已核对','需复查'].includes(c.outcome))throw Error('无效复核')
    const status=c.outcome==='已核对'?'DONE':c.outcome==='观察'?'ACTIVE':'BLOCKED'
    const match={...where,OR:items.map(({id,revision})=>({id,version:revision})),status:{notIn:['DONE',status]}}
    if(await tx.workbenchItem.count({where:match})!==items.length)throw Error('复核已变化')
    const result=await tx.workbenchItem.updateMany({where:match,data:{status,version:{increment:1}}})
    if(result.count!==items.length)throw Error('复核已变化')
    await tx.auditLog.createMany({data:items.map(({id,revision})=>({action:'ADS_DAY_REVIEW',userId:actor,
      entityType:'WorkbenchItem',entityId:id,details:{scope,outcome:c.outcome,revision}}))})
  }
  const rows=await tx.workbenchItem.findMany({where,orderBy:[{createdAt:'asc'},{id:'asc'}],select:{id:true,status:true,version:true}})
  const refs=new Map(tasks.map(t=>[t.id,t]))
  if(rows.some(r=>!refs.has(r.id))||!await allowed())throw Error('不可用')
  if(rows.length){
    const events=await tx.auditLog.findMany({where:{entityType:'WorkbenchItem',entityId:{in:rows.map(r=>r.id)},
      action:'ADS_DAY_ADD',userId:actor,details:{equals:{account,version,day,base,digest,scope}}},select:{entityId:true}})
    if(events.length!==rows.length||new Set(events.map(e=>e.entityId)).size!==rows.length)throw Error('缺少待办来源')
  }
  return rows.map(r=>({...refs.get(r.id)!,status:r.status,revision:r.version}))
}

// Resolve one personal batch from the immutable creation event, never from user-entered notes.
export async function dayInbox(tx:Tx,actor:string,page:number){
  const batches=await tx.workbenchItem.groupBy({by:['note'],where:{kind:'ADS_DAY',creatorId:actor,status:{not:'DONE'}},
    _max:{updatedAt:true},orderBy:[{_max:{updatedAt:'desc'}},{note:'asc'}],skip:page-1,take:2})
  if(!batches.length)return {tasks:[],more:false}
  const unavailable={unavailable:true,tasks:[],more:batches.length>1}
  try{
    const note=batches[0].note
    const item=await tx.workbenchItem.findFirstOrThrow({where:{kind:'ADS_DAY',creatorId:actor,note,status:{not:'DONE'}},
      select:{id:true},orderBy:{id:'asc'}})
    const events=await tx.auditLog.findMany({where:{action:'ADS_DAY_ADD',userId:actor,entityType:'WorkbenchItem',entityId:item.id},
      select:{details:true},take:2})
    if(events.length!==1||!events[0].details||typeof events[0].details!=='object')throw Error('缺少待办来源')
    const {account,version,day,base,digest}=events[0].details as unknown as Scope
    if(hash([actor,account,version,day,base,digest])!==note)throw Error('待办来源变化')
    const scope={account,version,day,base,digest}
    const registered=await dayWorkbench(tx,actor,{...scope,action:'list'})
    const tasks=registered.filter(t=>t.status!=='DONE')
    const {name}=await tx.adAccount.findUniqueOrThrow({where:{id:account},select:{name:true}})
    return {scope,name,tasks,completed:registered.length-tasks.length,more:batches.length>1}
  }catch(error){
    if(error instanceof Error&&['不可用','缺少待办来源','待办来源变化'].includes(error.message))return unavailable
    throw error
  }
}
