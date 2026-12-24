// 独立检查宿主机调度结果，不读取数据库或访问平台。按五分钟调度周期验收。
const fs=require('node:fs')
const path=require('node:path')
const {randomUUID}=require('node:crypto')
const home=path.join(require('node:os').homedir(),'.local','state','trade-erp','ads-report')
const minute=60000
const states=['verified','empty','ready','busy','queued','processing','throttled','failed']
const guidance={
  grant:'核对委托版本、审批和执行人权限。变更后请重新审批。',
  account:'在站点管理核对美国站广告授权与绑定。',
  checkpoint:'核对原任务期间和断点，避免重复申请报告。',
  reconcile:'核对归档明细、汇总和完成回执，暂缓使用该版本。',
  platform:'检查平台报表状态，等待下一轮调度。',
  configuration:'核对开发调度开关和独立调度凭证。',
  missing:'检查宿主机调度和 3001 服务是否运行。',
  locked:'核查运行中的任务和认领时间，避免并发执行。',
  stalled:'在广告看板核对排队和限流状态。',
  failed:'检查 3001 服务与广告看板的调度状态。'
}
const knownReason=v=>typeof v==='string'&&['grant','account','checkpoint','reconcile','platform','configuration'].includes(v)
// 只配置触发令牌的旧宿主机仍可运行。显式指定委托时要求版本齐全。
function healthDir(root=home,env=process.env){
  const window=env.ADS_REPORT_WINDOW
  if(window===undefined)return root
  if(!['today','yesterday'].includes(window))throw Error('configuration')
  return path.join(root,window)
}
function reportDate(window,now){
  const today=new Intl.DateTimeFormat('sv-SE',{timeZone:'America/Los_Angeles'}).format(now)
  return window==='yesterday'?new Date(Date.parse(today)-86400000).toISOString().slice(0,10):today
}
function expectedScope(env=process.env,now=new Date()){
  const window=env.ADS_REPORT_WINDOW
  healthDir(home,env)
  const {ADS_REPORT_GRANT_ID:id,ADS_REPORT_GRANT_DIGEST:digest}=env
  if(window===undefined&&id===undefined&&digest===undefined)return undefined
  if(!id||!/^[a-z0-9-]{1,64}$/i.test(id)||!digest||!/^[a-f0-9]{64}$/.test(digest))throw Error('configuration')
  const day=reportDate(window,now)
  const parts=window?['report-day-v1',id,digest,window,day]:['report-health-v1',id,digest]
  return require('node:crypto').createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}
function read(dir){
  try{
    const s=JSON.parse(fs.readFileSync(path.join(dir,'status.json'),'utf8'))
    if(states.includes(s.state)&&Number.isSafeInteger(s.at)&&Number.isSafeInteger(s.since)&&s.since>0&&s.since<=s.at&&
      (s.state!=='busy'||Number.isSafeInteger(s.busySince)&&s.busySince>0&&s.busySince<=s.at))return s
  }catch(e){if(!(e instanceof SyntaxError)&&e.code!=='ENOENT')throw e}
  return null
}
function record(state,dir=home,at=Date.now(),reason,scope,retrySeconds){
  if(!states.includes(state))throw Error('invalid state')
  fs.mkdirSync(dir,{recursive:true,mode:0o700})
  if(scope!==undefined&&!/^[a-f0-9]{64}$/.test(scope))throw Error('invalid scope')
  const previous=read(dir)
  const old=previous?.scope===scope?previous:null
  const waiting=s=>['queued','processing','throttled','busy'].includes(s)
  const since=old&&old.at<=at&&waiting(state)&&waiting(old.state)?old.since:at
  const busySince=state==='busy'?(old?.state==='busy'&&old.at<=at?old.busySince:at):undefined
  // 重复轮询只能缩短首次限流期限，不能无限推迟告警。
  const deadline=at+retrySeconds*1000
  // 短时锁冲突没有新平台响应，保留原限流期限。只有限流状态可暂缓停滞告警。
  const previousDeadline=old&&old.at<=at&&['busy','throttled'].includes(old.state)&&Number.isSafeInteger(old.retryUntil)?old.retryUntil:undefined
  const retryUntil=state==='busy'?previousDeadline:state==='throttled'&&Number.isSafeInteger(retrySeconds)&&retrySeconds>0&&Number.isFinite(new Date(deadline).getTime())
    ?Math.min(deadline,previousDeadline??deadline):undefined
  const temp=path.join(dir,randomUUID())
  fs.writeFileSync(temp,JSON.stringify({at,since,state,busySince,retryUntil,scope,reason:state==='failed'&&knownReason(reason)?reason:undefined}),{mode:0o600,flag:'wx'})
  fs.renameSync(temp,path.join(dir,'status.json'))
}
function inspect(dir=home,now=Date.now(),expectedScope,preview=false){
  const s=read(dir)
  const fault=!s||(expectedScope!==undefined&&s.scope!==expectedScope)||s.at>now||now-s.at>15*minute?'missing':
    s.state==='failed'?(knownReason(s.reason)?s.reason:'failed'):s.state==='busy'&&now-s.busySince>=10*minute?'locked':s.state==='throttled'&&Number.isSafeInteger(s.retryUntil)&&s.retryUntil>now?null:
    now-s.since>=120*minute?'stalled':null
  if(preview)return {fault,state:fault?'unavailable':s.state}
  const scope=expectedScope??s?.scope
  const tag=typeof scope==='string'&&/^[a-f0-9]{64}$/.test(scope)?scope+':'+fault:fault
  const marker=path.join(dir,'alert')
  if(!fault){
    fs.rmSync(marker,{force:true})
    return {fault:null,notify:false}
  }
  fs.mkdirSync(dir,{recursive:true,mode:0o700})
  try{
    if(fs.readFileSync(marker,'utf8')!==tag)fs.rmSync(marker,{force:true})
  }catch(e){if(e.code!=='ENOENT')throw e}
  try{fs.writeFileSync(marker,tag,{flag:'wx',mode:0o600})}
  catch(e){if(e.code==='EEXIST')return {fault,notify:false};throw e}
  return {fault,notify:true}
}
module.exports={healthDir,inspect,record,knownReason,expectedScope}
if(require.main===module&&process.env.ADS_REPORT_TICK_DEV==='1'&&process.env.NODE_ENV!=='production'){
  try{
    const preview=process.argv.length===4&&process.argv[3]==='--status'
    const days=(preview||process.argv.length===3)&&process.argv[2]==='--days'
    const now=new Date()
    if(process.argv.length!==2&&(!days||process.env.ADS_REPORT_WINDOW!==undefined||process.env.ADS_REPORT_DAY_DEV!=='1'))
      throw Error('configuration')
    for(const window of days?['yesterday','today']:[process.env.ADS_REPORT_WINDOW]){
      const env={...process.env,ADS_REPORT_WINDOW:window}
      const {fault,notify,state}=inspect(healthDir(home,env),+now,expectedScope(env,now),preview)
      if(preview){
        const status={verified:'已核验',ready:'已归档',empty:'返回空报表',busy:'执行中',queued:'排队中',processing:'生成中',throttled:'限流中'}
        console.log(reportDate(window,now),fault?guidance[fault]:status[state])
        if(fault||!['verified','ready','empty'].includes(state))process.exitCode=1
        continue
      }
      if(notify){
        const label=window==='today'?'美西今天':window==='yesterday'?'美西昨天':'七日归因'
        console.error('广告报表调度异常',label,guidance[fault])
      }
      if(fault)process.exitCode=1
    }
  }catch(error){console.error(error?.message==='configuration'?'请核对宿主机委托编号和审批版本。':'广告报表状态不可读');process.exitCode=2}
}
if(require.main===module&&process.argv.includes('--status')&&
  (process.env.ADS_REPORT_TICK_DEV!=='1'||process.env.NODE_ENV==='production')){
  console.error('开发调度未启用，无法核验日报。')
  process.exitCode=2
}
