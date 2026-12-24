import {readFile} from 'node:fs/promises'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {pacificDay} from './live-report'
import {dailyHealthScope,reportHealthScope} from './report-trigger'

// 仅投影本委托最近一次运行。读取看板不消费独立巡检的告警标记。
export async function reportHealth(id:string,digest:string,now=Date.now(),
  load=()=>readFile(join(homedir(),'.local','state','trade-erp','ads-report','status.json'),'utf8'),expected=reportHealthScope(id,digest)){
  try{
    const row=JSON.parse(await load())
    if(row.scope!==expected||!Number.isSafeInteger(row.at)||row.at<=0||row.at>now)return null
    const validStart=(value:number)=>Number.isSafeInteger(value)&&value>0&&value<=row.at
    if(!validStart(row.since)||row.state==='busy'&&!validStart(row.busySince))return null
    const at=new Date(row.at).toISOString()
    if(now-row.at>900000)return {at,state:'stale'}
    if(row.state==='busy'&&now-row.busySince>=600000)return {at,state:'locked'}
    if(row.state==='throttled'&&Number.isSafeInteger(row.retryUntil)&&row.retryUntil>now)return {at,state:'throttled'}
    if(['busy','queued','processing','throttled'].includes(row.state)&&now-row.since>=7200000)return {at,state:'stalled'}
    if(['verified','empty','ready','busy','queued','processing','throttled'].includes(row.state))return {at,state:row.state as string}
    if(row.state==='failed')return {at,state:['account','checkpoint','reconcile','grant','configuration','platform'].includes(row.reason)?row.reason as string:'failed'}
  }catch{}
  return null
}

export async function dailyHealth(id:string,digest:string,now=Date.now(),
  load=(window:'today'|'yesterday')=>readFile(join(homedir(),'.local','state','trade-erp','ads-report',window,'status.json'),'utf8')){
  return Promise.all((['today','yesterday'] as const).map(async window=>{
    const day=pacificDay(new Date(now),window==='yesterday').startDate
    const expected=dailyHealthScope(id,digest,window,day)
    return {window,day,run:await reportHealth(id,digest,now,()=>load(window),expected)}
  }))
}
