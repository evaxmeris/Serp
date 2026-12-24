// One local scheduler invocation. Never pass credentials through argv or follow redirects.
async function tick(request=fetch,onScope=()=>{},env=process.env,pairStart){
  const token=env.ADS_REPORT_TICK_TOKEN
  if(env.ADS_REPORT_TICK_DEV!=='1'||env.NODE_ENV==='production')return 'disabled'
  if(!token||!/^[a-f0-9]{64}$/.test(token)||token===env.SYNC_TICK_TOKEN||
    token===env.SYNC_US_ORDERS_TOKEN||token===env.ADS_REPORT_GRANT_DIGEST)throw Error('configuration')
  const {expectedScope}=require('./ads-report-health.cjs')
  const expected=expectedScope(env)
  if(pairStart&&expected!==expectedScope(env,pairStart))throw Error('window_changed')
  if(expected)onScope(expected)
  const result=await request('http://127.0.0.1:3001/api/external/ads-report-tick',{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(180000),headers:{'x-ads-report-token':token,...(expected?{'x-ads-expected-scope':expected}:{})}})
  if([401,403,404].includes(result.status))throw Error('configuration')
  const scope=result.headers.get('x-ads-health-scope')
  if(!scope||!/^[a-f0-9]{64}$/.test(scope)||expected&&scope!==expected)throw Error('configuration')
  onScope(scope)
  const data=await result.json()
  if(result.status===503&&data.status==='review_required'&&require('./ads-report-health.cjs').knownReason(data.reason))
    throw Error(data.reason)
  if(result.status===409&&data.status==='busy')return 'busy'
  if(result.status===202&&data.status==='pending'&&['queued','processing','throttled'].includes(data.state)&&Number.isSafeInteger(data.retrySeconds)&&data.retrySeconds>0&&
    Number.isFinite(new Date(Date.now()+data.retrySeconds*1000).getTime()))
    return data.state+' '+data.retrySeconds
  if(result.status===200&&data.status==='ready'&&typeof data.empty==='boolean'&&typeof data.reused==='boolean')
    return data.empty?'empty':data.reused?'verified':'ready'
  throw Error('review_required')
}
async function run(request=fetch,dir,env=process.env,pairStart){
  const {record,healthDir,expectedScope}=require('./ads-report-health.cjs')
  dir=healthDir(dir,env)
  let status,scope,failure
  try{status=await tick(request,value=>{scope=value},env,pairStart)}
  catch(error){failure=error?.message||'failed'}
  // 跨过美西午夜的旧回包不得覆盖新一天的回执，也不继续拼接另一日期的报告。
  const at=Date.now()
  if((pairStart&&!scope&&failure==='window_changed')||(env.ADS_REPORT_WINDOW&&scope&&scope!==expectedScope(env,new Date(at))))throw Error('review_required')
  if(failure){record('failed',dir,at,failure,scope);throw Error('review_required')}
  if(status!=='disabled'){
    const [state,seconds]=status.split(' ')
    record(state,dir,at,undefined,scope,Number(seconds))
  }
  return status
}
// 显式选择双日归档。先处理已结束的昨天。两个窗口各自保存健康记录。
async function runDays(request=fetch,dir,env=process.env){
  if(env.NODE_ENV==='production'||env.ADS_REPORT_TICK_DEV!=='1'||env.ADS_REPORT_DAY_DEV!=='1')return 'disabled'
  if(env.ADS_REPORT_WINDOW!==undefined)throw Error('configuration')
  const pairStart=new Date()
  const results=[]
  for(const window of ['yesterday','today']){
    const status=await run(request,dir,{...env,ADS_REPORT_WINDOW:window},pairStart)
    results.push(window+' '+status)
    // 平台限流或同一委托正在执行时，不再向服务追加请求。
    if(status.startsWith('throttled ')||status==='busy')break
  }
  return results.join('\n')
}
module.exports={tick,run,runDays}
if(require.main===module)(process.argv.length===2?run():process.argv.length===3&&process.argv[2]==='--days'?runDays():Promise.reject()).then(console.log).catch(()=>{
  console.error('广告报表调度需复核')
  process.exitCode=1
})
