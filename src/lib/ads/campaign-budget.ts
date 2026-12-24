type Campaign={campaignId?:string|null;name:string;state:string;daily:boolean;budget:number|null}

export function budgetCents(row:Campaign){
  if(!row.daily||row.state!=='启用'||row.budget===null||row.budget<=0)return null
  const cents=Math.round(row.budget*100)
  return Number.isSafeInteger(cents)&&cents/100===row.budget?cents:null
}

// 仅在浏览器对已勾选的活动逐条取整到美分，再计算总额。
export function previewBudgets(rows:Campaign[],selected:Set<Campaign>,change:string){
  const percent=/^-?\d{1,3}(?:\.\d{1,2})?$/.test(change)?Number(change):NaN
  const rate=Math.round(percent*100)+10000
  const proposals=new Map<Campaign,number>()
  let before=0,after=0
  for(const row of rows){
    const cents=budgetCents(row)
    if(cents===null)continue
    before+=cents
    let next=cents
    if(selected.has(row)){
      if(!Number.isSafeInteger(cents*rate+5000)||rate<=0)return null
      next=Math.floor((cents*rate+5000)/10000)
      if(next<1)return null
      proposals.set(row,next)
    }
    after+=next
  }
  return Number.isSafeInteger(before)&&Number.isSafeInteger(after)?{before,after,proposals}:null
}

// 上限只约束当前筛选内可核算的活动，不能代表整个账户的实际花费。
export function budgetReview(rows:Campaign[],selected:Set<Campaign>,change:string,limit:string,allCampaigns:Campaign[]=rows){
  const plan=previewBudgets(rows,selected,change)
  if(!plan||!plan.proposals.size||plan.proposals.size!==selected.size)return null
  const cap=Math.round(Number(limit)*100)
  if(!/^\d{1,10}(?:\.\d{1,2})?$/.test(limit)||cap<1)return null
  const lines=[]
  for(const [row,amount] of plan.proposals){
    if(!row.campaignId?.trim()||allCampaigns.filter(r=>r.campaignId===row.campaignId).length!==1)return null
    lines.push({id:row.campaignId,name:row.name,before:budgetCents(row)!,amount})
  }
  return {lines,cap,total:plan.after,over:Math.max(0,plan.after-cap)}
}

export type BudgetSheet={at:string;review:NonNullable<ReturnType<typeof budgetReview>>}

// 只能确认读取时的设置，不能推定谁执行了调整。
export function reconcileBudgets(sheet:BudgetSheet,rows:Campaign[],at:string){
  if(!(Date.parse(at)>Date.parse(sheet.at)))return null
  return sheet.review.lines.map(line=>{
    const matches=rows.filter(r=>r.campaignId===line.id)
    const row=matches.length===1?matches[0]:null
    const actual=row?budgetCents(row):null
    const status=!row?'未唯一匹配':row.state==='暂停'?'已暂停':actual===null?'无法核算':
      line.before===line.amount&&actual===line.before?'无需调整':
      actual===line.amount?'与试算一致':actual===line.before?'仍为原预算':'金额有差异'
    const difference=actual===null?null:actual-line.amount
    const renamed=!!row&&row.name!==line.name
    return {...line,actual,status,difference,renamed,currentName:row?.name??null,currentState:row?.state??null,
      needsReview:difference!==0||renamed}
  })
}

// 仅测算运营输入的百分比。缺少显式竞价时不借用广告组默认值。
export function keywordTrial(row:{parentState:string;state:string;match:string;bid:number|null},percent:string,ceiling:string){
  const skip=(reason:string)=>({cents:null,reason})
  if(!percent.trim())return skip('未试算')
  if(row.state!=='启用')return skip('未启用')
  if(row.parentState!=='上级启用')return skip(row.parentState||'上级状态未知')
  if(!['精准','词组','广泛'].includes(row.match))return skip('匹配方式未知')
  if(row.bid===null||row.bid<=0)return skip('缺少关键词竞价')
  return trialAmount(row.bid,percent,ceiling)
}

export function targetTrial(row:{parentState:string;state:string;kind:string;bid:number|null},label:string,percent:string,ceiling:string){
  const skip=(reason:string)=>({cents:null,reason})
  if(!percent.trim())return skip('未试算')
  if(row.state!=='启用')return skip('未启用')
  if(row.parentState!=='上级启用')return skip(row.parentState||'上级状态未知')
  if(!['自动','手动'].includes(row.kind)||label==='其他条件')return skip('定向类型待核实')
  if(row.bid===null||row.bid<=0)return skip('缺少定向竞价')
  return trialAmount(row.bid,percent,ceiling)
}

function trialAmount(bid:number,percent:string,ceiling:string){
  const skip=(reason:string)=>({cents:null,reason})
  const cents=Math.round(bid*100)
  if(!Number.isSafeInteger(cents)||cents/100!==bid)return skip('原竞价异常')
  if(!/^-?\d{1,3}(?:\.\d{1,2})?$/.test(percent)||Number(percent)<=-100)return skip('调幅无效')
  if(!/^\d{1,8}(?:\.\d{1,2})?$/.test(ceiling)||Number(ceiling)<=0)return skip('请填写正数竞价上限')
  const scaled=cents*(10000+Math.round(Number(percent)*100))+5000
  if(!Number.isSafeInteger(scaled))return skip('金额异常')
  const next=Math.floor(scaled/10000)
  if(next<1)return skip('低于一美分')
  if(next>Math.round(Number(ceiling)*100))return skip('超出竞价上限')
  return {cents:next,reason:next===cents?'金额未变':'待人工核实'}
}

type KeywordSetting={parentState:string;id:string;campaign:string;group:string;text:string;match:string;state:string;bid:number|null}
export type KeywordSheet={at:string;lines:(KeywordSetting&{expected:number})[]}
export function reconcileKeywords(sheet:KeywordSheet,rows:KeywordSetting[],at:string){
  if(!(Date.parse(at)>Date.parse(sheet.at)))return null
  const index=new Map<string,KeywordSetting>()
  for(const row of rows){
    if(index.has(row.id))return null
    index.set(row.id,row)
  }
  return sheet.lines.map(line=>{
    const row=index.get(line.id)
    const same=row&&row.campaign===line.campaign&&row.group===line.group&&row.text===line.text&&row.match===line.match
    const actual=same?keywordTrial(row,'0','99999999').cents:null
    const status=!row?'未匹配关键词':!same?'归属或关键词变化':row.state!=='启用'?'当前未启用':row.parentState!=='上级启用'?row.parentState||'上级状态未知':
      actual===null?'当前竞价不可核实':actual===line.expected?'符合试算':
      actual/100===line.bid?'仍为原竞价':'竞价有差异'
    return {...line,actual,status,currentState:same?row.state:null,currentParentState:same?row.parentState:null,
      difference:actual===null?null:actual-line.expected}
  })
}

type TargetSetting={parentState:string;id:string;campaign:string;group:string;expression:string;kind:string;state:string;bid:number|null}
export type TargetSheet={at:string;lines:(TargetSetting&{expected:number})[]}
export function reconcileTargets(sheet:TargetSheet,rows:TargetSetting[],at:string){
  if(!(Date.parse(at)>Date.parse(sheet.at)))return null
  const index=new Map(rows.map(row=>[row.id,row]))
  if(index.size!==rows.length)return null
  return sheet.lines.map(line=>{
    const row=index.get(line.id)
    const same=row&&row.campaign===line.campaign&&row.group===line.group&&row.expression===line.expression&&row.kind===line.kind
    const actual=same&&row.parentState==='上级启用'&&row.state==='启用'&&row.bid!==null?trialAmount(row.bid,'0','99999999').cents:null
    const status=!row?'未匹配定向':!same?'归属或定向变化':row.state!=='启用'?'当前未启用':row.parentState!=='上级启用'?row.parentState||'上级状态未知':
      actual===null?'当前竞价不可核实':actual===line.expected?'符合试算':
      actual/100===line.bid?'仍为原竞价':'竞价有差异'
    return {...line,actual,status,currentState:same?row.state:null,currentParentState:same?row.parentState:null,
      difference:actual===null?null:actual-line.expected}
  })
}

export function budgetSubtotal(rows:ReadonlyArray<{amount:number,actual:number|null}>){
  let count=0,expected=0,current=0
  for(const row of rows){
    if(row.actual===null)continue
    count++
    expected+=row.amount
    current+=row.actual
  }
  const overflow=!Number.isSafeInteger(expected)||!Number.isSafeInteger(current)
  return {count,excluded:rows.length-count,overflow,
    totals:count&&!overflow?{expected,current,delta:current-expected}:null}
}
