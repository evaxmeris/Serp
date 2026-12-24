// 仅汇总一份搜索词报告。缺失值不能推断为零，也不能合并其他报告。
export function termInsights(raw:unknown){
  const groups=new Map<string,{term:string;clicks:number;cost:number;revenue:number;rows:number;impressions:number|null;orders:number|null}>()
  if(!Array.isArray(raw)) throw Error('报告格式异常')
  function metric(v:unknown,money=false){
    if(typeof v!=='number'&&typeof v!=='string')return null
    // 允许 Excel 浮点尾差，但不吞掉实际超精度金额。
    if(money&&typeof v==='number'&&v>=0&&Number.isSafeInteger(Math.round(v*1e6))&&
      Math.abs(v-Math.round(v*1e6)/1e6)<=Number.EPSILON*Math.max(1,v)*4)return Math.round(v*1e6)
    const s=String(v).trim()
    if(!(money?/^\d+(\.\d{1,6})?$/:/^\d+$/).test(s))return null
    const n=Math.round(Number(s)*(money?1e6:1))
    return Number.isSafeInteger(n)?n:null
  }
  let excluded=0
  for(const r of raw){
    const term=typeof r?.customerSearchTerm==='string'?r.customerSearchTerm.trim():''
    const clicks=metric(r?.clicks),cost=metric(r?.spend,true),revenue=metric(r?.attributedSales7d,true)
    if(!term||clicks===null||cost===null||revenue===null){excluded++;continue}
    const key=term.toLowerCase()
    const item=groups.get(key)??{term,clicks:0,cost:0,revenue:0,rows:0,impressions:0,orders:0}
    item.clicks+=clicks
    item.cost+=cost
    item.revenue+=revenue
    for(const key of ['impressions','orders'] as const){
      const value=metric(key==='orders'&&r.orders===undefined?r.purchases7d:r[key])
      const prev=item[key]
      item[key]=prev!==null&&value!==null&&Number.isSafeInteger(prev+value)?prev+value:null
    }
    item.rows++
    if(![item.clicks,item.cost,item.revenue].every(Number.isSafeInteger))throw Error('数值超限')
    groups.set(key,item)
  }
  return {excluded,items:[...groups.values()].sort((a,b)=>b.cost-a.cost).map(({term,clicks,cost,revenue,rows,impressions,orders})=>({
    ...(impressions!==null?{impressions}:{}),...(orders!==null?{orders}:{}),
    term,clicks,rows,spend:cost/1e6,sales:revenue/1e6,acos:revenue?cost/revenue*100:null,
    roas:cost?revenue/cost:null,cpc:clicks?cost/1e6/clicks:null
  }))}
}
export type TermItem=ReturnType<typeof termInsights>['items'][number] & {keywordState?:string}

// 未确认归因窗口或报告不完整时，只展示观察值。
// 已归档回执依赖这个版本。升级分类时新增函数并切换实时入口。
export const signal=signalV1
export function signalV1(r:Pick<TermItem,'acos'|'clicks'|'spend'>,target:number,minClicks:number,ready:boolean){
  if(!ready||!Number.isFinite(target)||target<=0||!Number.isSafeInteger(minClicks)||minClicks<1||r.clicks<minClicks||!r.spend)return '观察'
  if(r.acos===null)return '花费无销售'
  return r.acos>target?'超目标':'达标候选'
}

// 以同一份报告的解析摘要核对完整明细，筛选和跨报告统计不能参与核对。
export function reconcileTerms(data:ReturnType<typeof termInsights>,rowCount:number,summary:unknown){
  const totals={rows:0,clicks:0,spend:0,sales:0}
  for(const r of data.items){
    totals.rows+=r.rows
    totals.clicks+=r.clicks
    totals.spend+=Math.round(r.spend*1e6)
    totals.sales+=Math.round(r.sales*1e6)
  }
  const issues:string[]=[]
  if(data.excluded||!rowCount||totals.rows!==rowCount)issues.push('有效行数')
  const source=summary as Record<string,unknown>|null
  for(const field of ['clicks','spend','sales'] as const){
    const value=source?.[field]
    const actual=totals[field]
    // 美元报表的汇总金额按美分比较，点击量须精确一致。
    if(typeof value!=='number'||!Number.isFinite(value)||value<0||!Number.isSafeInteger(actual)||
      (field==='clicks'?actual!==value:Math.round(actual/10000)!==Math.round(value*100+1e-8))){
      issues.push({clicks:'点击量',spend:'花费',sales:'销售额'}[field])
    }
  }
  for(const field of ['orders','impressions'] as const){
    if(!source||!Object.prototype.hasOwnProperty.call(source,field))continue
    const value=source[field]
    const sum=data.items.reduce((n,r)=>n+(r[field]??NaN),0)
    if(!Number.isSafeInteger(sum)||sum<0||sum!==value)issues.push(field==='orders'?'订单量':'曝光量')
  }
  return issues
}

// 使用完整编号在服务端分组，前端仅接收报告内的序号、名称与指标。
// 只提示连续完整单词的包含关系，不推断平台实际拦截或变体匹配。
function negativePhraseLookup(index?:Map<string,Set<string>>){
  const byFirst=new Map<string,string[][]>()
  const words=(text:string)=>text.toLowerCase().match(/[\p{L}\p{N}]+/gu)??[]
  for(const [key,states] of index??[]){
    if(!states.has('否定词组启用')&&!states.has('活动否定词组启用'))continue
    const cut=key.indexOf(':',key.indexOf(':')+1)+1
    const parts=words(key.slice(cut))
    if(!parts.length)continue
    const id=key.slice(0,cut)+parts[0]
    const phrases=byFirst.get(id)??[]
    phrases.push(parts)
    byFirst.set(id,phrases)
  }
  return (scope:string,text:string)=>{
    const tokens=words(text)
    return tokens.some((word,i)=>byFirst.get(scope+':'+word)?.some(parts=>
      parts.every((part,j)=>part===tokens[i+j])))
  }
}

export function termSources(rows:Record<string,unknown>[],index?:Map<string,Set<string>>,reference?:(campaign:string,group:string)=>string){
  const groups=new Map<string,{campaign:string;group:string;lines:unknown[]}>()
  for(const r of rows){
    const {campaignId,adGroupId,campaignName,adGroupName}=r
    if(typeof campaignId!=='string'||typeof adGroupId!=='string'||!/^\d{1,32}$/.test(campaignId)||
      !/^\d{1,32}$/.test(adGroupId)||typeof campaignName!=='string'||!campaignName.trim()||
      typeof adGroupName!=='string'||!adGroupName.trim())return []
    const key=campaignId+':'+adGroupId
    const entry=groups.get(key)??{campaign:campaignName,group:adGroupName,lines:[] as unknown[]}
    if(entry.campaign!==campaignName||entry.group!==adGroupName)return []
    entry.lines.push({customerSearchTerm:r.searchTerm,clicks:r.clicks,spend:r.cost,attributedSales7d:r.sales7d,orders:r.purchases7d,impressions:r.impressions})
    groups.set(key,entry)
  }
  const includesPhrase=negativePhraseLookup(index)
  return [...groups.keys()].sort().map((key,i)=>{
    const {campaign,group,lines}=groups.get(key)!
    const data=termInsights(lines)
    if(data.excluded)throw Error('来源明细不完整')
    const [campaignId,groupId]=key.split(':')
    return {ref:reference?.(campaignId,groupId),ordinal:i+1,label:`#${i+1} · ${campaign} / ${group}`,items:data.items.map(item=>{
      const text=item.term.toLowerCase()
      const states=[...(index?.get(key+':'+text)??[]),...(index?.get(key.split(':')[0]+':*:'+text)??[])]
      if(index&&!states.includes('否定词组启用')&&includesPhrase(key,text))states.push('组否定词组疑似覆盖')
      if(index&&!states.includes('活动否定词组启用')&&includesPhrase(campaignId+':*',text))states.push('活动否定词组疑似覆盖')
      return states.length?{...item,keywordState:states.sort().join('、')}:item
    })}
  })
}

// 仅展示时取两位，半分按十进制进位，与看板美元格式一致。
const usdDisplay=new Intl.NumberFormat('en-US',{minimumFractionDigits:2,maximumFractionDigits:2,useGrouping:false})
export const termMoney=(value:number)=>usdDisplay.format(value)

// 先按百万分之一货币单位合计，再计算整体 ACoS。
export function termAmounts(rows:readonly {spend:number;sales:number}[]){
  let spend=0,sales=0
  for(const row of rows){
    spend+=Math.round(row.spend*1e6)
    sales+=Math.round(row.sales*1e6)
    if(!Number.isSafeInteger(spend)||!Number.isSafeInteger(sales))throw Error('筛选汇总超限')
  }
  return {spend:spend/1e6,sales:sales/1e6,acos:sales?spend/sales*100:null}
}

type ConversionRow={clicks:number;orders?:number|null}

export function termConversions(rows:readonly ConversionRow[]){
  let clicks=0,orders:number|null=0
  for(const row of rows){
    clicks+=row.clicks
    orders=orders===null||row.orders==null?null:orders+row.orders
    if(!Number.isSafeInteger(clicks)||(orders!==null&&!Number.isSafeInteger(orders)))throw Error('筛选汇总超限')
  }
  return {clicks,orders,conversion:clicks&&orders!==null?orders/clicks*100:null}
}

export function conversionLabel(rows:readonly ConversionRow[]){
  const {clicks,orders,conversion}=termConversions(rows)
  return '点击 '+clicks+' · 7 天订单 '+(orders??'—')+' · 转化率 '+(conversion===null?'—':conversion.toFixed(2)+'%')
}

export function selectedTermSummary(rows:readonly (ConversionRow&{spend:number;sales:number})[],label:'已选'|'筛选合计'|'文件明细'='已选'){
  const {spend,sales,acos}=termAmounts(rows)
  const zero=rows.filter(row=>row.orders===0)
  const detail=zero.length?' · 零订单 '+zero.length+' 项，花费 $'+termMoney(termAmounts(zero).spend):''
  return label+' '+rows.length+' 项 · 花费 $'+termMoney(spend)+' · 7 天销售 $'+termMoney(sales)+' · ACoS '+(acos===null?'—':acos.toFixed(1)+'%')+' · '+conversionLabel(rows)+detail
}

export function termRates(row:ConversionRow&{impressions?:number|null;spend:number}){
  return {
    ctr:row.impressions?(row.clicks/row.impressions*100).toFixed(2):null,
    cvr:termConversions([row]).conversion?.toFixed(2)??null,
    cpc:row.clicks?termMoney(row.spend/row.clicks):null
  }
}

type ArchiveTerms=ReturnType<typeof termInsights>&{
  archive?:{id:string;accountId:string;accountVersion:string;startDate:string;endDate:string}
  source?:string;issues:string[]
}
export function compareTermVersions(current:ArchiveTerms,baseline:ArchiveTerms){
  const a=current.archive,b=baseline.archive
  if(!a||!b||a.id===b.id||a.accountId!==b.accountId||a.accountVersion!==b.accountVersion||a.startDate!==b.startDate||a.endDate!==b.endDate||
    [current,baseline].some(r=>r.source!=='API'||r.issues.length||r.excluded))return null
  const difference=(to:number,from:number)=>(Math.round(to*1e6)-Math.round(from*1e6))/1e6
  function totals({items}:ArchiveTerms){
    const {clicks,orders}=termConversions(items)
    return {...termAmounts(items),zeroSpend:termAmounts(items.filter(r=>r.sales===0&&r.spend>0)).spend,clicks,orders}
  }
  const prior=new Map(baseline.items.map(r=>[r.term.toLowerCase(),r]))
  const added:TermItem[]=[]
  let changed=0
  const differences=[]
  for(const row of current.items){
    const key=row.term.toLowerCase()
    const old=prior.get(key)
    if(!old){added.push(row);continue}
    prior.delete(key)
    if(row.spend===old.spend&&row.sales===old.sales&&row.orders===old.orders&&
      row.clicks===old.clicks&&row.impressions===old.impressions)continue
    changed++
    differences.push({term:row.term,spend:difference(row.spend,old.spend),sales:difference(row.sales,old.sales)})
  }
  const largest=differences.filter(d=>d.spend!==0||d.sales!==0)
    .sort((a,b)=>Math.abs(b.spend)-Math.abs(a.spend)||Math.abs(b.sales)-Math.abs(a.sales)).slice(0,5)
  const to=totals(current),from=totals(baseline)
  const delta={spend:difference(to.spend,from.spend),sales:difference(to.sales,from.sales),
    zeroSpend:difference(to.zeroSpend,from.zeroSpend)}
  return {current:to,baseline:from,delta,added:added.length,removed:prior.size,changed,largest,
    onlyCurrent:termAmounts(added),onlyBaseline:termAmounts([...prior.values()])}
}

// 仅以同一批已选词的汇总值做静态情景测算，不把差额当作可直接调整的预算。
export function targetGap(rows:readonly {spend:number;sales:number}[],target:number){
  if(!rows.length||!Number.isFinite(target)||target<=0)return null
  const {spend,sales}=termAmounts(rows)
  const excess=spend-sales*(target/100)
  const additional=spend/(target/100)-sales
  if(!Number.isSafeInteger(Math.round(excess*100))||!Number.isSafeInteger(Math.round(additional*100)))return null
  if(excess<=1e-9)return spend||sales?'按当前销售额计算，已选花费未超目标。':null
  const amount=(value:number)=>value<.005?'不足 $0.01':'$'+termMoney(value)
  return '销售额不变，花费超目标 '+amount(excess)+'。花费不变，达标还需销售额 '+amount(additional)+'。'
}

// 来源内部先合并同词，再统计零销售词花费。报告不含未产生搜索词的流量。
export function sourcePerformance(sources:ReturnType<typeof termSources>){
  return sources.map(({label,ordinal,items})=>{
    const totals=termAmounts(items)
    const zero=items.filter(item=>item.sales===0&&item.spend>0)
    const {orders,clicks,conversion}=termConversions(items)
    return {label,ordinal,...totals,orders:orders??undefined,clicks,conversion,terms:items.length,zeroTerms:zero.length,...zeroSpendStats(totals.spend,termAmounts(zero).spend)}
  })
}

function zeroSpendStats(spend:number,zeroSpend:number){
  return {zeroSpend,zeroShare:spend>0?zeroSpend/spend*100:null}
}

export function sourceTotals(rows:ReturnType<typeof sourcePerformance>){
  const total=termAmounts(rows)
  const zero=termAmounts(rows.map(r=>({spend:r.zeroSpend,sales:0})))
  return {...total,...zeroSpendStats(total.spend,zero.spend)}
}

// 同词跨组出现仅表示流量重叠，不能据此推断竞价冲突。
export function sharedSourceTerms(sources:ReturnType<typeof termSources>,selected:ReadonlySet<number>){
  const groups=new Map<string,{term:string;lines:(TermItem&{ordinal:number;label:string})[]}>()
  for(const source of sources){
    if(!selected.has(source.ordinal))continue
    for(const item of source.items){
      const {term}=item
      const key=term.trim().toLowerCase()
      const entry=groups.get(key)??{term,lines:[]}
      entry.lines.push({...item,ordinal:source.ordinal,label:source.label})
      groups.set(key,entry)
    }
  }
  return Array.from(groups.values()).filter(g=>g.lines.length>1).map(({term,lines})=>({
    term,lines,...termAmounts(lines),
    mixed:lines.some(r=>r.sales>0)&&lines.some(r=>r.spend>0&&r.sales===0)
  })).sort((a,b)=>b.spend-a.spend||a.term.localeCompare(b.term))
}

export function exactReviewCandidate(row:Pick<TermItem,'term'|'keywordState'> & {status:string}){
  if(row.status!=='达标候选'||!row.term.trim()||/^[a-z0-9]{10}$/i.test(row.term.trim())&&/^(b0|[0-9])/i.test(row.term.trim()))return false
  const states=row.keywordState?.split('、')??[]
  return states.some(s=>s==='广泛启用'||s==='词组启用')&&states.every(s=>/^(广泛|词组)(启用|暂停)$/.test(s))
}

// 按广告组保留同名词。销售仍在归因时只提示核查，不把短期零销售当作否词依据。
export type OperatingSources=Array<ReturnType<typeof termSources>[number]&{products?:import('./live-read').PromotedProduct[]}>
export function operatingTasks(sources:OperatingSources,target:number,minClicks:number,mature:boolean,complete:boolean){
  const valid=Number.isFinite(target)&&target>0&&Number.isSafeInteger(minClicks)&&minClicks>0
  return sources.flatMap(group=>group.items.map((item:TermItem)=>{
    const status=signal(item,target,minClicks,mature&&valid)
    const gap=valid?Math.round((item.spend-item.sales*target/100)*100)/100:null
    const blocked=/否定.*(启用|覆盖)/.test(item.keywordState??'')
    let action='继续观察',why='点击未达样本门槛或尚无花费'
    if(blocked){action='排查否定冲突';why='核对活动和组内否定词及生效时间'}
    else if(!mature&&item.spend>0){
      action=item.sales>0?'跟踪转化':'检查流量'
      why='归因未结束，先核对相关性与投放来源'
    }else if(!valid){why='填写目标 ACoS 和最低点击量后重新判断'}
    else if(status==='花费无销售'){
      action='核查无销售词';why='先核对相关性、库存和落地页，避免误否'
    }else if(status==='超目标'){
      action='复核竞价';why='核对实际匹配定向、当前出价与毛利'
    }else if(status==='达标候选'){
      if(complete&&exactReviewCandidate({...item,status})){
        action='复核转精准';why='同组已启用广泛或词组匹配，核对库存与利润'
      }else{action='检查放量条件';why=complete?'核对预算、库存及利润，避免重复加词':'关键词配置不全，先补齐核查'}
    }
    return {id:JSON.stringify([group.ordinal,item.term]),ordinal:group.ordinal,label:group.label,ref:group.ref,products:group.products,item,action,why,gap}
  })).sort((a,b)=>b.item.spend-a.item.spend||a.label.localeCompare(b.label))
}

// 只汇总命中筛选的词行。多商品组的金额是其中子集，不能重复相加。
export function operatingExposure(tasks:ReturnType<typeof operatingTasks>){
  const groups=new Set<number>(),multiple=new Set<number>()
  const seen=new Set<string>()
  let spend=0
  for(const task of tasks){
    if(seen.has(task.id))continue
    seen.add(task.id)
    if(!groups.has(task.ordinal)){
      groups.add(task.ordinal)
      if(matchesGroup(task,'',false,true,''))multiple.add(task.ordinal)
    }
    if(multiple.has(task.ordinal))spend+=task.item.spend
  }
  return {groups:groups.size,multiple:multiple.size,spend}
}

export function matchOperatingProduct(task:ReturnType<typeof operatingTasks>[number],query:string,enabledOnly:boolean,multiple=false,withoutSales=false,stockFilter="",stock?:ReadonlyMap<string,string>){
  if(withoutSales&&!(task.item.spend>0&&task.item.sales===0))return false
  return matchesGroup(task,query,enabledOnly,multiple,stockFilter,stock)
}

export function operatingGaps(sources:OperatingSources,stock?:ReadonlyMap<string,string>){
  const reasons=['推广商品未核验','未找到推广商品']
  if(stock)reasons.push('零库存','商品标识待核对','缺同店快照','快照过期或异常')
  const affected=new Set<OperatingSources[number]>()
  const spend=(group:OperatingSources[number])=>group.items.reduce((sum,item)=>sum+item.spend,0)
  const gaps=reasons.map((reason,index)=>{
    const enabled=index>=2
    const groups=sources.filter(g=>g.items.length&&matchesGroup(g,'',enabled,false,reason,stock))
    for(const g of groups)affected.add(g)
    return {reason,enabled,count:groups.length,spend:groups.reduce((sum,g)=>sum+spend(g),0)}
  }).filter(g=>g.count)
  return {gaps,count:affected.size,spend:[...affected].reduce((sum,g)=>sum+spend(g),0)}
}

function matchesGroup(task:Pick<OperatingSources[number],'products'>,query:string,enabledOnly:boolean,multiple:boolean,stockFilter:string,stock?:ReadonlyMap<string,string>){
  if(multiple){
    const ids=new Set(task.products?.filter(p=>(!enabledOnly||p.state==='ENABLED')&&(p.sku||p.asin))
      .map(p=>JSON.stringify([p.sku,p.asin])))
    if(ids.size<2)return false
  }
  const key=query.trim().toLowerCase()
  if(!key&&!enabledOnly&&!stockFilter)return true
  if(!task.products?.length)return !key&&!enabledOnly&&(
    stockFilter==='未核实'||stockFilter==='推广商品未核验'&&task.products==null||
    stockFilter==='未找到推广商品'&&task.products?.length===0)
  return task.products.some(p=>{
    if(enabledOnly&&p.state!=='ENABLED')return false
    if(key&&![p.sku,p.asin].some(value=>value?.toLowerCase().includes(key)))return false
    if(!stockFilter)return true
    const label=stock?.get(JSON.stringify([p.sku,p.asin]))??''
    if(stockFilter==='启用商品库存待核查')return p.state==='ENABLED'&&!!label&&!/^可售 [1-9][0-9]* 件/.test(label)
    if(stockFilter==='商品标识待核对')return label==='标识不完整'||label==='ASIN 未核实'
    if(stockFilter==='缺同店快照')return label==='无同店快照'
    if(stockFilter==='快照过期或异常')return label==='快照超过 24 小时'||label==='快照异常'
    return stockFilter==='零库存'?label.startsWith('可售 0 件'):stockFilter==='未核实'&&!/^可售 [0-9]+ 件/.test(label)
  })
}

// Multiple-product eligibility is checked on the whole group before identifying individual matches.
export function stockMatches(group:Pick<OperatingSources[number],'products'>,query:string,enabledOnly:boolean,reason:string,stock?:ReadonlyMap<string,string>){
  if(!stock||!reason)return ''
  const rows=new Set<string>()
  for(const p of group.products??[]){
    if(!matchesGroup({products:[p]},query,enabledOnly,false,reason,stock))continue
    const evidence=stock.get(JSON.stringify([p.sku,p.asin]))
    rows.add([p.state==='ENABLED'?'启用':'暂停',p.sku||'SKU 待核对',p.asin||'ASIN 待核对',evidence||'未核实'].join(' · '))
  }
  return [...rows].join('；')
}

// Compare two verified aggregates, never add the two snapshots together.
export function dayChanges(base:TermItem[],current:TermItem[]){
  const index=(items:TermItem[])=>new Map(items.map(t=>[t.term.trim().toLowerCase(),t]))
  const a=index(base),b=index(current)
  const amount=(x:number,y:number)=>(Math.round(x*1e6)-Math.round(y*1e6))/1e6
  return [...new Set([...a.keys(),...b.keys()])].flatMap(key=>{
    const before=a.get(key),after=b.get(key)
    const term=(after??before)!.term
    const spend=before&&after?amount(after.spend,before.spend):null
    const sales=before&&after?amount(after.sales,before.sales):null
    const clicks=before&&after?after.clicks-before.clicks:null
    const impressions=before?.impressions!=null&&after?.impressions!=null?after.impressions-before.impressions:null
    const orders=before?.orders!=null&&after?.orders!=null?after.orders-before.orders:null
    if(before&&after&&[spend,sales,clicks,impressions,orders].every(n=>n===0||n===null)&&
      before.orders===after.orders&&before.impressions===after.impressions)return []
    const reason=!before?'仅所选版出现':!after?'仅基准版出现':
      [spend,sales,clicks,orders,impressions].some(n=>n!==null&&n<0)?'指标回调，需核对':
      impressions===null||orders===null?'指标不全':
      clicks===0&&impressions===0&&spend===0?'流量不变，转化增加':
      clicks||impressions?'流量增加':'花费变化'
    return [{term,reason,spend,sales,clicks,impressions,orders,before,after}]
  }).sort((x,y)=>Math.abs(y.spend??0)-Math.abs(x.spend??0)||Math.abs(y.sales??0)-Math.abs(x.sales??0))
}
