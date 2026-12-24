type Row = {
  adAccountId:string
  action:string|null
  overrideAction:string|null
  bid:number|null
  actionBid:number|null
  overrideBid:number|null
  amazonCampaignId:string|null
  adGroupId:string|null
  externalId:string|null
  keywordText?:string
  matchType?:string
  state:string
}
const valid = (v:number|null):v is number => v!==null && Number.isFinite(v) && v>0 &&
  Number.isSafeInteger(Math.round(v*100)) && Math.abs(v*100-Math.round(v*100))<1e-7

export function inspectSelection(account:string,rows:readonly Row[]){
  if(!account.trim() || rows.some(r=>r.adAccountId!==account)) return null
  const summary={total:rows.length,raise:0,lower:0,other:0,invalid:0,duplicate:0,dryRun:true,executable:false}
  const issues:{line:number;reason:string}[]=[]
  const counts=new Map<string,number>()
  const keys=rows.map(r=>{
    const action=(r.overrideAction??r.action)?.toUpperCase()
    if(action==='NEGATE'||action==='CREATE'||action==='EXPAND'||action==='EXPAND_BROAD'){
      const term=r.keywordText?.trim().toLowerCase().replace(/\s+/g,' ')
      const match=r.matchType?.trim().toUpperCase()
      if(!term||!r.amazonCampaignId?.trim()) return ''
      if(action!=='NEGATE' && (!r.adGroupId?.trim() || !match ||
        !['EXACT','BROAD','PHRASE'].includes(match) || !valid(r.overrideBid??r.actionBid))) return ''
      const key=JSON.stringify(action==='NEGATE'
        ? ['negative',r.amazonCampaignId.trim(),term]
        : ['create',r.amazonCampaignId.trim(),r.adGroupId?.trim(),match,term])
      counts.set(key,(counts.get(key)??0)+1)
      return key
    }
    if(action!=='RAISE_BID' && action!=='LOWER_BID' && action!=='PAUSE') return null
    if(!r.amazonCampaignId?.trim() || !r.adGroupId?.trim() || !r.externalId?.trim()) return ''
    const key=JSON.stringify(['update',r.amazonCampaignId.trim(),r.adGroupId.trim(),r.externalId.trim()])
    counts.set(key,(counts.get(key)??0)+1)
    return key
  })
  rows.forEach((r,i)=>{
    const key=keys[i]
    const action=(r.overrideAction??r.action)?.toUpperCase()
    const next=r.overrideBid??r.actionBid
    const flag=(kind:'duplicate'|'invalid',reason:string)=>{
      summary[kind]++
      if(issues.length<20) issues.push({line:i+1,reason})
    }
    if(key===null) flag('invalid',action==='KEEP'?'保持原状无需导出，请取消勾选':'缺少操作或操作不受支持')
    else if(!key) flag('invalid','缺少有效目标、匹配方式或出价')
    else if(counts.get(key)!>1) flag('duplicate','目标重复')
    else if(action!=='RAISE_BID' && action!=='LOWER_BID') summary.other++
    else if(r.state!=='ENABLED') flag('invalid','未启用的目标不能调价')
    else if(!valid(r.bid)||!valid(next)) flag('invalid','当前或最终出价无效')
    else if(action==='RAISE_BID' && next>r.bid) summary.raise++
    else if(action==='LOWER_BID' && next<r.bid) summary.lower++
    else flag('invalid','调价方向与金额不符')
  })
  return {...summary,issues}
}

// Preserve report order across pages, preview and export even for tied import timestamps.
export function keywordRowOrder(){
  return [{source:'asc' as const},{rawRowIndex:'asc' as const},{createdAt:'asc' as const},{id:'asc' as const}]
}

// 账户资料变更后保留原勾选供定位，复核前不能生成执行文件。
export function staleSelectionCount(rows: readonly {updatedAt:Date}[], accountUpdatedAt:Date) {
  return rows.filter(row => row.updatedAt <= accountUpdatedAt).length
}

export function staleSelectionMessage(count:number) {
  return `有 ${count} 项勾选早于账户更新。请取消标记为“需重选”的勾选，核对目标后重新选择。`
}
