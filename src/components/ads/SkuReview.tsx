'use client'
import {useState} from 'react'
import {parseSkuPairs,type reviewSkuPairs} from '@/lib/ads/sku-review'
import type {inventoryDiff} from '@/lib/ads/inventory-diff'

export function SkuReview({rows}:{rows:ReturnType<typeof inventoryDiff>['items']}){
  const [text,setText]=useState('')
  const [busy,setBusy]=useState(false)
  const [message,setMessage]=useState('')
  const [result,setResult]=useState<Awaited<ReturnType<typeof reviewSkuPairs>>>([])
  const eligible=rows.filter(r=>r.live)
  async function download(){
    setBusy(true)
    try{
      const {Workbook}=await import('exceljs')
      const book=new Workbook()
      const sheet=book.addWorksheet('美国站商品映射')
      sheet.columns=['亚马逊 SKU','FBA ASIN','ERP SKU'].map(header=>({header,width:32,style:{numFmt:'@'}}))
      for(const r of eligible)sheet.addRow([r.sku,r.liveAsin??'',''])
      const url=URL.createObjectURL(new Blob([await book.xlsx.writeBuffer()]))
      const a=document.createElement('a')
      a.href=url
      a.download='fba-sku-review.xlsx'
      a.click()
      setTimeout(()=>URL.revokeObjectURL(url),30000)
    }catch{setMessage('模板下载失败，请重试')}finally{setBusy(false)}
  }
  async function check(){
    setMessage('')
    setBusy(true)
    setResult([])
    try{
      parseSkuPairs(text)
      const res=await fetch('/api/v1/ads/inventory',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({action:'preview',text}),cache:'no-store'})
      if(!res.ok)throw Error('请重新核对权限、清单格式与美国站配置')
      setResult((await res.json()).preview)
    }catch(e){setMessage(e instanceof Error?e.message:'预检失败')}finally{setBusy(false)}
  }
  return <details className="space-y-3 rounded-lg border p-3">
    <summary className="cursor-pointer font-medium">批量核对 ERP 商品映射</summary>
    <p>下载当前筛选中的 FBA 商品，填写 ERP SKU 后复制三列粘贴。每次最多 500 行。预检会重新读取平台数据，不保存映射或修改库存。</p>
    <button className="rounded-md border p-2" disabled={busy||!eligible.length} onClick={download}>下载映射模板（{eligible.length}）</button>
    <textarea className="block w-full rounded-md border bg-background p-2" rows={4} disabled={busy} aria-label="商品映射清单"
      placeholder="亚马逊 SKU、FBA ASIN、ERP SKU，用制表符分列" value={text} onChange={e=>{setResult([]);setMessage('');setText(e.target.value)}}/>
    <button className="rounded-md bg-primary p-2 text-primary-foreground" disabled={busy||!text.trim()} onClick={check}>{busy?'处理中…':'批量预检'}</button>
    <p role="status">{message||!!result.length&&('共 '+result.length+' 行，需处理 '+result.filter(r=>r.issues.length).length+' 行。预检结果仅供人工核实。')}</p>
    {!!result.length&&<div className="max-h-72 overflow-auto"><table className="w-full text-left">
      <thead><tr>{['亚马逊 SKU','ASIN','ERP SKU','核验结果'].map(label=><th key={label}>{label}</th>)}</tr></thead>
      <tbody>{result.map(r=><tr key={r.sku} className="border-t [&>td]:p-2"><td>{r.sku}</td><td>{r.asin}</td><td>{r.target}</td><td>{r.issues.join(' · ')||'待人工确认'}</td></tr>)}</tbody>
    </table></div>}
  </details>
}
