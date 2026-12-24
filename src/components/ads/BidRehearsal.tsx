'use client'
import {useState} from 'react'
import {rehearseBid,rehearseTerms} from '../../lib/ads/bid-rehearsal'

const scenarios={growth:'成长期',mature:'成熟保护',limited:'预算不足',pending:'归因未完成',profit:'利润不足'}
const labels:Record<string,string>={
  PROFIT_FLOOR:'预计新增利润低于 $0.50',PROTECTED:'成熟投放保持原价',INVALID_STEP:'单次调幅不能超过 5 美分',UNCHANGED:'与当前出价相同',
  PENDING_ATTRIBUTION:'等待归因完成',INCOMPLETE_REPORT:'报表尚不完整',
  LIMIT_GLOBAL:'总预算不足',LIMIT_PRODUCT:'商品预算不足',LIMIT_KEYWORD:'关键词预算不足'
}
export function BidRehearsal(){
  const [condition,setCondition]=useState<keyof typeof scenarios>('growth')
  const [cents,setCents]=useState(43)
  const terms=rehearseTerms(condition!=='pending')
  const money=(amount:number|null)=>amount===null?'缺数据':'$'+(amount/1000000).toFixed(2)
  const result=rehearseBid(cents,condition)
  return <details className="rounded-lg border bg-card p-4 text-sm">
    <summary className="cursor-pointer font-medium">美站出价模拟 · 示例数据</summary>
    <p className="mt-3 text-muted-foreground">与当前账户隔离。示例出价 $0.40，单次最多调整 $0.05，预计新增花费 $1.00。不保存、不投放。</p>
    <div className="my-4 flex flex-wrap gap-2">
      {(Object.keys(scenarios) as (keyof typeof scenarios)[]).map(key=>
        <button key={key} type="button" aria-pressed={condition===key} onClick={()=>setCondition(key)}
          className="rounded-md border px-3 py-2 aria-pressed:bg-primary aria-pressed:text-primary-foreground">
          {scenarios[key]}
        </button>)}
    </div>
    <label className="flex flex-wrap items-center gap-3">
      候选出价 <strong className="tabular-nums">${(cents/100).toFixed(2)}</strong>
      <input type="range" min={30} max={50} step={1} value={cents} aria-label="候选出价（美分）"
        className="w-60" onChange={e=>setCents(e.currentTarget.valueAsNumber)}/>
    </label>
    <p className="mt-3">预计新增利润 ${condition==='profit'?'0.25':'1.00'}，最低要求 $0.50。</p>
    <p role="status" className="mt-3 rounded-md bg-muted p-3">
      {result.candidateMicros!==null?'通过模拟检查，仍需人工复核。':
        '暂不调价 · '+result.reasons.map(r=>labels[r]??'需要补充核验').join('、')}
    </p>
    <table className="mt-4 w-full text-left tabular-nums">
      <caption className="text-left font-medium">同一候选价在不同场景下的检查结果</caption>
      <thead><tr><th scope="col">场景</th><th scope="col">模拟结果</th></tr></thead>
      <tbody>{(Object.keys(scenarios) as (keyof typeof scenarios)[]).map(key=>{
        const check=rehearseBid(cents,key)
        return <tr key={key} className={key===condition?'bg-muted':''}>
          <th scope="row" className="py-2">{scenarios[key]}</th>
          <td>{check.candidateMicros!==null?'待人工复核':
            check.reasons.map(r=>labels[r]??'需要补充核验').join('、')}</td>
        </tr>
      })}</tbody>
    </table>
    <h3 className="mt-5 font-medium">搜索词花费明细 · 示例日</h3>
    <p className="text-muted-foreground">下列花费已计入关键词当日的 $1.00。单日无销售不自动否词。</p>
    <table className="mt-2 w-full text-left tabular-nums" aria-label="搜索词花费与归因">
      <thead><tr><th scope="col">搜索词</th><th scope="col">花费</th><th scope="col">7 日归因销售额</th></tr></thead>
      <tbody>{terms.evidence.map(row=><tr key={row.term}>
        <th scope="row">{row.term}</th><td>{money(row.spendMicros)}</td>
        <td>{row.signal==='WAIT'?'待核实':money(row.salesMicros)}</td>
      </tr>)}</tbody>
      <tfoot><tr><th scope="row">未分配到搜索词</th><td>{money(terms.remaining.spendMicros)}</td>
        <td>{terms.remaining.salesMicros===null?'待核实':money(terms.remaining.salesMicros)}</td></tr></tfoot>
    </table>
  </details>
}
