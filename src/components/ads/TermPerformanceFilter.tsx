import type {PerformanceFilter} from '@/lib/ads/term-review'

export function TermPerformanceFilter({label,value,onChange}:{label:string;value:PerformanceFilter;onChange:(next:PerformanceFilter)=>void}){
  return <div role="group" aria-label={label} className="flex flex-wrap items-center gap-3 text-sm">
    <label>花费 ≥ USD <select className="rounded-md border bg-background p-2" value={value.minSpend??0}
      onChange={e=>onChange({...value,minSpend:Number(e.target.value)||undefined})}>
      <option value={0}>不限</option>{[1,5,10,20,30,50,100].map(n=><option key={n}>{n}</option>)}
    </select></label>
    <label>点击 ≥ <select className="rounded-md border bg-background p-2" value={value.minClicks??0}
      onChange={e=>onChange({...value,minClicks:Number(e.target.value)||undefined})}>
      <option value={0}>不限</option>{[1,5,10,15,20,30,50,100].map(n=><option key={n}>{n}</option>)}
    </select></label>
    <label><input type="checkbox" checked={!!value.zeroOrders}
      onChange={e=>onChange({...value,zeroOrders:e.target.checked||undefined})}/> 仅 7 天零订单</label>
    <label>效果范围 <select className="rounded-md border bg-background p-2"
      value={value.mode??'within'} onChange={e=>{
        const mode=e.target.value as 'above'|'waste'|'within'
        onChange({...value,mode:mode==='within'?undefined:mode,maxAcos:mode==='waste'?undefined:value.maxAcos})
      }}>
      <option value="within">不限或上限以内</option>
      <option value="above" disabled={value.maxAcos===undefined}>超过已应用的上限</option>
      <option value="waste">有花费无销售额</option>
    </select></label>
    {value.mode!=='waste'&&<form className="flex flex-wrap items-center gap-2" key={value.maxAcos??'none'} onSubmit={event=>{
      event.preventDefault()
      const input=event.currentTarget.elements.namedItem('cap') as HTMLInputElement
      onChange({...value,mode:input.value===''?undefined:value.mode,maxAcos:input.value===''?undefined:input.valueAsNumber})
    }}>
      <label>ACoS 上限 % <input type="number" name="cap" min="0" step="any" placeholder="不限"
        defaultValue={value.maxAcos} className="w-24 rounded-md border bg-background p-2"/></label>
      <button type="submit" className="underline">应用上限</button>
      <span>当前{value.maxAcos===undefined?'不限':(value.mode==='above'?' > ':' ≤ ')+value.maxAcos+'%（排除无销售额项）'}</span>
    </form>}
    {Object.values(value).some(v=>v!==undefined)&&<button type="button" className="underline" onClick={()=>onChange({})}>重置效果条件</button>}
  </div>
}
