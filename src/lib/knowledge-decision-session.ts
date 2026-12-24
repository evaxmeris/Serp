import {queueResponse,previewLabels,type Queue} from './knowledge-queue'

type Card={card_id:string;version:number}
type Target='verified'|'disputed'
type Submission=(()=>Promise<unknown>)&{status:()=>Promise<unknown>}
type Decisions={prepare:(input:{cards:Card[];target:Target})=>Promise<Submission>}

// 仅由服务端持有原会话的预览、授权执行器和有效性检查。页面只能引用预览中的位置。
// 准备不提交，回包不确定时仅查询原调用。知识服务独立校验审批及原件授权。
export async function prepareKnowledgeDecision(preview:unknown,indices:readonly number[],target:Target,
  decisions:Decisions,active:()=>Promise<boolean>,onConfirm?:()=>void){
  const result=queueResponse.safeParse(preview)
  if(!result.success||!('items' in result.data)||!['verified','disputed'].includes(target)||
    !Array.isArray(indices)||!indices.length||indices.length>25||new Set(indices).size!==indices.length)return null
  const cards:Card[]=[]
  for(const index of indices){
    if(!Number.isSafeInteger(index))return null
    const item=result.data.items[index]
    if(item?.status!=='pending_review')return null
    cards.push({card_id:item.card_id,version:item.version})
  }
  let closed=false,attempted=false,finished=false,expired=false
  const valid=async()=>{
    if(closed)return false
    try{if(await active()!==true)closed=true}catch{closed=true}
    return !closed
  }
  try{
    if(!await valid())return null
    const submit=await decisions.prepare({cards:structuredClone(cards),target})
    if(!await valid())return null
    const verify=async(value:unknown)=>{
      const reply=value as {count:number;target:string;items:(Card&{status:string})[]}|null
      if(!reply||reply.count!==cards.length||reply.target!==target||!Array.isArray(reply.items)||
        reply.items.length!==cards.length||!cards.every((card,i)=>{
          const item=reply.items[i]
          return item?.card_id===card.card_id&&item.version===card.version&&item.status===target
        })||!await valid())return null
      return {count:cards.length,target}
    }
    return Object.freeze({
      count:cards.length,target,
      async confirm(){
        if(attempted||closed)return null
        attempted=true
        try{
          onConfirm?.()
          return await valid()?await verify(await submit()):null
        }
        catch(error){
          // 只有知识服务明确确认尚未写入，才允许界面引导刷新重办。连接中断只能核对原回执。
          expired=error instanceof Error&&'code' in error&&error.code==='REVIEW_BATCH_EXPIRED'
          return null
        }
        finally{finished=true}
      },
      async restartRequired(){
        return finished&&expired&&await valid()
      },
      async status(){
        try{return finished&&!expired&&await valid()?await verify(await submit.status()):null}
        catch{return null}
      },
      close(){closed=true}
    })
  }catch{return null}
}

// 服务端只从原队列快照选择待审版本。原文由知识服务独立授权并审计，ERP 不缓存。
export async function readKnowledgeExcerpt(preview:unknown,index:number,
  read:(card:Card)=>Promise<unknown>,active:()=>Promise<boolean>,visible:()=>boolean=()=>true){
  try{
    const result=queueResponse.safeParse(preview)
    if(!result.success||!('items' in result.data)||!Number.isSafeInteger(index))return null
    const item=result.data.items[index]
    if(item?.status!=='pending_review'||await active()!==true)return null
    const {card_id,version}=item
    const excerpt=await read({card_id,version}) as (Card&{text:string|null})|null
    if(!excerpt||await active()!==true)return null
    // 保留知识服务的限时读取语义，不复制可在到期后继续读取的正文。
    let expired=false
    const current=()=>{
      if(expired)return null
      try{
        if(visible()&&excerpt.card_id===card_id&&excerpt.version===version){
          const value=excerpt.text
          if(typeof value==='string'&&value.length<=30000&&value.trim())return value
        }
      }catch{}
      expired=true
      return null
    }
    return current()===null?null:Object.freeze({version,get text(){return current()}})
  }catch{return null}
}

type PreviewHint=keyof typeof previewLabels

// 每个受信宿主会话单独创建。引用只在服务端保留，刷新后旧预览与旧确认同时失效。
export function knowledgeReviewSession(resolve:()=>Promise<string|null>,load:()=>Promise<unknown>,
  decisions:Decisions,read:(card:Card)=>Promise<unknown>,logout?:AbortSignal,
  previewStatus?:(queue:Queue)=>Promise<unknown>){
  let generation=0,closed=false,session:string|undefined
  function close(){
    if(closed)return
    closed=true
    generation++
    logout?.removeEventListener('abort',close)
  }
  if(logout?.aborted)close()
  else logout?.addEventListener('abort',close,{once:true})
  async function refresh(){
    if(closed)return null
    const revision=++generation
    const active=async()=>{
      if(closed||revision!==generation)return false
      let ref:string|null
      try{ref=await resolve()}catch{ref=null}
      if(closed||revision!==generation)return false
      if(!ref||!/^[a-f0-9]{64}$/.test(ref)||session!==undefined&&session!==ref){
        close()
        return false
      }
      session=ref
      return true
    }
    try{
      if(!await active())return null
      const result=queueResponse.safeParse(await load())
      if(!result.success||!await active())return null
      const snapshot=result.data
      const retired=new Set<number>()
      let hints:PreviewHint[]=[]
      if(previewStatus&&'items' in snapshot&&snapshot.items.length){
        try{
          const values=await previewStatus(structuredClone(snapshot))
          if(Array.isArray(values)&&values.length===snapshot.items.length){
            const copy=Array.from(values)
            if(copy.every(v=>typeof v==='string'&&Object.hasOwn(previewLabels,v)))hints=copy
          }
        }catch{ /* 状态不可用时仍由原件服务独立核验。 */ }
        if(!await active())return null
      }
      const previewHint=(index:number):PreviewHint|null=>
        !closed&&revision===generation&&!retired.has(index)&&Number.isSafeInteger(index)&&index>=0&&
        'items' in snapshot&&snapshot.items[index]?.status==='pending_review'?hints[index]??null:null
      return Object.freeze({
        queue:structuredClone(snapshot),
        previewHint,
        previewMessage:(index:number)=>{
          const hint=previewHint(index)
          return hint?previewLabels[hint]:null
        },
        excerpt:(index:number)=>readKnowledgeExcerpt(snapshot,index,read,
          async()=>!retired.has(index)&&await active()&&!retired.has(index),
          ()=>!closed&&revision===generation&&!retired.has(index)),
        prepare:(indices:readonly number[],target:Target)=>{
          if(!Array.isArray(indices))return Promise.resolve(null)
          const selected=indices.slice()
          return prepareKnowledgeDecision(snapshot,selected,target,decisions,active,()=>{
            for(const index of selected)retired.add(index)
          })
        }
      })
    }catch{return null}
  }
  return {refresh,close}
}
