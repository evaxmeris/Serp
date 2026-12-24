import {createHash} from 'node:crypto'
// 仅在服务端使用，状态页与调用入口共用相同的配置检查。
export function reportTrigger(){
  const {ADS_REPORT_TICK_DEV:enabled,ADS_REPORT_TICK_TOKEN:token,
    ADS_REPORT_GRANT_ID:id,ADS_REPORT_GRANT_DIGEST:digest}=process.env
  if(process.env.NODE_ENV==='production'||enabled!=='1')return {status:'disabled'} as const
  if(!id||!/^[a-z0-9-]{1,64}$/i.test(id)||!digest||!/^[a-f0-9]{64}$/.test(digest))
    return {status:'missing'} as const
  if(!token||!/^[a-f0-9]{64}$/.test(token)||token===digest||token===process.env.SYNC_TICK_TOKEN||
    token===process.env.SYNC_US_ORDERS_TOKEN)return {status:'token'} as const
  return {status:'configured',token,id,digest} as const
}

// 仅用于区分宿主机健康记录，不作为执行凭证。
export function reportHealthScope(id:string,digest:string){
  return createHash('sha256').update(JSON.stringify(['report-health-v1',id,digest])).digest('hex')
}

export function dailyHealthScope(id:string,digest:string,window:'today'|'yesterday',day:string){
  return createHash('sha256').update(JSON.stringify(['report-day-v1',id,digest,window,day])).digest('hex')
}
