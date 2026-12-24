import {termMoney,type TermItem} from './term-insights'

export function reviewHint(status:string,keywordState?:string){
  if(keywordState?.includes('疑似覆盖'))return '核对否定词组覆盖范围及生效时间，再决定是否投放'
  return reviewHintV1(status,keywordState)
}
export function reviewHintV1(status:string,keywordState?:string){
  if(keywordState?.includes('否定'))return '已有同文本否定词，核实生效时间与投放冲突'
  if(status==='达标候选'&&keywordState?.includes('精准启用'))return '已有精准关键词，检查预算和广告组状态'
  if(status==='达标候选'&&keywordState?.includes('精准暂停'))return '已有暂停的精准关键词，复核暂停原因'
  switch(status){
    case '花费无销售':return '核对相关性与来源广告组，再评估否定'
    case '超目标':return '检查来源出价与利润，再评估降价'
    case '达标候选':return '检查是否已投放，再评估精准匹配'
    default:return '继续观察'
  }
}

export const decisions=['继续观察','暂不处理','拟加精准词','拟否定','拟调整出价'] as const
export type ReviewDraft={decision:typeof decisions[number];receipt:string;goal:string;minimum:string}

// 运营自报只随复核表导出，不等于平台确认。已有决定必须先撤销，防止批量覆盖。
export function recordDecisions(current:ReadonlyMap<string,ReviewDraft>,terms:string[],decision:ReviewDraft['decision'],
  receipt:string,goal:string,minimum:string){
  if(!terms.length||!decisions.includes(decision)||!Number.isFinite(Number(goal))||Number(goal)<=0||
    !Number.isSafeInteger(Number(minimum))||Number(minimum)<1)throw Error('请检查目标、点击门槛和勾选范围')
  if(receipt.trim().length>120)throw Error('回执最多 120 字')
  const next=new Map(current)
  for(const term of terms){
    if(next.has(term))throw Error('包含已登记的词，请先撤销对应记录')
    next.set(term,{decision,receipt:receipt.trim(),goal,minimum})
  }
  return next
}

export function reviewCell(value:unknown){
    const text=String(value??'')
    const safe=/^[\s\u0000-\u001f]*[=+@\-＝＋＠－]/u.test(text)?"'"+text:text
    return '"'+safe.replace(/"/g,'""')+'"'
  }

export const performanceHeaders=['最低花费 USD','最低点击筛选','仅零订单','ACoS 上限 %','效果范围','排序']
export function performanceCells(f:PerformanceFilter,sort?:ReceiptSort){
  const range=f.mode==='above'?'超过上限':f.mode==='waste'?'有花费无销售额':f.maxAcos==null?'不限':'上限以内'
  return [f.minSpend??0,f.minClicks??0,f.zeroOrders?'是':'否',f.maxAcos,range,...(sort?[sort]:[])]
}
type ExportContext={exact?:boolean;summary?:string;scenario?:string|null;sort:ReceiptSort;performance:PerformanceFilter;search:string;state:string;filter:string;allDrafts:boolean}
export function reviewCsv(rows:(TermItem & {status:string})[],source:string,goal:string,minimum:string,group='',drafts:ReadonlyMap<string,ReviewDraft>=new Map(),context?:ExportContext){
  const scope=context?.allDrafts?['本组全部登记','','','',...performanceCells({},context.sort)]:
    ['当前勾选',context?.search.trim(),context?.state,context?.filter,...performanceCells(context?.performance??{},context?.sort??'花费降序')]
  return '\uFEFF'+[
    ['账户与期间','搜索词','分类','同组关键词配置','曝光','点击','点击率 %','7天订单','转化率 %','花费 USD','7天销售额 USD','ACoS %','来源行数','目标 ACoS %','最低点击','复核建议','CPC USD','导出范围','查询条件','配置筛选','分类筛选',...performanceHeaders,'匹配方式','本文件合计（仅首行）','本文件目标测算（仅首行，非调价预测）','来源活动及广告组','人工决定','执行回执'],
    ...rows.map((r,index)=>[source,r.term,r.status,r.keywordState??'待核实',r.impressions,r.clicks,r.impressions?(100*r.clicks/r.impressions).toFixed(2):null,r.orders,r.clicks&&r.orders!=null?(100*r.orders/r.clicks).toFixed(2):null,r.spend,r.sales,r.acos?.toFixed(2),r.rows,goal,minimum,reviewHint(r.status,r.keywordState),r.cpc==null?null:termMoney(r.cpc),...scope,context?.allDrafts?'不限':context?.exact?'精确':'包含',index?null:context?.summary,index?null:context?.scenario,group,drafts.get(r.term)?.decision,drafts.get(r.term)?.receipt])
  ].map(row=>row.map(reviewCell).join(',')).join('\r\n')
}

// 提醒人工复核方向，观察或暂缓不视为执行错误。
export const reviewDifference=reviewDifferenceV1
export function reviewDifferenceV1(status:string,decision:string){
  if(decision==='继续观察'||decision==='暂不处理')return null
  if(status==='观察')return '指标未达到判断门槛'
  if(status==='花费无销售'&&decision==='拟加精准词')return '无归因销售，仍拟加词'
  if(status==='达标候选'&&decision==='拟否定')return '达到目标，仍拟否定'
  if(status==='超目标'&&decision==='拟加精准词')return '超过目标，仍拟加词'
  return null
}

export const receiptFilters={all:'全部',pending:'待登记',recorded:'已登记',failed:'执行失败',resolved:'已跟进',different:'决定差异',unrated:'无建议快照',crossGroup:'其他组同词出单'} as const

export const receiptSorts=['花费降序','花费升序','点击降序','订单降序','销售额降序','ACoS 降序','ACoS 升序'] as const
export type ReceiptSort=typeof receiptSorts[number]

export function receiptRank(item:TermItem,sort:ReceiptSort){
  switch(sort){
    case '花费升序':return item.spend
    case '点击降序':return -item.clicks
    case '订单降序':return -(item.orders??-1)
    case '销售额降序':return -item.sales
    case 'ACoS 降序':return item.acos==null?Infinity:-item.acos
    case 'ACoS 升序':return item.acos??Infinity
    default:return -item.spend
  }
}

export type PerformanceFilter={mode?:"above"|"waste";maxAcos?:number;minSpend?:number;minClicks?:number;zeroOrders?:boolean}
export function matchesPerformance(item:Pick<TermItem,'spend'|'clicks'|'orders'|'acos'|'sales'>,f:PerformanceFilter){
  if(item.spend<(f.minSpend??0)||item.clicks<(f.minClicks??0)||(f.zeroOrders&&item.orders!==0))return false
  if(f.mode==='waste')return item.spend>0&&item.sales===0
  if(f.maxAcos===undefined)return !f.mode
  if(item.acos==null)return false
  const above=item.acos-f.maxAcos>Number.EPSILON*item.acos*2
  return f.mode==='above'?above:!above
}

function needsSpendReview(a:TermItem,b:TermItem){
  return b.spend>a.spend&&b.sales<=a.sales
}
type WeekTerms={startDate:string;endDate:string;items:readonly TermItem[]}
// 每份归档先独立汇总同名词。单边缺失不补零，也不计算差额。
export function weeklyTermCsv(account:string,before:WeekTerms,after:WeekTerms){
  const fields=['点击','花费 USD','7 天订单','7 天销售额 USD','ACoS %']
  const header=['站点','账户','前期开始（美西）','前期结束','本期开始（美西）','本期结束','搜索词','出现范围',
    ...fields.map(f=>'前期'+f),...fields.map(f=>'本期'+f),'点击差额','花费差额 USD','订单差额','销售额差额 USD','ACoS 差额（百分点）','人工复核提示']
  const cells=(r?:TermItem)=>[r?.clicks,r?.spend,r?.orders,r?.sales,r?.acos?.toFixed(2)]
  const old=new Map(before.items.map(item=>[item.term.toLowerCase(),item]))
  const diff=(a:number,b:number)=>(Math.round(b*1e6)-Math.round(a*1e6))/1e6
  const lines=[header.map(reviewCell).join(',')]
  function add(a?:TermItem,b?:TermItem){
    const delta=a&&b?[b.clicks-a.clicks,diff(a.spend,b.spend),a.orders==null||b.orders==null?null:b.orders-a.orders,
      diff(a.sales,b.sales),a.acos==null||b.acos==null?null:Number((b.acos-a.acos).toFixed(2))]:Array(5).fill(null)
    lines.push(['美国站',account,before.startDate,before.endDate,after.startDate,after.endDate,b?.term??a?.term,
      a&&b?'两期均有':a?'仅前期':'仅本期',...cells(a),...cells(b),...delta,
      a&&b&&needsSpendReview(a,b)?'花费增加，归因销售额未增':null]
      .map(v=>typeof v==='number'?String(v):reviewCell(v)).join(','))
  }
  for(const item of after.items){
    const key=item.term.toLowerCase()
    add(old.get(key),item)
    old.delete(key)
  }
  for(const item of old.values())add(item)
  return '\uFEFF'+lines.join('\r\n')
}

// 仅比较两期都出现的词，按微美元排序，避免浮点尾差改变排名。
export function weeklyMovers(before:readonly TermItem[],after:readonly TermItem[]){
  const previous=new Map(before.map(item=>[item.term.toLowerCase(),item]))
  const changes=after.flatMap(item=>{
    const prior=previous.get(item.term.toLowerCase())
    if(!prior)return []
    const change=Math.round(item.spend*1e6)-Math.round(prior.spend*1e6)
    if(!change)return []
    const salesFrom=prior.sales,salesTo=item.sales
    const micro=(n:number)=>BigInt(Math.round(n*1e6))
    const trend=!salesTo?'本期无归因销售':!salesFrom?'本期新增归因销售':
      micro(item.spend)*micro(salesFrom)>micro(prior.spend)*micro(salesTo)?'ACoS 上升':
      micro(item.spend)*micro(salesFrom)<micro(prior.spend)*micro(salesTo)?'ACoS 下降':'ACoS 持平'
    return [{term:item.term,change:change/1e6,from:prior.spend,to:item.spend,salesFrom,salesTo,trend,
      review:needsSpendReview(prior,item)}]
  })
  const top=(direction:number)=>changes.filter(x=>direction*x.change>0)
    .sort((a,b)=>direction*(b.change-a.change)||a.term.localeCompare(b.term,'en')).slice(0,5)
  return {movers:[...top(1),...top(-1)]}
}

type Change=ReturnType<typeof import('./term-insights').dayChanges>[number]
export type ArchiveTimes={baseAt:string;selectedAt:string}
export function archiveDirection(times:ArchiveTimes){
  const delta=Date.parse(times.selectedAt)-Date.parse(times.baseAt)
  return delta>0?'所选版归档较晚':delta<0?'所选版归档较早':'归档先后无法区分'
}
export function changeTask(row:Change,times?:ArchiveTimes){
  if(times&&archiveDirection(times)!=='所选版归档较晚')
    return archiveDirection(times)+'，请先核对报告生成顺序，勿据此判断趋势'

  if(!row.before||!row.after)return '核对两版覆盖的广告组与报告范围，缺项不能按零处理'
  if(row.reason==='指标回调，需核对')return '核对归档先后、退款和归因修订，重新核算后再决策'
  if(row.reason==='流量不变，转化增加')return '复核补记转化，重查原无销售或否词待办'
  if(row.reason==='流量增加')return '核对增量花费、预算消耗及推广商品库存'
  if(row.reason==='指标不全')return '补查缺失的曝光或订单指标'
  return '核对点击成本和广告组竞价记录'
}
export function changeCsv(account:string,day:string,base:string,digest:string,changes:Change[],times?:ArchiveTimes){
  const header=['账户','美西日期','搜索词','差异类型','人工复核待办','基准版本','来源明细版本',
    '基准花费 USD','所选花费 USD','基准销售 USD','所选销售 USD','曝光差','点击差','花费差 USD','订单差','销售差 USD','计算方向','基准归档时间 UTC','所选归档时间 UTC','归档顺序']
  const rows=changes.map(r=>[account,day,r.term,r.reason,changeTask(r,times),base,digest,
    r.before?.spend,r.after?.spend,r.before?.sales,r.after?.sales,r.impressions,r.clicks,r.spend,r.orders,r.sales,'所选版减基准版',times?.baseAt,times?.selectedAt,times?archiveDirection(times):'待核对'])
  return [header,...rows].map(row=>row.map(v=>typeof v==='number'&&Number.isFinite(v)?String(v):reviewCell(v)).join(',')).join('\r\n')
}
